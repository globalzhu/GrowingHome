import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, equal, ok, one, sign, uuid } from "./base";
import type { SQL, Row } from "./db";
import { textFlags } from "./room-chat";

export async function checkMealMessageRetry(sql: SQL, o: Row, b: Row) {
  const [prior] = await sql(
    "select m.message,ms.message_state from meal_messages m join meal_message_status ms on ms.order_id=m.order_id where m.order_id=$1",
    [o.id],
  );
  if (
    (b.anonymous ?? false) !== o.requested_anonymous ||
    b.message?.trim() !== prior?.message
  )
    deny(409, "IDEMPOTENCY_CONFLICT");
  o.message_state = prior?.message_state ?? null;
}

export async function saveMealMessage(
  sql: SQL,
  o: Row,
  s: Row,
  u: Row,
  b: Row,
  now: number,
) {
  if (o.user_id !== u.id || o.slot !== s.id) deny(403, "FORBIDDEN");
  if (b.anonymous) {
    const locked = await one(
      sql,
      "update orders set requested_anonymous=true where id=$1 and user_id=$2 returning anonymous",
      [o.id, u.id],
    );
    o.anonymous = locked.anonymous;
  }
  o.message_state = null;
  if (b.message == null) return;
  if (u.guest || u.deletion_ms != null) deny(403, "MEMBER_REQUIRED");
  if (s.kind !== "meal") deny(422, "MEAL_MESSAGE_ONLY");
  const [mute] = await sql(
    "select until_ms::float8 as until_ms from community_mutes where user_id=$1 and until_ms>$2",
    [u.id, now],
  );
  if (mute) deny(403, "COMMUNITY_MUTED", { until_ms: mute.until_ms });
  const message = b.message.trim();
  if (
    !message ||
    message.length > 80 ||
    textFlags(message).length ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(message.replace(/\u200d/g, ""))
  )
    deny(422, "MEAL_MESSAGE_UNSAFE");
  await sql(
    "insert into meal_messages(id,order_id,pet,message,created_ms) values($1,$2,$3,$4,$5)",
    [uuid(), o.id, s.pet, message, now],
  );
  o.message_state = "pending";
}

export async function receiptSponsors(sql: SQL, job: string): Promise<Row[]> {
  return sql(
    "select user_id id,nickname from meal_sponsors where job=$1 order by created_ms,order_id",
    [job],
  );
}

// Only invoke after verifying ownership of the receipt or its share token.
// Never expose IDs, pending text, moderation history or staff information.
export async function receiptMessages(sql: SQL, job: string): Promise<Row[]> {
  return sql(
    `select ms.nickname,m.message from meal_sponsors ms
 join meal_messages m on m.order_id=ms.order_id and m.state='approved'
 join jobs j on j.id=ms.job and j.pet=m.pet and j.state='served'
 join receipts r on r.job=j.id join users u on u.id=ms.user_id
 where ms.job=$1 and u.deletion_ms is null and not u.guest
 order by ms.created_ms,ms.order_id`,
    [job],
  );
}
export async function exportMealMessages(
  sql: SQL,
  userId: string,
): Promise<Row[]> {
  return sql(
    `select m.order_id,m.pet,m.message,m.state,o.anonymous,m.created_ms::float8 created_ms,m.reviewed_ms::float8 reviewed_ms
 from meal_messages m join orders o on o.id=m.order_id where o.user_id=$1 order by m.created_ms,m.id`,
    [userId],
  );
}

const eligible = `from meal_messages m join orders o on o.id=m.order_id
 join slots s on s.id=o.slot and s.pet=m.pet join pets p on p.id=m.pet
 join users u on u.id=o.user_id
 where o.state in ('paid','served') and s.kind='meal' and u.deletion_ms is null and not u.guest
 and (p.health<>'departed' or o.state='served')`;
const pageSize = 30;
function cursor(secret: string, state: string, ms: number, id: string) {
  const data = Buffer.from(JSON.stringify([state, ms, id])).toString(
    "base64url",
  );
  return data + "." + sign(secret, "meal-messages/" + data);
}
function position(
  secret: string,
  state: string,
  raw: unknown,
): [number, string] | null {
  if (raw === undefined) return null;
  if (
    typeof raw !== "string" ||
    raw.length > 300 ||
    !/^[-_a-zA-Z0-9]+\.[a-f0-9]{64}$/.test(raw)
  )
    deny(400, "INVALID_CURSOR");
  const [data, sig] = raw.split(".");
  if (!equal(sign(secret, "meal-messages/" + data), sig!))
    deny(400, "INVALID_CURSOR");
  const [scope, time, id] = JSON.parse(
    Buffer.from(data!, "base64url").toString("utf8"),
  );
  if (state !== scope || !Number.isSafeInteger(time) || typeof id !== "string")
    deny(400, "INVALID_CURSOR");
  return [time, id];
}

export async function mealMessages(op: Op, c: Context) {
  if (op !== "mealMessageDesk" && op !== "reviewMealMessage") return;
  const { sql, body, query, env, staff, now } = c;
  if (!staff || !["operations", "admin"].includes(staff.actor))
    deny(403, "FORBIDDEN");
  if (op === "mealMessageDesk") {
    const state = query.state ?? "pending";
    if (
      typeof state !== "string" ||
      !["pending", "approved", "rejected", "all"].includes(state)
    )
      deny(400, "INVALID_FILTER");
    const after = position(env.secret, state, query.cursor);
    const totals = await one(
      sql,
      `select count(*) filter(where m.state='pending')::int pending,
     count(*) filter(where m.state='approved')::int approved,count(*) filter(where m.state='rejected')::int rejected ${eligible}`,
    );
    const rows = await sql(
      `select m.id,m.pet,p.name,s.day,s.due_ms::float8 due_ms,m.message,o.anonymous,m.state,
    m.created_ms::float8 created_ms,m.reviewed_ms::float8 reviewed_ms,m.reason
    ${eligible} and ($1::text='all' or m.state=$1)
    and ($2::bigint is null or (m.created_ms,m.id)<($2::bigint,$3::text))
    order by m.created_ms desc,m.id desc limit 31`,
      [state, after?.[0] ?? null, after?.[1] ?? null],
    );
    const items = rows.slice(0, pageSize),
      last = items.at(-1);
    return {
      items,
      totals,
      next_cursor:
        rows.length > pageSize && last
          ? cursor(env.secret, state, last.created_ms, last.id)
          : null,
    };
  }
  const row = await one(
    sql,
    `select m.state,m.reason ${eligible} and m.id=$1 for update of m,o`,
    [c.params.id],
  );
  if (row.state !== "pending") {
    if (row.state === body.decision && row.reason === (body.reason ?? null))
      return ok;
    deny(409, "MEAL_MESSAGE_REVIEWED");
  }
  await sql(
    "update meal_messages set state=$2,reviewed_ms=$3,reviewer=$4,reason=$5 where id=$1",
    [c.params.id, body.decision, now, staff.actor, body.reason ?? null],
  );
  return ok;
}
