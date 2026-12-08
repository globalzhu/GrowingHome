import { sha, uuid } from "./base";
import type { SQL, Row } from "./db";

type Capability = "toy.play" | "speaker.play";
type Binding = {
  id: string;
  gateway_id: string;
  version: number;
  capability: Capability;
};

// These two devices use their own signed local adapters. A registry entry
// enables routing only. The adapter still enforces leases and welfare limits.
export async function accessory(
  sql: SQL,
  habitat: string,
  capability: Capability,
): Promise<Binding | null> {
  const [device] = await sql<Binding>(
    `select d.id,d.gateway_id,g.version,$2::text as capability
       from devices d join gateways g on g.id=d.gateway_id and g.habitat_id=d.habitat_id
       where d.habitat_id=$1 and d.capabilities ? $2 and d.type=$3 order by d.id limit 1`,
    [habitat, capability, capability === "toy.play" ? "toy" : "speaker"],
  );
  return device ?? null;
}

// Never persist user-chosen IDs, seat IDs, audio, free text, adapter payloads
// or raw exceptions in the device desk. A transport retry reuses one row.
export async function accessoryCommand(
  sql: SQL,
  device: Binding,
  businessId: string,
  now: number,
  expires: number,
  send: () => Promise<Row>,
): Promise<Row> {
  const toy = device.capability === "toy.play";
  const source = toy ? "toy" : "voice";
  const ref = sha(source + ":" + businessId);
  const [command] = await sql(
    `insert into device_commands(id,device_id,gateway_id,capability,source,source_id,version,created_ms,expires_ms,status)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')
      on conflict(source,source_id) do update set version=excluded.version,created_ms=excluded.created_ms,
        expires_ms=excluded.expires_ms,status='pending',ack_ms=null
      where device_commands.status='timeout' and device_commands.device_id=excluded.device_id
        and device_commands.gateway_id=excluded.gateway_id and device_commands.capability=excluded.capability
      returning id`,
    [
      uuid(),
      device.id,
      device.gateway_id,
      device.capability,
      source,
      ref,
      device.version,
      now,
      expires,
    ],
  );
  if (!command) return { status: "rejected", cause: "IDEMPOTENCY_CONFLICT" };
  let ack: Row;
  try {
    ack = await send();
  } catch {
    await sql("update device_commands set status='timeout' where id=$1", [
      command.id,
    ]);
    return { status: "timeout" };
  }
  const success = toy
    ? ack?.status === "applied" &&
      Number.isInteger(ack.position) &&
      ack.position >= 0 &&
      ack.position <= 100
    : ack?.status === "played";
  await sql("update device_commands set status=$2,ack_ms=$3 where id=$1", [
    command.id,
    success ? "ok" : "rejected",
    now,
  ]);
  if (success)
    return toy
      ? { status: "applied", position: ack.position }
      : { status: "played" };
  return { status: "rejected", cause: "DEVICE_VETO" };
}
