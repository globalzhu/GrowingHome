import type { Op } from "../../packages/contracts/registry";
import { type Context, day, deny, equal, one, sha, sign, uuid } from "./base";
import type { Row, SQL } from "./db";

const limit = 40;
const columns = `h.id,h.pet,h.kind,h.at_ms::float8,h.grams,h.note,h.public_summary,
  h.version,h.reason,h.state,h.recorded_by,h.recorded_ms::float8,
  case when h.source='milestone' and exists(select 1 from care_schedule where milestone_id=h.id)
       then 'checkup' else h.source end as source,
  case when h.state='withdrawn' then 'private' when h.public_summary is not null then 'public'
       when h.source='milestone' and h.version=1 then 'members' else 'private' end as visibility`;

// Deliberately select only the publication fields. Even if a future chart
// field contains an address or contact, there is no route to the public DTO.
export async function publicHealth(sql: SQL, petID: string, now: number) {
  const rows = await sql(
    `select kind,at_ms::float8,grams,public_summary from current_pet_health
   where pet=$1 and state='active' and public_summary is not null and at_ms<=$2 and recorded_ms<=$2
   order by at_ms desc,id desc limit 20`,
    [petID, now],
  );
  return rows.map((r) => ({
    kind: r.kind,
    day: day(r.at_ms),
    grams: r.grams,
    public_summary: r.public_summary,
  }));
}

// Internal welfare decisions must also include the latest *private* reading.
// Never use this helper to populate a public profile or the member timeline.
export async function latestWeight(
  sql: SQL,
  petID: string,
  now: number,
): Promise<{ grams: number; at_ms: number } | null> {
  const [r] = await sql<{ grams: number; at_ms: number }>(
    `select grams,at_ms::float8 from current_pet_health
   where pet=$1 and kind='weight' and state='active' and at_ms<=$2 and recorded_ms<=$2
   order by at_ms desc,id desc limit 1`,
    [petID, now],
  );
  return r ?? null;
}

export async function ensureWeightSlot(
  sql: SQL,
  petID: string,
  at: number,
  except?: string,
) {
  if (
    (
      await sql(
        `select 1 from current_pet_health where pet=$1 and kind='weight'
   and at_ms=$2 and state='active' and ($3::text is null or id<>$3)`,
        [petID, at, except ?? null],
      )
    ).length
  )
    deny(409, "MILESTONE_EXISTS");
}

export async function weightChanged(sql: SQL, petID: string, now: number) {
  // The policy module reads latestWeight during an update. Resolve it only
  // when the entire measurement and its care task are visible in this tx.
  const { refreshWeight } = await import("./welfare-admin");
  await refreshWeight(sql, petID, now);
}

async function list(c: Context) {
  const {
    sql,
    now,
    params: { id },
    query: { cursor },
  } = c;
  await one(sql, "select id from pets where id=$1", [id]);
  const seal = (token: string) =>
    sign(c.env.secret, JSON.stringify(["vet", c.staff!.token, id, token]));
  let at: number | null = null,
    key: string | null = null;
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || cursor.length > 1250)
      deny(422, "INVALID_CURSOR");
    const match = cursor.match(/^([\w-]+)\.([a-f0-9]{64})$/);
    if (!match || !equal(match[2], seal(match[1]))) deny(422, "INVALID_CURSOR");
    [at, key] = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
  }
  const rows = await sql(
    `select ${columns} from current_pet_health h
   where h.pet=$1 and ($2::bigint is null or (h.at_ms,h.id)<($2::bigint,$3::text))
   order by h.at_ms desc,h.id desc limit $4`,
    [id, at, key, limit + 1],
  );
  const items = rows.slice(0, limit),
    last = items.at(-1);
  let next_cursor: string | null = null;
  if (last && rows.length > limit) {
    const token = Buffer.from(JSON.stringify([last.at_ms, last.id])).toString(
      "base64url",
    );
    next_cursor = token + "." + seal(token);
  }
  return { items, next_cursor, as_of_ms: now };
}

async function write(c: Context, withdraw: boolean) {
  const {
    sql,
    now,
    body: b,
    params: { id },
  } = c;
  const digest = sha(JSON.stringify([c.staff!.token, withdraw, id, b]));
  const [seen] = await sql(
    `select ${columns},h.request_digest from pet_health_records h where request_id=$1`,
    [b.request_id],
  );
  if (seen) {
    if (seen.request_digest !== digest) deny(409, "IDEMPOTENCY_CONFLICT");
    const { request_digest, ...record } = seen;
    return record;
  }
  const previous: Row | undefined =
    withdraw || b.record_id
      ? await one(
          sql,
          "select * from current_pet_health where id=$1 and ($2::text is null or pet=$2)",
          [withdraw ? id : b.record_id, withdraw ? null : id],
        )
      : undefined;
  const pet = await one(
    sql,
    "select id,health from pets where id=$1 for update",
    [previous?.pet ?? id],
  );
  if (!previous && pet.health === "departed") deny(409, "RESIDENT_DEPARTED");
  if (previous) {
    if (previous.state === "withdrawn") deny(409, "HEALTH_WITHDRAWN");
    if (previous.version !== b.version) deny(409, "HEALTH_VERSION_CONFLICT");
    if (!withdraw && b.kind !== previous.kind)
      deny(409, "HEALTH_KIND_MISMATCH");
  }
  const data = withdraw ? previous! : b;
  const at = Number(data.at_ms);
  if (!withdraw && at > now) deny(422, "HEALTH_FUTURE");
  if (!withdraw && data.kind === "weight")
    await ensureWeightSlot(sql, pet.id, at, previous?.id);
  const recordId = previous?.id ?? uuid(),
    version = (previous?.version ?? 0) + 1;
  const [created] = await sql(
    `insert into pet_health_records
   (id,version,pet,kind,at_ms,grams,note,public_summary,state,reason,source,recorded_by,recorded_ms,request_id,request_digest)
   values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
   on conflict do nothing returning id`,
    [
      recordId,
      version,
      pet.id,
      data.kind,
      at,
      data.grams ?? null,
      data.note,
      withdraw ? null : data.public_summary,
      withdraw ? "withdrawn" : "active",
      b.reason ?? null,
      previous?.source ?? "vet",
      c.staff!.actor,
      now,
      b.request_id,
      digest,
    ],
  );
  if (!created) deny(409, "HEALTH_VERSION_CONFLICT");
  if (data.kind === "weight") await weightChanged(sql, pet.id, now);
  // Only invalidate a shared projection. Never broadcast a private chart change.
  if (previous?.public_summary || (!withdraw && data.public_summary)) {
    await sql(
      `insert into event_outbox(channel,kind,detail,ts)
      select 'habitat:'||habitat,'state',jsonb_build_object('pet',id,
       'health',case when maintenance and health='active' then 'maintenance' else health end,
       'available',health='active' and fault='none' and not maintenance and not stream_paused),$2
      from pets where id=$1`,
      [pet.id, now],
    );
  }
  return one(
    sql,
    `select ${columns} from pet_health_records h where h.id=$1 and h.version=$2`,
    [recordId, version],
  );
}

export async function vetHealth(op: Op, c: Context) {
  if (
    ![
      "vetRecords",
      "vetHistory",
      "saveVetRecord",
      "withdrawVetRecord",
    ].includes(op)
  )
    return;
  if (!["vet", "admin"].includes(c.staff?.actor)) deny(403, "FORBIDDEN");
  if (op === "vetRecords") return list(c);
  if (op === "vetHistory") {
    const items = await c.sql(
      `select ${columns} from pet_health_records h where h.id=$1 order by h.version desc`,
      [c.params.id],
    );
    if (!items.length) deny(404, "NOT_FOUND");
    return { items };
  }
  return write(c, op === "withdrawVetRecord");
}
