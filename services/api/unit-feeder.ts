import {
  feederSample,
  feederAction,
  memberFeederAction,
} from "../../packages/contracts/unit-power";
import { deny, log, sha, sign, type Context } from "./base";
import type { SQL } from "./db";

import {
  act,
  configureKeeperFeeder,
  control,
  current,
  dispatch,
  feederHistory,
  freshMs,
  keeperFeederStatus,
  recordReadbacks,
  type KeeperMeal,
  type Monitor,
} from "./feeder-control";
import { z } from "zod";
type Binding = {
  kit_id: string;
  asset: string;
  device: string;
  kit_part?: boolean;
};

// A standalone monitor must not edit kit.parts: that would revoke the
// existing light and oxygen schedule. A listed part must remain in use.
async function installation(sql: SQL, binding: Binding) {
  const { kit_id, asset, device } = binding;
  const [row] = await sql(
    `select k.data->'parts' parts,k.revision,k.data->'unit' unit,a.data,
       (select p.adopter from gh_unit_power p where p.kit_id=k.id) operator_id,
       (select max(h.revision) from equipment_history h where h.plan_id=a.plan_id and h.asset_ids ? a.id) service
     from gh_unit_kits k join equipment_assets a on a.id=$2
     where k.id=$1 and k.data->>'phase'<>'paused' and a.plan_id='GH-040'
       and a.data->>'state'='installed'
       and a.data#>>'{inventory,in_stock}'='true'
       and a.data#>>'{inventory,condition}' in ('normal','unchecked')
       and a.data->>'location'=(k.data#>>'{unit,name}') || ' · 涂鸦喂食器 · ' || $3::text
       and not exists (select 1 from gh_unit_kits other where other.id<>k.id
         and other.data->'parts' @> jsonb_build_array(jsonb_build_object('asset',a.id)))`,
    [kit_id, asset, device],
  );
  if (!row) return null;
  const part = row.parts.find((p: { asset: string }) => p.asset === asset);
  if (part ? part.role !== "use" : binding.kit_part) return null;
  return {
    selected: Boolean(part),
    scope: sha(
      JSON.stringify([
        kit_id,
        asset,
        device,
        row.revision,
        row.unit,
        row.data,
        row.operator_id,
        row.service,
      ]),
    ),
  };
}

export async function pairFeeder(c: Context) {
  const { asset, device } = c.body;
  const kit = c.params.id;
  const installed = await installation(c.sql, { kit_id: kit, asset, device });
  if (!installed) deny(409, "INSTALLATION");
  const key = Buffer.from(
    sign(
      c.env.secret,
      JSON.stringify(["feeder-monitor-v1", kit, asset, device]),
    ),
    "hex",
  ).toString("base64url");
  const digest = sha(key);
  const [existing] = await c.sql(
    `select key_hash,kit_part from gh_unit_feeder where kit_id=$1 or asset=$2 or device=$3
     union all select key_hash,false from gh_unit_power where device=$3`,
    [kit, asset, device],
  );
  if (existing) {
    if (existing.key_hash !== digest) deny(409, "ALREADY_PAIRED");
    if (existing.kit_part && !installed.selected) deny(409, "INSTALLATION");
    return { key };
  }
  await c.sql(
    `insert into gh_unit_feeder(kit_id,asset,device,key_hash,kit_part)
     values($1,$2,$3,$4,$5)`,
    [kit, asset, device, digest, installed.selected],
  );
  await log(c.sql, "admin", "unit_feeder_pair", kit, { asset }, c.now);
  return { key };
}

export async function feederMonitor(sql: SQL, kit: string, now: number) {
  const [f] = await sql<Monitor>(
    "select * from gh_unit_feeder where kit_id=$1",
    [kit],
  );
  const installed = f && (await installation(sql, f));
  if (!installed) return null;
  return {
    asset: f.asset,
    observed: Number(f.observed_ms),
    on: current(f, now) ? f.switch_on : null,
    control: await control(sql, f, installed.scope, now),
  };
}

// Call only after checking keeper permissions. No hardware identifiers or
// raw grants are exposed in the mobile plan.
export async function smartFeeder(sql: SQL, kit: string, now: number) {
  const [f] = await sql<Monitor>(
    "select * from gh_unit_feeder where kit_id=$1",
    [kit],
  );
  const installed = f && (await installation(sql, f));
  if (!installed) return null;
  return keeperFeederStatus(sql, f, installed.scope, now);
}

// Must run in the same transaction as the keeper revision change. Pausing
// remains possible even when hardware is offline or has been disconnected.
export async function syncSmartFeeder(
  sql: SQL,
  kit: string,
  now: number,
  keeperRevision: number,
  desired: KeeperMeal | "manual" | null,
) {
  const [f] = await sql<Monitor>(
    "select * from gh_unit_feeder where kit_id=$1",
    [kit],
  );
  if (!f) {
    if (desired && desired !== "manual") deny(409, "FEEDER_UNSAFE");
    return;
  }
  const installed = desired && (await installation(sql, f));
  await configureKeeperFeeder(
    sql,
    f,
    installed?.scope ?? null,
    now,
    keeperRevision,
    desired,
  );
}

export async function feederStatus(
  sql: SQL,
  kit: string,
  now: number,
  before?: string,
) {
  const monitor = await feederMonitor(sql, kit, now);
  if (!monitor) return null;
  return { ...monitor, history: await feederHistory(sql, kit, now, before) };
}

export async function adminFeeder(c: Context) {
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const [f] = await c.sql<Monitor>(
    "select * from gh_unit_feeder where kit_id=$1",
    [c.params.id],
  );
  const installed = f && (await installation(c.sql, f));
  if (!installed) deny(409, "INSTALLATION");
  return act(c.sql, f, installed, c.now, feederAction.parse(c.body));
}

const roomScope = z.strictObject({
  pet: z.string().regex(/^[a-zA-Z0-9-]{1,40}$/),
  channel: z.uuid(),
});
export async function memberFeeder(
  sql: SQL,
  uid: string,
  now: number,
  body: unknown,
  query: Record<string, unknown>,
) {
  const room = roomScope.parse(query);
  const { kit, ...action } = memberFeederAction.parse(body);
  const [f] = await sql<Monitor>(
    "select * from gh_unit_feeder where kit_id=$1",
    [kit],
  );
  const installed = f && (await installation(sql, f));
  if (!installed) deny(403, "FORBIDDEN");
  return act(sql, f, installed, now, action, { uid, room });
}

export async function feederReport(
  sql: SQL,
  auth: string | undefined,
  body: unknown,
  now: number,
  idle?: (kit: string) => void,
) {
  const key = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(auth ?? "")?.[1];
  if (!key) deny(401, "EDGE_KEY");
  const [f] = await sql<Monitor>(
    "select * from gh_unit_feeder where key_hash=$1",
    [sha(key)],
  );
  if (!f) deny(401, "EDGE_KEY");
  const sample = feederSample.parse(body);
  const { asset, at, on } = sample;
  const installed = asset === f.asset && (await installation(sql, f));
  if (!installed) deny(403, "INSTALLATION");
  if (at <= now - freshMs || at > now + 2000) deny(409, "FEEDER_STALE");
  const v2 = "v" in sample ? sample : null;
  const pulse = v2?.pulse ?? null;
  const half_second = v2?.halfSecond === true;
  const rows = await sql(
    `update gh_unit_feeder set observed_ms=$2,switch_on=$3,kit_part=$4,pulse=$5,received_ms=$6,half_second=$7,waiting_slot=null
     where kit_id=$1 and observed_ms<$2 returning kit_id`,
    [f.kit_id, at, on, installed.selected, pulse, now, half_second],
  );
  if (!rows.length) deny(409, "FEEDER_STALE");
  const reply = await dispatch(
    sql,
    { ...f, observed_ms: at, switch_on: on, pulse, half_second },
    installed.scope,
    now,
    v2,
  );
  // A delayed receipt can supplement an uncertain record, but must never
  // settle it again, change quota, or unlock the controller.
  if (v2?.receipt?.timing) await recordReadbacks(sql, f, v2);
  if (v2 && !reply.command) idle?.(f.kit_id);
  return reply;
}
