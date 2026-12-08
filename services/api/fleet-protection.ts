import { checkAquaticAsset } from "./aquatic-care";
import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, Failure, log, ok, one, sha, uuid } from "./base";
import type { SQL, Row } from "./db";
import { bumpGateway, reconcileMaintenance } from "./fleet-data";
import { sampleFleet } from "./fleet-alerts";

const dependencies = [
  "power",
  "water",
  "air",
  "network",
  "controller",
  "equipment",
] as const;
const active = "state in ('observing','ready')";
const fresh = 30_000;

// No heartbeat is not an acknowledgement. The separate stop receipt is set
// only by a version-matched, signed status for a maintenance configuration.
async function inventory(sql: SQL, now: number) {
  return sql(
    `select g.id,g.name,h.zone_id,z.name zone_name,g.habitat_id,g.version,g.ack_version,g.offline_hours,
 not exists(select 1 from devices v where v.gateway_id=g.id and v.telemetry_version<>g.version) as sampled,
 g.last_seen_ms::float8,coalesce(g.online and g.last_seen_ms between $1::bigint-$2::bigint and $1::bigint+2000,false) online,
 coalesce(d.revision,0) revision,case when d.gateway_id is not null then to_jsonb(d)-'gateway_id'-'revision' end dependencies,
 b.gateway_id is not null stopped,
 coalesce(b.gateway_id is not null and g.online and g.last_seen_ms between $1-$2 and $1+2000 and
   g.stop_ack_version=g.version and g.ack_version=g.version,false) stop_ack,
 (not h.manual and not exists(select 1 from pets p where p.habitat=h.id and (p.maintenance or p.health<>'active' or p.fault<>'none' or p.stream_paused))) available,
 (not exists(select 1 from environment_locks el where el.habitat_id=h.id and (el.leak or el.interlock or el.low_water))
   and exists(select 1 from devices v where v.gateway_id=g.id and v.type='feeder' and v.capabilities ? 'feed.dispense')
   and exists(select 1 from devices v where v.gateway_id=g.id and v.type='sensor' and v.capabilities ? 'env.read'
       and v.readings @> '{"leak":false,"low_water":false,"interlock":false}'::jsonb)
   and not exists(select 1 from devices v where v.gateway_id=g.id and
        (not v.online or v.last_seen_ms is null or v.last_seen_ms not between $1-$2 and $1+2000))
   and not exists(select 1 from streams st where st.habitat_id=h.id and st.enabled and not st.online)
   and not exists(select 1 from pets p where p.habitat=h.id and p.fault<>'none')
 ) measured,
 exists(select 1 from fleet_alerts a where a.habitat_id=h.id and a.closed_ms is null and a.kind<>'protection_stop') alarm
 from gateways g join habitats h on h.id=g.habitat_id join zones z on z.id=h.zone_id
 left join fleet_dependencies d on d.gateway_id=g.id left join fleet_blocked b on b.gateway_id=g.id
 order by g.id`,
    [now, fresh],
  );
}

async function desk(sql: SQL, now: number) {
  const items = await inventory(sql, now);
  const shared: Row[] = [];
  for (const kind of dependencies) {
    const groups = new Map<string, string[]>();
    for (const g of items) {
      if (!g.dependencies) continue;
      const ref = g.dependencies[kind];
      if (!ref) continue;
      if (!groups.has(ref)) groups.set(ref, []);
      groups.get(ref)!.push(g.id);
    }
    for (const [ref, gateways] of groups)
      if (gateways.length > 1) shared.push({ kind, ref, gateways });
  }
  const incidents =
    await sql(`select i.id,i.scope,i.target,i.reason,i.opened_ms::float8,i.taken_ms::float8,i.closed_ms::float8,
 array_agg(t.gateway_id order by t.gateway_id) gateways,
 coalesce(array_agg(distinct t.zone_id order by t.zone_id) filter(where t.released_ms is null),'{}') open_zones
 from fleet_incidents i join fleet_incident_targets t on t.incident=i.id
 group by i.id order by (i.closed_ms is null) desc,i.opened_ms desc,i.id`);
  const rollouts =
    await sql(`select r.id,r.hours,r.state,r.started_ms::float8,r.stage_ms::float8,r.confirmed_ms::float8,r.reason,
 array_agg(distinct t.zone_id order by t.zone_id) zones
 from fleet_rollouts r join fleet_rollout_targets t on t.rollout=r.id
 group by r.id order by (r.ended_ms is null) desc,r.started_ms desc,r.id limit 20`);
  return { items, shared, incidents, rollouts };
}
async function once(sql: SQL, op: string, b: Row) {
  const digest = sha(JSON.stringify([op, b]));
  const [added] = await sql(
    "insert into fleet_protection_requests values($1,$2) on conflict do nothing returning id",
    [b.request_id, digest],
  );
  if (added) return true;
  const prior = await one(
    sql,
    "select digest from fleet_protection_requests where id=$1",
    [b.request_id],
  );
  if (prior.digest !== digest) deny(409, "IDEMPOTENCY_CONFLICT");
  return false;
}
async function setHold(sql: SQL, g: Row, now: number) {
  const changed = await reconcileMaintenance(sql, g.habitat_id, now);
  if (!changed) await bumpGateway(sql, g.habitat_id);
  // Neither restarting nor releasing a stop may turn an interrupted dose into
  // a second attempt. Keep the original job and ledger for on-site review.
  await sql(
    `update jobs j set state='manual',cause='protection-stop' from slots s,pets p
    where j.slot=s.id and j.pet=p.id and p.habitat=$1 and s.kind='meal'
    and j.state in ('scheduled','queued','waiting_pet','retrying','dispatching')
    and (s.due_ms<=$2 or j.attempts>0 or exists(select 1 from device_commands c where c.source='job' and c.source_id=j.id))`,
    [g.habitat_id, now],
  );
}
async function isolate(
  sql: SQL,
  now: number,
  scope: string,
  target: string,
  reason: string,
  actor: string,
  targets: Row[],
) {
  if (!targets.length) deny(409, "FLEET_SCOPE_EMPTY");
  // Deduplicate an ongoing stop. A new fault during a staged recovery
  // creates fresh evidence for the previously released zones; a retry of
  // the earlier release cannot accidentally clear the new incident.
  const captured = await sql(
    `select t.gateway_id from fleet_incident_targets t join fleet_incidents i on i.id=t.incident
    where i.scope=$1 and i.target=$2 and i.closed_ms is null and t.released_ms is null`,
    [scope, target],
  );
  targets = targets.filter((g) => !captured.some((t) => t.gateway_id === g.id));
  if (!targets.length) return;
  const [incident] = await sql(
    `insert into fleet_incidents(id,scope,target,reason,opened_ms,opened_by)
 values($1,$2,$3,$4,$5,$6) returning id`,
    [uuid(), scope, target, reason, now, actor],
  );
  for (const g of targets) {
    await sql(
      "insert into fleet_incident_targets(incident,gateway_id,habitat_id,zone_id) values($1,$2,$3,$4)",
      [incident.id, g.id, g.habitat_id, g.zone_id],
    );
    await setHold(sql, g, now);
  }
  await log(
    sql,
    actor,
    "fleet.isolated",
    incident.id,
    { scope, target, gateways: targets.map((g) => g.id) },
    now,
  );
  await sampleFleet(sql, now);
}

async function release(c: Context) {
  const {
    sql,
    now,
    params: { id },
    body,
    staff,
  } = c;
  const incident = await one(
    sql,
    "select * from fleet_incidents where id=$1 for update",
    [id],
  );
  if (incident.closed_ms != null) return { ...ok, remaining_zones: [] };
  if (incident.taken_ms == null || body.verified !== true)
    deny(409, "FLEET_TAKEOVER_REQUIRED");
  const rows = await sql(
    "select gateway_id,zone_id from fleet_incident_targets where incident=$1 and released_ms is null order by zone_id,gateway_id",
    [id],
  );
  const remaining = (except?: string) => [
    ...new Set(rows.map((t) => t.zone_id).filter((z) => z !== except)),
  ];
  const zone =
    body.zone_id ?? (rows.length === 1 ? rows[0].zone_id : undefined);
  if (!zone && new Set(rows.map((t) => t.zone_id)).size > 1)
    deny(409, "FLEET_ZONE_REQUIRED");
  const zoneId = zone ?? rows[0].zone_id;
  const affected = rows.filter((t) => t.zone_id === zoneId);
  if (!affected.length) {
    if (
      (
        await sql(
          "select 1 from fleet_incident_targets where incident=$1 and zone_id=$2 and released_ms is not null",
          [id, zoneId],
        )
      ).length
    )
      return { ...ok, remaining_zones: remaining() };
    deny(409, "FLEET_SCOPE_EMPTY");
  }
  const items = await inventory(sql, now);
  const targets = affected.map((t) => items.find((g) => g.id === t.gateway_id));
  if (targets.some((g) => !g?.stop_ack)) deny(409, "FLEET_STOP_UNCONFIRMED");
  if (targets.some((g) => !g?.measured || !g.sampled))
    deny(409, "FLEET_NOT_HEALTHY");
  await sql(
    "update fleet_incident_targets set released_ms=$3 where incident=$1 and zone_id=$2 and released_ms is null",
    [id, zoneId, now],
  );
  if (rows.length === targets.length)
    await sql(
      "update fleet_incidents set closed_ms=$2,closed_by=$3 where id=$1",
      [id, now, staff!.actor],
    );
  for (const g of targets) await setHold(sql, g!, now);
  await log(
    sql,
    staff!.actor,
    "fleet.zone_released",
    id,
    { zone: zoneId, verified: true },
    now,
  );
  await sampleFleet(sql, now);
  return { ...ok, remaining_zones: remaining(zoneId) };
}

// Only the signed plan lifetime can change through this pipeline. Neither
// commands nor arbitrary configuration/firmware blobs are accepted.
async function rollback(
  sql: SQL,
  id: string,
  now: number,
  reason: string,
  actor: string,
) {
  const rollout = await one(
    sql,
    "select * from fleet_rollouts where id=$1 for update",
    [id],
  );
  if (rollout.state === "rolled_back") return;
  if (
    rollout.state === "completed" &&
    (
      await sql(
        "select 1 from fleet_rollouts where id<>$1 and started_ms>=$2",
        [id, rollout.started_ms],
      )
    ).length
  )
    deny(409, "FLEET_CHANGED");
  await sql(
    `update gateways g set offline_hours=t.previous_hours,version=g.version+1
  from fleet_rollout_targets t where t.rollout=$1 and g.id=t.gateway_id`,
    [id],
  );
  await sql(
    "update fleet_rollouts set state='rolled_back',reason=$2,ended_ms=$3 where id=$1",
    [id, reason, now],
  );
  await log(sql, actor, "fleet.rollback", id, { reason }, now);
}
async function deploy(
  sql: SQL,
  now: number,
  id: string,
  zone: string,
  hours: number,
  actor: string,
) {
  const group = (await inventory(sql, now)).filter((g) => g.zone_id === zone);
  if (!group.length) deny(409, "FLEET_SCOPE_EMPTY");
  if (group.some((g) => !g.dependencies?.air)) deny(409, "FLEET_UNMAPPED");
  if (
    group.some(
      (g) =>
        g.stopped ||
        !g.online ||
        !g.available ||
        !g.measured ||
        !g.sampled ||
        g.alarm ||
        g.version !== g.ack_version,
    )
  )
    deny(409, "FLEET_NOT_HEALTHY");
  if (group.every((g) => g.offline_hours === hours))
    deny(409, "FLEET_NO_CHANGE");
  for (const g of group) {
    await sql(
      "update gateways set version=version+1,offline_hours=$2 where id=$1",
      [g.id, hours],
    );
    await sql(
      "insert into fleet_rollout_targets(rollout,gateway_id,zone_id,previous_hours,version,changed_ms) values($1,$2,$3,$4,$5,$6)",
      [id, g.id, zone, g.offline_hours, g.version + 1, now],
    );
  }
  await sql(
    "update fleet_rollouts set state='observing',stage_ms=$2,confirmed_ms=null where id=$1",
    [id, now],
  );
  await log(
    sql,
    actor,
    "fleet.canary",
    id,
    { zone, hours, gateways: group.map((g) => g.id) },
    now,
  );
}

// A single read-only challenge per version supplies an independently signed
// command receipt. A missing response is terminal for this trial, never retried.
export async function protectionProbes(sql: SQL) {
  return sql(`select d.*,r.id rollout,t.version as target_version
 from fleet_rollouts r join fleet_rollout_targets t on r.id=t.rollout
 join gateways g on g.id=t.gateway_id and g.version=t.version and g.ack_version=g.version and g.online
 join devices d on d.gateway_id=g.id and d.type='sensor' and d.capabilities ? 'env.read'
 where r.state='observing' and not exists(select 1 from fleet_blocked b where b.gateway_id=g.id)
 and not exists(select 1 from device_commands c where c.source='admin' and c.source_id='trial:'||r.id||':'||g.id)
 order by g.id`);
}

export async function monitorRollout(sql: SQL, now: number) {
  const [r] = await sql(
    "select * from fleet_rollouts where " + active + " for update",
  );
  if (!r) return;
  const targets = await sql(
    `select t.*,
  (select c.status from device_commands c where c.source='admin' and c.source_id='trial:'||t.rollout||':'||t.gateway_id
   and c.gateway_id=t.gateway_id and c.version=t.version and c.capability='env.read') probe,
  exists(select 1 from device_commands c where c.gateway_id=t.gateway_id and c.created_ms>=t.changed_ms
    and (c.status in ('rejected','uncertain','timeout') or (c.status='pending' and c.expires_ms<=$2))) failed,
  exists(select 1 from fleet_alerts a join gateways g on g.habitat_id=a.habitat_id
    where g.id=t.gateway_id and a.opened_ms>=t.changed_ms) alarm_during_trial
  from fleet_rollout_targets t where t.rollout=$1`,
    [r.id, now],
  );
  const items = await inventory(sql, now);
  let pending = false;
  for (const t of targets) {
    const g = items.find((g) => g.id === t.gateway_id);
    const ack =
      g && g.ack_version === t.version && g.sampled && t.probe === "ok";
    const reason =
      !g ||
      g.version !== t.version ||
      g.zone_id !== t.zone_id ||
      g.offline_hours !== r.hours
        ? "config_changed"
        : g.stopped || !g.available
          ? "held"
          : !g.online || !g.measured
            ? "telemetry"
            : g.alarm || t.alarm_during_trial
              ? "alert"
              : t.failed
                ? "command_failed"
                : !ack && now - Number(t.changed_ms) >= fresh
                  ? "ack_timeout"
                  : null;
    if (reason) {
      await rollback(sql, r.id, now, reason, "monitor");
      if (
        g &&
        !g.stopped &&
        ["telemetry", "command_failed", "ack_timeout"].includes(reason)
      )
        await isolate(
          sql,
          now,
          "gateway",
          g.id,
          "试运行异常，需要现场核查",
          "monitor",
          [g],
        );
      return "rolled_back";
    }
    if (!ack) pending = true;
  }
  if (pending || !targets.length) return;
  if (r.confirmed_ms == null) {
    await sql("update fleet_rollouts set confirmed_ms=$2 where id=$1", [
      r.id,
      now,
    ]);
    return;
  }
  // Require at least one additional observation after the soak interval. A
  // long-running process with only its original heartbeat is not healthy.
  const until = Number(r.confirmed_ms) + 30_000;
  if (
    r.state !== "observing" ||
    now < until ||
    targets.some(
      (t) =>
        Number(items.find((g) => g.id === t.gateway_id)?.last_seen_ms) < until,
    )
  )
    return;
  const more = await sql(
    "select 1 from gateways where offline_hours<>$1 limit 1",
    [r.hours],
  );
  const state = more.length ? "ready" : "completed";
  await sql("update fleet_rollouts set state=$2,ended_ms=$3 where id=$1", [
    r.id,
    state,
    more.length ? null : now,
  ]);
  await log(sql, "monitor", "fleet." + state, r.id, { hours: r.hours }, now);
}

export async function fleetProtection(op: Op, c: Context) {
  const {
    sql,
    now,
    body: b,
    params: { id },
  } = c;
  if (
    ![
      "fleetProtection",
      "setFleetDependencies",
      "stopFleetScope",
      "takeFleetIncident",
      "releaseFleetIncident",
      "startFleetRollout",
      "extendFleetRollout",
      "rollbackFleetRollout",
    ].includes(op)
  )
    return;
  const actor = c.staff?.actor;
  if (
    actor !== "admin" &&
    (!["operations", "keeper", "vet"].includes(actor) ||
      !["fleetProtection", "stopFleetScope", "takeFleetIncident"].includes(op))
  )
    deny(403, "FORBIDDEN");
  if (op === "fleetProtection") return desk(sql, now);
  if (op === "takeFleetIncident") {
    const i = await one(
      sql,
      "select * from fleet_incidents where id=$1 for update",
      [id],
    );
    if (i.taken_ms == null)
      await sql(
        "update fleet_incidents set taken_ms=$2,taken_by=$3 where id=$1",
        [id, now, actor],
      );
    return ok;
  }
  if (op === "releaseFleetIncident") return release(c);
  if (op === "setFleetDependencies") {
    const item = (await inventory(sql, now)).find((g) => g.id === id);
    if (!item) deny(404, "NOT_FOUND");
    if (item.revision !== b.revision) deny(409, "FLEET_CHANGED");
    if (
      item.stopped ||
      (await sql("select 1 from fleet_rollouts where " + active)).length
    )
      deny(409, "FLEET_PROTECTED");
    await checkAquaticAsset(sql, item.habitat_id, now);
    for (const scope of await sql(
      "select scope,target from fleet_incidents where closed_ms is null",
    ))
      if (b[scope.scope] === scope.target) deny(409, "FLEET_PROTECTED");
    await sql(
      `insert into fleet_dependencies(gateway_id,power,water,network,controller,equipment,air,revision) values($1,$2,$3,$4,$5,$6,$7,1)
    on conflict(gateway_id) do update set power=$2,water=$3,network=$4,controller=$5,equipment=$6,air=$7,revision=fleet_dependencies.revision+1`,
      [id, b.power, b.water, b.network, b.controller, b.equipment, b.air],
    );
    return ok;
  }
  if (op === "stopFleetScope") {
    if (!(await once(sql, op, b))) return ok;
    const group = (await inventory(sql, now)).filter(
      (g) =>
        (b.scope === "gateway"
          ? g.id
          : b.scope === "zone"
            ? g.zone_id
            : g.dependencies?.[b.scope]) === b.target,
    );
    await isolate(sql, now, b.scope, b.target, b.reason, actor, group);
    await monitorRollout(sql, now);
    return ok;
  }
  if (op === "rollbackFleetRollout") {
    await rollback(sql, id, now, "operator", actor);
    return ok;
  }
  if (op === "startFleetRollout") {
    if (!(await once(sql, op, b))) return ok;
    if ((await sql("select id from fleet_rollouts where " + active)).length)
      deny(409, "FLEET_ROLLOUT_BUSY");
    const rollout = uuid();
    await sql(
      "insert into fleet_rollouts(id,hours,state,started_ms,stage_ms) values($1,$2,'observing',$3,$3)",
      [rollout, b.hours, now],
    );
    await deploy(sql, now, rollout, b.zone_id, b.hours, actor);
    return ok;
  }
  if ((await monitorRollout(sql, now)) === "rolled_back")
    throw new Failure(409, "FLEET_NOT_HEALTHY", {}, true);
  const r = await one(sql, "select * from fleet_rollouts where id=$1", [id]);
  if (r.state === "rolled_back") deny(409, "FLEET_ROLLOUT_NOT_READY");
  if (
    (
      await sql(
        "select 1 from fleet_rollout_targets where rollout=$1 and zone_id=$2",
        [id, b.zone_id],
      )
    ).length
  )
    return ok;
  if (r.state !== "ready") deny(409, "FLEET_ROLLOUT_NOT_READY");
  await deploy(sql, now, id, b.zone_id, r.hours, actor);
  return ok;
}
