import { recordClimate } from "../api/farm-care";
import { join } from "node:path";
import { z } from "zod";
import {
  type Context,
  type Runtime,
  deny,
  equal,
  one,
  sign,
  uuid,
} from "../api/base";
import type { Row, SQL, Store } from "../api/db";
import {
  bumpGateway,
  fleetSnapshot,
  type FleetSnapshot,
  type FleetTransport,
} from "../api/fleet-data";
import { sampleFleet } from "../api/fleet-alerts";
import { monitorRollout, protectionProbes } from "../api/fleet-protection";
import { environmentLocked, observeEnvironment } from "../api/environment-lock";
import { observeHopper } from "../api/hopper";
import { rememberOfflinePlan, reconcileOfflineMeal } from "../api/offline-meal";
import { child } from "./gateway";

export const fleetKey = (root: string, site: string, gateway: string) =>
  sign(root, "fleet-v1/" + site + "/" + gateway);
export function packFleet(body: Row, key: string) {
  const raw = JSON.stringify(body);
  return { payload: Buffer.from(raw).toString("base64"), sig: sign(key, raw) };
}
const int = z.number().int().nonnegative();
const fields = {
  topic: z.string().min(4).max(200),
  version: int.positive(),
  ts_ms: int,
  seq: int.positive(),
};
const environment = z.strictObject({
  temperature_c: z.number().min(-100).max(150),
  humidity_percent: z.number().min(0).max(100),
  leak: z.boolean(),
  low_water: z.boolean(),
  interlock: z.boolean(),
});
const hopper = z.strictObject({
  remaining_g: int.max(100000),
  capacity_g: int.min(100).max(100000),
});
const camera = z.strictObject({ stream_online: z.boolean() });
const grams = int.min(1).max(200).optional();
const result = z.union([
  environment,
  hopper.extend({ level_percent: int.max(100) }),
  z.strictObject({ units: z.literal(1), grams }),
  z.strictObject({ cause: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), grams }),
]);
const wire = z.union([
  z.strictObject({ ...fields, online: z.boolean() }),
  z.strictObject({
    ...fields,
    online: z.boolean(),
    readings: z.union([environment, hopper, camera, z.strictObject({})]),
  }),
  z.strictObject({
    ...fields,
    kind: z.enum(["leak", "low_water", "interlock", "stream_down", "jam"]),
    active: z.boolean(),
  }),
  z.strictObject({
    ...fields,
    kind: z.literal("offline_meal"),
    command_id: z.string().max(180),
    served_ms: int,
    units: z.literal(1),
    grams,
  }),
  z.strictObject({
    ...fields,
    command_id: z.string().max(180),
    status: z.enum(["ok", "rejected", "served", "uncertain", "retry"]),
    result,
  }),
]);
export function unpackFleet(envelope: Row, key: string): Row | null {
  if (
    typeof envelope?.payload !== "string" ||
    envelope.payload.length > 32000 ||
    typeof envelope.sig !== "string" ||
    !/^[0-9a-f]{64}$/.test(envelope.sig)
  )
    return null;
  const raw = Buffer.from(envelope.payload, "base64");
  if (
    raw.toString("base64") !== envelope.payload ||
    !equal(sign(key, raw.toString("utf8")), envelope.sig)
  )
    return null;
  try {
    const data = JSON.parse(raw.toString("utf8"));
    return data && typeof data === "object" && !Array.isArray(data)
      ? data
      : null;
  } catch {
    return null;
  }
}
export function verifyFleet(
  envelope: Row,
  key: string,
  s: FleetSnapshot,
  now: number,
): Row | null {
  const parsed = wire.safeParse(unpackFleet(envelope, key));
  if (!parsed.success) return null;
  const r: Row = parsed.data,
    g = s.config;
  if (
    r.version !== g.version ||
    r.ts_ms > now + 2000 ||
    now - r.ts_ms > 60000 ||
    r.ts_ms < g.issued_ms ||
    r.ts_ms >= g.expires_ms
  )
    return null;
  const prefix = "gh/" + g.site_id + "/" + g.gateway_id + "/";
  if (!r.topic.startsWith(prefix)) return null;
  const suffix = r.topic.slice(prefix.length);
  if (suffix === "status")
    return typeof r.online === "boolean" && !r.readings ? r : null;
  const parts = suffix.split("/");
  if (parts.length !== 2) return null;
  const d = g.devices.find((d) => d.id === parts[0]);
  if (!d) return null;
  if (parts[1] === "telemetry" && r.readings) {
    const valid =
      d.type === "camera"
        ? camera
        : d.capabilities.includes("env.read")
          ? environment
          : d.capabilities.includes("hopper.level")
            ? hopper
            : z.strictObject({});
    if (
      !valid.safeParse(r.readings).success ||
      r.readings.remaining_g > r.readings.capacity_g
    )
      return null;
  } else if (parts[1] === "event" && r.kind) {
    const binding: Record<string, string> = {
      leak: "sensor",
      low_water: "sensor",
      interlock: "sensor",
      stream_down: "camera",
      jam: "feeder",
      offline_meal: "feeder",
    };
    if (
      binding[r.kind] !== d.type ||
      (r.kind === "offline_meal" && !d.capabilities.includes("feed.dispense"))
    )
      return null;
  } else if (parts[1] !== "ack" || !r.status) return null;
  return r;
}

// The simulator exchanges the same signed topics as the edge CLI. A separate
// secret and SQLite journal bind each endpoint to its registered site.
export function localFleet(
  python: string,
  dir: string,
  root: string,
): FleetTransport {
  return async (snapshot, command) => {
    const { config, plan, ...readings } = snapshot;
    const key = fleetKey(root, config.site_id, config.gateway_id);
    const raw = await child(
      python,
      ["edge/gateway/fleet.py"],
      JSON.stringify({
        config: packFleet(config, key),
        plan: packFleet(plan, key),
        ...readings,
        ...(command ? { command: packFleet(command, key) } : {}),
      }),
      {
        ...process.env,
        GH_GATEWAY_KEY: key,
        GH_GATEWAY_JOURNAL: join(dir, "fleet-" + config.gateway_id + ".sqlite"),
        GH_GATEWAY_ID: config.gateway_id,
        GH_SITE_ID: config.site_id,
      },
      5000,
    );
    const envelopes = JSON.parse(raw).messages;
    if (!Array.isArray(envelopes)) throw Error("Invalid fleet response");
    const now = Date.now();
    return envelopes
      .map((e) => verifyFleet(e, key, snapshot, now))
      .filter((m): m is Row => m !== null);
  };
}

// Only authenticated messages reach this point. Recheck the current database
// version after transport, since an operator may have changed the room.
export async function receiveFleet(
  sql: SQL,
  s: FleetSnapshot,
  messages: Row[],
  now: number,
  mirror = true,
  trustedField = false,
) {
  const g = s.config,
    id = g.gateway_id;
  const [gateway] = await sql(
    "select version,ack_version from gateways where id=$1 and site_id=$2 and habitat_id=$3 for update",
    [id, g.site_id, g.habitat_id],
  );
  if (!gateway || gateway.version !== g.version) return;
  const signals: {
    device: string;
    at: number;
    flags: Row;
    complete: boolean;
  }[] = [];
  for (let m of messages) {
    const prefix = "gh/" + g.site_id + "/" + id + "/";
    if (
      m.version !== g.version ||
      !m.topic.startsWith(prefix) ||
      m.ts_ms > now + 2000 ||
      now - m.ts_ms > 60000
    )
      continue;
    const route = m.topic.slice(prefix.length);
    const [device, kind] = route.split("/");
    if (route !== "status" && !g.devices.some((d) => d.id === device)) continue;
    if (kind === "ack") {
      const [cmd] = await sql(
        `select c.*,s.grams expected_grams from device_commands c
         left join jobs j on j.id=c.source_id left join slots s on s.id=j.slot
         where c.id=$1 and c.gateway_id=$2 and c.device_id=$3 and c.version=$4 and c.status='pending'`,
        [m.command_id, id, device, m.version],
      );
      if (
        !cmd ||
        m.ts_ms < Number(cmd.created_ms) ||
        m.ts_ms >= Number(cmd.expires_ms) ||
        now >= Number(cmd.expires_ms)
      )
        continue;
      if (
        cmd.source === "admin" &&
        !(
          m.status === "rejected" ||
          (m.status === "ok" &&
            (cmd.capability === "env.read"
              ? environment.safeParse(m.result).success
              : m.result.level_percent != null))
        )
      )
        continue;
      // A signed success with a missing or wrong dose is ambiguous. Never
      // convert physical uncertainty into a timeout and an automatic retry.
      if (
        cmd.source === "job" &&
        m.status === "served" &&
        m.result.units === 1 &&
        m.result.grams !== (cmd.expected_grams ?? undefined)
      )
        m = {
          ...m,
          status: "uncertain",
          result: { cause: "portion-mismatch" },
        };
      if (
        cmd.source === "job" &&
        !(m.status === "served"
          ? m.result.units === 1 &&
            m.result.grams === (cmd.expected_grams ?? undefined)
          : ["uncertain", "rejected", "retry"].includes(m.status) &&
            m.result.cause)
      )
        continue;
    }
    const moved = await sql(
      `insert into fleet_offsets(gateway_id,topic,seq,ts_ms) values($1,$2,$3,$4)
      on conflict(gateway_id,topic) do update set seq=excluded.seq,ts_ms=excluded.ts_ms
      where fleet_offsets.seq<excluded.seq and fleet_offsets.ts_ms<=excluded.ts_ms returning seq`,
      [id, m.topic, m.seq, m.ts_ms],
    );
    if (!moved.length) continue;
    if (route === "status") {
      // Only an online, signed installation ACK supersedes an edge grant.
      // Keep its historical interval: the next batch can still contain a
      // serving made while the gateway was disconnected on the prior plan.
      if (m.online && gateway.ack_version < g.version) {
        await sql(
          "delete from offline_meal_plans where gateway_id=$1 and version<$2 and issued_ms>=$3",
          [id, g.version, m.ts_ms],
        );
        await sql(
          "update offline_meal_plans set expires_ms=$3 where gateway_id=$1 and version<$2 and expires_ms>$3",
          [id, g.version, m.ts_ms],
        );
      }
      await sql(
        `update gateways set last_seen_ms=$2,online=$3,ack_version=case when $3 then version else ack_version end,
          stop_ack_version=case when $3 and $4::boolean and exists(select 1 from fleet_blocked where gateway_id=$1)
          then version else stop_ack_version end where id=$1`,
        [id, m.ts_ms, m.online, g.maintenance],
      );
      if (m.online && !g.maintenance && s.fault === "none")
        await rememberOfflinePlan(sql, s.plan);
      if (!m.online) {
        await sql("update devices set online=false where gateway_id=$1", [id]);
        await sql("update streams set online=false where habitat_id=$1", [
          g.habitat_id,
        ]);
      }
    } else if (kind === "telemetry") {
      await sql(
        "update devices set last_seen_ms=$2,readings=$3,online=$4,telemetry_version=$6 where id=$1 and gateway_id=$5",
        [device, m.ts_ms, JSON.stringify(m.readings), m.online, id, g.version],
      );
      if (m.online)
        await recordClimate(
          sql,
          device,
          id,
          m.ts_ms,
          m.readings,
          now,
          trustedField,
        );
      if (environment.safeParse(m.readings).success)
        signals.push({
          device,
          at: m.ts_ms,
          flags: m.readings,
          complete: m.online === true,
        });
      if (m.readings.stream_online != null)
        await sql(
          "update streams set online=(enabled and $2) where device_id=$1",
          [device, m.online && m.readings.stream_online],
        );
      if (m.online && m.readings.remaining_g != null)
        await observeHopper(sql, device, m.readings, m.ts_ms, now, mirror);
    } else if (kind === "event") {
      if (m.kind === "offline_meal") {
        if ((await reconcileOfflineMeal(sql, device, m, now)) === "served") {
          await sql(
            `insert into device_commands(id,device_id,gateway_id,capability,source,source_id,version,created_ms,expires_ms,status,result,ack_ms)
            values($1,$2,$3,'feed.dispense','job',$1,$4,$5,$6,'served',$7,$8)
            on conflict(id) do update set status='served',ack_ms=excluded.ack_ms,result=excluded.result
            where device_commands.source='job' and device_commands.device_id=excluded.device_id`,
            [
              m.command_id,
              device,
              id,
              m.version,
              m.served_ms,
              m.served_ms + 15000,
              JSON.stringify({ units: 1, offline: true, grams: m.grams }),
              m.ts_ms,
            ],
          );
        }
      } else {
        if (
          m.active === true &&
          ["leak", "low_water", "interlock"].includes(m.kind)
        )
          signals.push({
            device,
            at: m.ts_ms,
            flags: { [m.kind]: true },
            complete: false,
          });
        await sql(
          "insert into fleet_events(gateway_id,device_id,seq,ts_ms,kind,active) values($1,$2,$3,$4,$5,$6) on conflict do nothing",
          [id, device, m.seq, m.ts_ms, m.kind, m.active],
        );
      }
    } else if (kind === "ack") {
      // A probe may be a cached response. It may assert but never clear a veto.
      if (m.status === "ok" && environment.safeParse(m.result).success)
        signals.push({ device, at: m.ts_ms, flags: m.result, complete: false });
      await sql(
        "update device_commands set status=$2,result=$3,ack_ms=$4 where id=$1",
        [m.command_id, m.status, JSON.stringify(m.result), m.ts_ms],
      );
    }
  }
  if (signals.length) {
    // A status in this batch acknowledges the schedule actually installed
    // before the alarms were known. Preserve its coverage until the next ACK.
    const wasLocked = await environmentLocked(sql, g.habitat_id);
    for (const signal of signals)
      await observeEnvironment(
        sql,
        id,
        g.habitat_id,
        signal.device,
        signal.at,
        signal.flags,
        signal.complete,
      );
    if (wasLocked !== (await environmentLocked(sql, g.habitat_id)))
      await bumpGateway(sql, g.habitat_id);
  }
}

export async function refreshFleet(db: Store, env: Runtime) {
  if (!env.fleet) return;
  // Check the last durable observations before a restart or a long gap
  // could overwrite missing trial evidence with the first fresh heartbeat.
  const rows = await db.tx(async (sql) => {
    await monitorRollout(sql, env.now());
    return sql("select id from gateways order by id");
  });
  // Bound subprocess concurrency and keep slow transports outside DB locks.
  for (let i = 0; i < rows.length; i += 4)
    await Promise.all(
      rows.slice(i, i + 4).map(async (g) => {
        const snapshot = await db.tx(async (sql) => {
          if (
            !(await sql("select id from gateways where id=$1", [g.id])).length
          )
            return;
          return fleetSnapshot(sql, g.id, env.now());
        });
        if (!snapshot) return;
        let batch: Row[];
        try {
          batch = await env.fleet!(snapshot);
        } catch {
          return;
        }
        await db.tx((sql) =>
          receiveFleet(
            sql,
            snapshot,
            batch,
            env.now(),
            true,
            !env.local &&
              !!env.fieldReceipts?.gateways.includes(
                snapshot.config.gateway_id,
              ),
          ),
        );
      }),
    );
  await db.tx(async (sql) => {
    await sampleFleet(sql, env.now());
    if ((await monitorRollout(sql, env.now())) === "rolled_back") return;
    for (const d of await protectionProbes(sql)) {
      await issue(
        sql,
        env,
        d,
        "env.read",
        "admin",
        "trial:" + d.rollout + ":" + d.gateway_id,
      );
      if ((await monitorRollout(sql, env.now())) === "rolled_back") break;
    }
  });
}

async function issue(
  sql: SQL,
  env: Runtime,
  d: Row,
  cap: string,
  source: "job" | "admin",
  ref: string,
  dose?: number | null,
) {
  const now = env.now();
  const [old] = await sql(
    "select * from device_commands where source=$1 and source_id=$2",
    [source, ref],
  );
  if (old && (old.device_id !== d.id || old.capability !== cap))
    deny(409, "IDEMPOTENCY_CONFLICT");
  if (
    old &&
    ((source === "admin" && ["ok", "rejected"].includes(old.status)) ||
      ["served", "uncertain"].includes(old.status))
  )
    return old;
  // A lost acknowledgement or restart provides no evidence of non-execution.
  // Never reissue a dose to discover its outcome. Reconcile or inspect it.
  if (source === "job" && old && ["timeout", "pending"].includes(old.status))
    return { status: "uncertain", result: { cause: "unconfirmed-command" } };
  const snapshot = await fleetSnapshot(sql, d.gateway_id, now);
  const g = snapshot.config,
    id = old?.id ?? (source === "job" ? ref : uuid());
  const command = {
    topic: "gh/" + g.site_id + "/" + g.gateway_id + "/" + d.id + "/cmd",
    command_id: id,
    version: g.version,
    capability: cap,
    params:
      source === "job"
        ? dose == null
          ? { units: 1 }
          : { units: 1, grams: dose }
        : {},
    expires_at: now + 15000,
  };
  await sql(
    `insert into device_commands(id,device_id,gateway_id,capability,source,source_id,version,created_ms,expires_ms,status)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending') on conflict(id) do update set version=excluded.version,
    created_ms=excluded.created_ms,expires_ms=excluded.expires_ms,status='pending',ack_ms=null,result='{}'`,
    [
      id,
      d.id,
      g.gateway_id,
      cap,
      source,
      ref,
      g.version,
      now,
      command.expires_at,
    ],
  );
  let messages: Row[] = [];
  try {
    messages = await env.fleet!(snapshot, command);
  } catch {
    /* A missing ACK never proves service. */
  }
  await receiveFleet(
    sql,
    snapshot,
    messages,
    env.now(),
    true,
    !env.local &&
      !!env.fieldReceipts?.gateways.includes(snapshot.config.gateway_id),
  );
  await sql(
    "update device_commands set status='timeout' where id=$1 and status='pending'",
    [id],
  );
  return one(sql, "select * from device_commands where id=$1", [id]);
}

export async function probe(c: Context) {
  if (!c.env.fleet) deny(503, "FLEET_UNAVAILABLE");
  const d = await one(c.sql, "select * from devices where id=$1", [
    c.params.id,
  ]);
  if (!d.capabilities.includes(c.body.capability))
    deny(409, "FLEET_CAPABILITY");
  const r = await issue(
    c.sql,
    c.env,
    d,
    c.body.capability,
    "admin",
    c.body.request_id,
  );
  return { id: r.id, status: r.status, result: r.result };
}

export async function dispatchFleet(
  sql: SQL,
  env: Runtime,
  j: Row,
  p: Row,
  s: Row,
) {
  if (
    (await sql("select 1 from fleet_blocked where habitat_id=$1", [p.habitat]))
      .length
  )
    return { status: "uncertain", cause: "protection-stop" };
  if (await environmentLocked(sql, p.habitat))
    return { status: "rejected", cause: "ENVIRONMENT_UNSAFE" };
  const cap = s.kind === "meal" ? "feed.dispense" : "treat.toss";
  const [d] = await sql(
    `select d.* from devices d join pets p on p.habitat=d.habitat_id
     join jobs j on j.id=$3 and j.pet=p.id join slots s on s.id=j.slot and s.pet=p.id
     join feeding_slot_access a on a.id=s.id and a.can_dispatch
     where d.habitat_id=$1 and d.capabilities ? $2 and s.id=$4 and s.kind=$5
       and p.health='active' and not p.maintenance and not p.stream_paused
       and j.state in ('scheduled','queued','retrying','waiting_pet','dispatching')
       and not exists(select 1 from ledger l where l.job=j.id and l.kind='served')
       and s.grams is not distinct from $6::int and not s.retired
       and not exists(select 1 from meal_preparations m where m.slot=s.id)`,
    [p.habitat, cap, j.id, s.id, s.kind, s.grams ?? null],
  );
  if (!d) return { status: "retry", cause: "device-unavailable" };
  const r = await issue(sql, env, d, cap, "job", j.id, s.grams);
  if (r.status === "served" && r.result.grams !== (s.grams ?? undefined))
    return { status: "uncertain", cause: "portion-mismatch" };
  return {
    status: r.status === "timeout" ? "retry" : r.status,
    cause:
      r.result.cause ??
      (r.status === "timeout" ? "transport-timeout" : undefined),
    units: r.result.units,
    grams: r.result.grams,
  };
}
