import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, deny, log, ok, one, uuid } from "./base";
import type { SQL, Row } from "./db";
import { mealWindow } from "./care-meals";

const levels = {
  protection_stop: "critical",
  gateway_offline: "critical",
  device_offline: "warning",
  stream_down: "critical",
  low_hopper: "warning",
  fulfillment_failed: "warning",
  fulfillment_backlog: "warning",
  environment_fault: "critical",
} as const;
type Kind = keyof typeof levels;
type State = boolean | null;
const sampleMs = 10_000;

const habitats = `select h.id,exists(select 1 from fleet_blocked b where b.habitat_id=h.id) as stopped,coalesce(r.offline_seconds,45) offline_seconds,
  coalesce(r.low_percent,20) low_percent,
  (h.manual or coalesce(bool_or(p.maintenance),false)) maintenance,
  bool_or(p.fault='leak') leak,bool_or(p.fault='stream_down') stream_down,
  bool_or(p.fault='offline') offline,
  bool_or(b.remaining_g*100 < b.capacity_g*coalesce(r.low_percent,20)) low_hopper
  from habitats h left join fleet_alert_rules r on r.habitat_id=h.id
  left join pets p on p.habitat=h.id and p.health<>'departed'
  left join hoppers b on b.pet=p.id group by h.id,h.manual,r.offline_seconds,r.low_percent`;

// Count jobs, never sponsor orders. A voluntary cancellation, animal health
// pause or welfare cap is not a device failure. For unsponsored timeouts the
// job's immutable service deadline is also its failure timestamp.
async function fulfillment(sql: SQL, now: number) {
  const rows = await sql(
    `with jobs_at as (
    select p.habitat,j.id,j.state,j.cause,j.served_ms,
      case when s.kind='meal' then s.due_ms else greatest(j.created_ms,s.due_ms,coalesce(j.deferred_until_ms,0)) end as planned
    from jobs j join slots s on s.id=j.slot join pets p on p.id=j.pet
    where p.health<>'departed' and j.created_ms<=$1 and
      ((j.state='served' and j.served_ms>$2 and j.served_ms<=$1)
       or j.state in ('scheduled','manual','queued','waiting_pet','retrying','dispatching')
       or (j.state='refunded' and j.cause in ('manual-timeout','fulfilment-timeout','WAITING_PET')))
  ), outcomes as (
    select *, case when state='refunded' then case
      when exists(select 1 from job_orders jo where jo.job=jobs_at.id) then
      (select max(a.ts) from job_orders jo join audit a on a.target=jo.order_id and a.action='payment.refund'
       where jo.job=jobs_at.id and a.detail->>'reason'=jobs_at.cause and a.ts>$2 and a.ts<=$1)
      else planned + case when cause='WAITING_PET' then $3::bigint else $4::bigint end
      end end failed_ms
    from jobs_at
  )
  select habitat,count(*) filter(where state='served')::int served,
    count(*) filter(where failed_ms>$2 and failed_ms<=$1)::int failed,
    max(served_ms) filter(where state='served') last_success,
    max(failed_ms) filter(where failed_ms>$2 and failed_ms<=$1) last_failure,
    bool_or(state='manual' and coalesce(cause,'') not in ('planned-wet','planned-fresh')) manual_failure,
    count(*) filter(where state not in ('served','refunded') and planned <= $1-120000)::int delayed,
    bool_or(state not in ('served','refunded') and planned < $1-$3) overdue
    from outcomes group by habitat`,
    [now, now - DAY, mealWindow, DAY],
  );
  return new Map(rows.map((r) => [r.habitat, r]));
}

function endpointState(row: Row, now: number, grace: number): State {
  if (row.last_seen_ms == null)
    return now - Number(row.first_ms) >= grace ? false : null;
  return row.online === true && now - Number(row.last_seen_ms) < grace;
}

async function reconcile(
  sql: SQL,
  id: string,
  kinds: Set<Kind>,
  open: Row[],
  now: number,
) {
  for (const alert of open) {
    if (kinds.delete(alert.kind)) continue;
    await sql(
      "update fleet_alerts set closed_ms=$2 where id=$1 and closed_ms is null",
      [alert.id, now],
    );
    await log(
      sql,
      "monitor",
      "fleet.recovered",
      alert.id,
      { habitat: id, kind: alert.kind },
      now,
    );
  }
  for (const kind of kinds) {
    const [alert] = await sql(
      `insert into fleet_alerts(id,habitat_id,kind,level,opened_ms) values($1,$2,$3,$4,$5)
       on conflict(habitat_id,kind) where closed_ms is null do nothing returning id`,
      [uuid(), id, kind, levels[kind], now],
    );
    if (!alert) continue;
    const urgent = levels[kind] === "critical";
    if (urgent)
      await sql(
        "insert into fleet_duty_reminders(alert_id,channel,sent_ms) values($1,'simulated_mobile',$2) on conflict do nothing",
        [alert.id, now],
      );
    await log(
      sql,
      "monitor",
      "fleet.opened",
      alert.id,
      { habitat: id, kind, level: levels[kind], simulated_mobile: urgent },
      now,
    );
  }
}

// Monitoring is read-only with respect to device state. It never fabricates
// heartbeats or touches commands, maintenance flags or the existing Hub.
export async function sampleFleet(sql: SQL, now: number): Promise<void> {
  const homes = await sql(habitats);
  await sql("delete from fleet_samples where taken_ms<=$1", [now - DAY]);
  await sql(
    `insert into fleet_first_watch(habitat_id,kind,endpoint,first_ms)
    select habitat_id,'gateway',id,$1::bigint from gateways where last_seen_ms is null
    union all select habitat_id,'device',id,$1::bigint from devices where last_seen_ms is null
    on conflict do nothing`,
    [now],
  );
  const devices = await sql(`select e.*,w.first_ms from (
    select habitat_id,id,'gateway' as kind,online,last_seen_ms,null::text as gateway_id,null::jsonb as readings from gateways
    union all select habitat_id,id,'device',online,last_seen_ms,gateway_id,readings from devices
    ) e left join fleet_first_watch w on w.habitat_id=e.habitat_id and w.kind=e.kind and w.endpoint=e.id`);
  const streams = await sql(
    "select habitat_id,device_id,online from streams where enabled",
  );
  const opened = await sql(
    "select id,kind,habitat_id from fleet_alerts where closed_ms is null",
  );
  const jobs = await fulfillment(sql, now);
  for (const h of homes) {
    const kinds = new Set<Kind>();
    const endpoints = devices.filter((r) => r.habitat_id === h.id);
    const gateways = new Map<string, State>(),
      states = new Map<string, State>();
    const grace = h.offline_seconds * 1000;
    for (const g of endpoints.filter((r) => r.kind === "gateway")) {
      gateways.set(g.id, h.offline ? false : endpointState(g, now, grace));
    }
    if (h.stopped) kinds.add("protection_stop");
    if (h.leak) kinds.add("environment_fault");
    if (h.low_hopper) kinds.add("low_hopper");
    if (!h.maintenance && [...gateways.values()].includes(false))
      kinds.add("gateway_offline");
    for (const device of endpoints.filter((r) => r.kind === "device")) {
      const r = device.readings;
      if (r?.leak === true || r?.interlock === true || r?.low_water === true)
        kinds.add("environment_fault");
      const gateway = gateways.get(device.gateway_id);
      const status = endpointState(device, now, grace);
      // A gateway outage is one actionable incident, not a storm of child alerts.
      if (!h.maintenance && gateway === true && status === false)
        kinds.add("device_offline");
      states.set(
        device.id,
        gateway === false ? false : gateway === true ? status : null,
      );
    }
    const cameras: State[] = [];
    if (!h.maintenance) {
      for (const stream of streams.filter((r) => r.habitat_id === h.id)) {
        const state = states.get(stream.device_id);
        const active =
          state === true
            ? !h.stream_down && stream.online === true
            : (state ?? null);
        cameras.push(active);
        if (active === false && (state === true || h.stream_down))
          kinds.add("stream_down");
      }
      const known = [...states.values()].filter((v) => v !== null);
      const viewed = cameras.filter((v) => v !== null);
      if (known.length || viewed.length)
        await sql(
          `insert into fleet_samples(habitat_id,bucket,taken_ms,devices_up,devices_total,streams_up,streams_total)
          values($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
          [
            h.id,
            Math.floor(now / sampleMs),
            now,
            known.filter(Boolean).length,
            known.length,
            viewed.filter(Boolean).length,
            viewed.length,
          ],
        );
    }
    const j = jobs.get(h.id);
    if (
      j?.manual_failure ||
      (j?.failed && Number(j.last_failure) > Number(j.last_success ?? -1))
    )
      kinds.add("fulfillment_failed");
    if (!h.maintenance && (j?.overdue || j?.delayed >= 3))
      kinds.add("fulfillment_backlog");
    await reconcile(
      sql,
      h.id,
      kinds,
      opened.filter((r) => r.habitat_id === h.id),
      now,
    );
  }
}

function percent(ok: number, total: number) {
  return total > 0 ? Math.round((100 * ok) / total) : null;
}

export async function fleetHealth(
  sql: SQL,
  now: number,
): Promise<Record<string, Row>> {
  const homes = await sql(habitats);
  const samples = await sql(
    `select habitat_id,sum(devices_up)::int du,sum(devices_total)::int dt,
    sum(streams_up)::int su,sum(streams_total)::int st from fleet_samples
    where taken_ms>$1 and taken_ms<=$2 group by habitat_id`,
    [now - DAY, now],
  );
  const alerts = await sql(
    `select habitat_id,id,kind,level,opened_ms::float8,ack_ms::float8,closed_ms::float8,
    sent_ms::float8 as reminder_ms from (
      select a.*,m.sent_ms,row_number() over(partition by habitat_id,(closed_ms is null) order by closed_ms desc,id) pos
      from fleet_alerts a left join fleet_duty_reminders m on m.alert_id=a.id
      where a.opened_ms<=$1 and (a.closed_ms is null or a.closed_ms>$2)
    ) recent where closed_ms is null or pos<=3
    order by (closed_ms is not null),level,opened_ms desc,id`,
    [now, now - DAY],
  );
  const jobs = await fulfillment(sql, now);
  const data: Record<string, Row> = Object.create(null);
  for (const h of homes) {
    const r = samples.find((s) => s.habitat_id === h.id),
      j = jobs.get(h.id);
    const uptime = r ? percent(r.du, r.dt) : null;
    const stability = r ? percent(r.su, r.st) : null;
    const success = j ? percent(j.served, j.served + j.failed) : null;
    const metrics = [uptime, stability, success].filter((x) => x != null);
    data[h.id] = {
      score: metrics.length
        ? Math.round(metrics.reduce((a, b) => a + b, 0) / metrics.length)
        : null,
      uptime,
      stability,
      success,
      rules: { offline_seconds: h.offline_seconds, low_percent: h.low_percent },
      alerts: alerts
        .filter((a) => a.habitat_id === h.id)
        .map(({ habitat_id, ...a }) => a),
    };
  }
  return data;
}

export async function fleetAlerts(op: Op, c: Context) {
  if (op !== "ackFleetAlert" && op !== "fleetRules") return;
  const {
    sql,
    now,
    params: { id },
    staff,
    body: b,
  } = c;
  if (!staff || !["keeper", "vet", "operations", "admin"].includes(staff.actor))
    deny(403, "FORBIDDEN");
  if (op === "ackFleetAlert") {
    const alert = await one(
      sql,
      "select ack_ms,closed_ms from fleet_alerts where id=$1 for update",
      [id],
    );
    if (alert.closed_ms != null) deny(409, "ALERT_CLOSED");
    if (alert.ack_ms == null)
      await sql("update fleet_alerts set ack_ms=$2,ack_by=$3 where id=$1", [
        id,
        now,
        staff.actor,
      ]);
    return ok;
  }
  if (staff.actor !== "admin") deny(403, "FORBIDDEN");
  await one(sql, "select id from habitats where id=$1", [id]);
  await sql(
    `insert into fleet_alert_rules(habitat_id,offline_seconds,low_percent) values($1,$2,$3)
    on conflict(habitat_id) do update set offline_seconds=excluded.offline_seconds,low_percent=excluded.low_percent`,
    [id, b.offline_seconds, b.low_percent],
  );
  await sampleFleet(sql, now);
  return ok;
}
