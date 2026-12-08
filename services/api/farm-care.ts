import { environmentLocks, environmentLocked } from "./environment-lock";
import { type Context, DAY, deny, one, notice } from "./base";
import type { Row, SQL } from "./db";
import type { Op } from "../../packages/contracts/registry";
import { refund } from "./orders";

// Called only after signed fleet validation and replay protection. Keep the
// first packet at each timestamp and roll up only the newest one per minute.
export async function recordClimate(
  sql: SQL,
  device: string,
  gateway: string,
  at: number,
  values: Row,
  recorded = Date.now(),
  trustedField = false,
) {
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !Number.isSafeInteger(recorded) ||
    recorded < 0 ||
    !Number.isFinite(values.temperature_c) ||
    values.temperature_c < -100 ||
    values.temperature_c > 150 ||
    !Number.isFinite(values.humidity_percent) ||
    values.humidity_percent < 0 ||
    values.humidity_percent > 100
  )
    return;
  await sql(
    `with appended as (
       insert into care_telemetry_raw(device,gateway,pet,at_ms,readings,origin,recorded_ms,trusted_field)
       select d.id,d.gateway_id,p.id,$3,$4,'telemetry',$5,f.pet is not null from devices d join pets p on p.habitat=d.habitat_id
       left join farm_verified_residents f on f.pet=p.id
       where d.id=$1 and d.gateway_id=$2 and d.capabilities ? 'env.read' and p.health<>'departed'
         and (f.pet is null or ($6::boolean and f.habitat_id=p.habitat and f.verified_ms<=$3))
       on conflict(device,pet,at_ms) do nothing
       returning device,gateway,pet,at_ms,readings,trusted_field
    )
    insert into care_telemetry(device,gateway,pet,bucket,at_ms,readings,trusted_field)
    select device,gateway,pet,at_ms/60000,at_ms,readings,trusted_field from appended
    on conflict(device,pet,bucket) do update set at_ms=excluded.at_ms,readings=excluded.readings,gateway=excluded.gateway,trusted_field=excluded.trusted_field
    where care_telemetry.at_ms<excluded.at_ms or (excluded.trusted_field and not care_telemetry.trusted_field)`,
    [
      device,
      gateway,
      at,
      JSON.stringify(values),
      recorded,
      trustedField === true,
    ],
  );
}
function median(xs: number[]) {
  const a = [...xs].sort((a, b) => a - b),
    i = Math.floor(a.length / 2);
  return (a[i] + a[Math.floor((a.length - 1) / 2)]) / 2;
}
// Online, unsupervised robust outlier detection. The last observation is
// held out. These are statistical deviations, never species care thresholds.
export function assess(samples: Row[], now: number) {
  const [x, ...history] = samples,
    latest = x.readings;
  const baseline = (key: string) => {
    if (history.length < 6) return null;
    const series = history.map((v) => Number(v.readings[key])),
      center = median(series),
      mad = median(series.map((v) => Math.abs(v - center)));
    return {
      center,
      unusual:
        Math.abs(latest[key] - center) > Math.max(0.001, 3.5 * 1.4826 * mad),
    };
  };
  const temp = baseline("temperature_c"),
    rh = baseline("humidity_percent");
  const status =
    latest.interlock || latest.leak || latest.low_water
      ? "interlock"
      : now - Number(x.at_ms) > 120000
        ? "stale"
        : !temp || !rh
          ? "learning"
          : temp.unusual || rh.unusual
            ? "deviation"
            : "stable";
  const advice = {
    interlock: "现场保护信号已触发，请立即核查环境和设备，保持联锁。",
    stale: "观测已超过两分钟。核查网关和传感器，暂不判断趋势。",
    learning: "历史样本不足。等待至少六个独立分钟样本，再比较新读数。",
    deviation:
      "本次观测偏离近期分布，请复测传感器并对照现场记录。不要据此调整喂量。",
    stable: "近期观测未见统计异常。继续按已批准的计划检查。",
  }[status];
  return {
    device: x.device,
    at_ms: Number(x.at_ms),
    temperature_c: latest.temperature_c,
    humidity_percent: latest.humidity_percent,
    samples: history.length,
    since_ms: Number(samples.at(-1)!.at_ms),
    status,
    advice,
    baseline_c: temp?.center ?? null,
    baseline_humidity: rh?.center ?? null,
  };
}
async function careDesk(c: Context) {
  const { sql, now } = c,
    items = [];
  for (const p of await sql(
    `select p.id pet,p.name,p.habitat,p.health,a.tag,b.name batch from pets p
 left join (farm_animals a join farm_batches b on b.id=a.batch_id and b.mode=$1) on a.pet=p.id
 where p.health<>'departed' order by (a.id is null),p.name`,
    [c.env.local ? "simulation" : "real"],
  )) {
    const devices = await sql(
      "select id,type,online,last_seen_ms::float8 last_ms from devices where habitat_id=$1 order by type,id",
      [p.habitat],
    );
    const samples = await sql(
      `select t.* from care_telemetry t join devices d on d.id=t.device and d.gateway_id=t.gateway and d.habitat_id=$2
 left join farm_verified_residents f on f.pet=t.pet
 where t.pet=$1 and t.at_ms between $3 and $4
   and ((f.pet is null and not t.trusted_field) or
     ($5::boolean and t.trusted_field and f.habitat_id=$2 and f.verified_ms<=t.at_ms))
 order by t.at_ms desc limit 720`,
      [p.pet, p.habitat, now - DAY, now, !c.env.local],
    );
    const insights = [...new Set(samples.map((v) => v.device))].map((id) =>
      assess(samples.filter((v) => v.device === id).slice(0, 61), now),
    );
    const alerts = await sql(
      "select id,kind,level,opened_ms::float8 from fleet_alerts where habitat_id=$1 and closed_ms is null order by opened_ms desc",
      [p.habitat],
    );
    const locks = await environmentLocks(sql, p.habitat);
    for (const lock of locks)
      alerts.unshift({
        id: "lock-" + lock.device_id,
        kind: "safety_lock",
        level: "critical",
        opened_ms: lock.at_ms,
      });
    const meals = await sql(
      `select s.id slot,s.due_ms::float8,j.id job,
 case when j.state='served' and l.job is null then 'unverified' when j.state='refunded' then 'cancelled'
 when j.state is not null then j.state when not a.can_dispatch or $5 or $6<>'active' then 'paused' when s.due_ms<$2 then 'missed' else 'planned' end state,
 j.cause reason,j.served_ms::float8,r.id receipt,o.outcome observation,
 case when j.state='served' then null when v.job is not null then coalesce(v.result,case when j.state='manual' then 'pending' else 'unresolved' end) end review,
 v.resolved_ms::float8 review_ms,coalesce(o.evidence,v.evidence) proof,mp.job is not null manual,l.job is not null verified,s.grams
 from slots s join feeding_slot_access a on a.id=s.id left join jobs j on j.slot=s.id
 left join ledger l on l.job=j.id and l.kind='served' and l.units=1 and l.ts<=$2 and j.served_ms<=$2 and j.state='served' left join receipts r on r.job=j.id
 left join manual_proofs mp on mp.job=j.id left join meal_observations o on o.job=j.id
 left join care_verifications v on v.job=j.id
 where s.pet=$1 and s.kind='meal' and not s.retired and (s.due_ms between $3 and $4 or (v.job is not null and v.result is null and j.state='manual')) order by s.due_ms`,
      [p.pet, now, now - 2 * DAY, now + DAY, locks.length > 0, p.health],
    );
    items.push({ ...p, devices, insights, alerts, meals });
  }
  const pending = await sql(
    `select distinct p.id pet,p.name,p.habitat from offline_meal_plans f
  join slots s on s.id=f.slot join pets p on p.id=s.pet
  where f.expires_ms>$1 and f.expires_ms>=s.due_ms-2000 and s.due_ms>=$1-1800000
    and not exists(select 1 from jobs j where j.slot=s.id and j.state='served')
    and (p.health<>'active' or p.maintenance or p.fault<>'none' or exists(select 1 from environment_locks e where e.habitat_id=p.habitat and (e.leak or e.low_water or e.interlock)))`,
    [now],
  );
  return { simulation: c.env.local, as_of_ms: now, items, pending };
}
export async function farmCare(op: Op, c: Context) {
  if (op === "farmCareDesk") return careDesk(c);
  if (op === "farmPresence") {
    const {
      sql,
      params: { id },
      now,
    } = c;
    const p = await one(
      sql,
      "select habitat,health,fault,maintenance,stream_paused,policy from pets where id=$1",
      [id],
    );
    const h = new Date(now).getUTCHours(),
      a = p.policy.quiet_start,
      b = p.policy.quiet_end;
    if (
      (await environmentLocked(sql, p.habitat)) ||
      p.health !== "active" ||
      p.maintenance ||
      p.fault !== "none" ||
      p.stream_paused ||
      p.policy.onboarding_hold ||
      (a !== b && (a < b ? h >= a && h < b : h >= a || h < b))
    )
      deny(409, "PRESENCE_UNAVAILABLE");
    for (const u of await sql(
      "select a.user_id from adoptions a join users u on u.id=a.user_id where a.pet=$1 and a.active and not u.guest and u.deletion_ms is null and not exists(select 1 from customer_bans b where b.user_id=u.id)",
      [id],
    ))
      await notice(sql, u.user_id, "resident.appeared", id, now, id);
    return { id };
  }
  if (op !== "farmResolve" && op !== "farmEvidence") return;
  const {
    sql,
    params: { id },
    now,
    body: b,
  } = c;
  const job = await one(
    sql,
    "select j.*,s.kind,p.health from jobs j join pets p on p.id=j.pet join slots s on s.id=j.slot where j.id=$1 and s.kind='meal' for update of j",
    [id],
  );
  if (op === "farmResolve") {
    const pending = await one(
      sql,
      "select * from care_verifications where job=$1",
      [id],
    );
    if (pending.result !== null) {
      if (pending.result === b.result && pending.evidence === b.evidence)
        return { id };
      deny(409, "VERIFICATION_COMPLETE");
    }
    if (job.state !== "manual" || job.health === "departed")
      deny(409, "VERIFICATION_INACTIVE");
    if (
      b.result === "no_dispense" &&
      (
        await sql(
          `select 1 from offline_meal_plans f join slots s on s.id=f.slot
 where f.slot=$1 and f.issued_ms<=s.due_ms and f.expires_ms>=s.due_ms-2000 and (s.due_ms>$2 or f.expires_ms>=$2)`,
          [job.slot, now],
        )
      ).length
    )
      deny(409, "OFFLINE_PLAN_ACTIVE");
    await sql(
      "update care_verifications set result=$2,evidence=$3,actor=$4,resolved_ms=$5 where job=$1",
      [id, b.result, b.evidence, c.staff!.actor, now],
    );
    if (b.result === "unresolved") {
      for (const o of await sql(
        "select o.* from orders o join job_orders jo on o.id=jo.order_id where jo.job=$1 and o.state='paid'",
        [id],
      ))
        await refund(sql, o, now, "unconfirmed");
      await sql(
        "update jobs set state='refunded',cause='unconfirmed' where id=$1",
        [id],
      );
    }
    return { id };
  }
  if (
    job.state !== "served" ||
    !(
      await sql(
        "select 1 from ledger where job=$1 and kind='served' and units=1",
        [id],
      )
    ).length
  )
    deny(409, "EXECUTION_UNVERIFIED");
  const [r] = await sql("select * from meal_observations where job=$1", [id]);
  if (r) {
    if (r.outcome !== b.outcome || r.evidence !== b.evidence)
      deny(409, "OBSERVATION_EXISTS");
  } else
    await sql(
      "insert into meal_observations(job,outcome,evidence,actor,observed_ms) values($1,$2,$3,$4,$5)",
      [id, b.outcome, b.evidence, c.staff!.actor, now],
    );
  return { id };
}
