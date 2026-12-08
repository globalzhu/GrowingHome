import { cancelStays } from "./stay-data";
import { cancelOpenVisits } from "./visits";
import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  DAY,
  deny,
  equal,
  notice,
  ok,
  one,
  sign,
  uuid,
} from "./base";
import type { Row } from "./db";
import { auth, expireAccounts } from "./auth";
import { finishVoice } from "./voice";

const pageSize = 25;
const summary = `select u.id,u.email,u.nickname,u.adult,u.created_ms::float8,u.deletion_ms::float8,
  b.user_id is not null as banned,b.reason as ban_reason,m.until_ms::float8 as muted_until,r.reviewed_ms::float8
  from users u left join customer_bans b on b.user_id=u.id
  left join community_mutes m on m.user_id=u.id and m.until_ms>$1
  left join customer_reviews r on r.user_id=u.id and r.deadline_ms=u.deletion_ms
  where not u.guest`;
function publicFields(u: Row) {
  return {
    id: u.id,
    nickname: u.nickname,
    email_masked: u.email ? u.email.slice(0, 1) + "***@***" : "—",
    created_ms: u.created_ms,
    banned: u.banned,
    muted_until: u.muted_until,
    deletion_ms: u.deletion_ms,
    reviewed_ms: u.reviewed_ms,
  };
}
async function directory(c: Context) {
  const { q = "", cursor, pending = "false" } = c.query;
  if (
    typeof q !== "string" ||
    q.length > 254 ||
    q.includes("\0") ||
    !["true", "false"].includes(pending) ||
    typeof pending !== "string"
  )
    deny(400, "INVALID_QUERY");
  const term = q.trim();
  const mac = (value: string) =>
    sign(c.env.secret, JSON.stringify(["customers", term, pending, value]));
  let before: number | null = null,
    last: string | null = null;
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || cursor.length > 600)
      deny(400, "INVALID_CURSOR");
    const [data, sig, ...rest] = cursor.split(".");
    if (!data || !sig || rest.length || !equal(sig, mac(data)))
      deny(400, "INVALID_CURSOR");
    try {
      [before, last] = JSON.parse(Buffer.from(data, "base64url").toString());
    } catch {
      deny(400, "INVALID_CURSOR");
    }
    if (!Number.isSafeInteger(before) || typeof last !== "string")
      deny(400, "INVALID_CURSOR");
  }
  const rows = await c.sql(
    `${summary}
    and (not $2::boolean or u.deletion_ms is not null)
    and ($3::text='' or strpos(lower(u.id),lower($3))>0 or strpos(lower(u.nickname),lower($3))>0
      or strpos(lower(u.email),lower($3))>0)
    and ($4::bigint is null or (u.created_ms,u.id)<($4,$5::text))
    order by u.created_ms desc,u.id desc limit $6`,
    [c.now, pending === "true", term, before, last, pageSize + 1],
  );
  const items = rows.slice(0, pageSize).map(publicFields);
  let next_cursor = null;
  if (rows.length > pageSize) {
    const u = items.at(-1)!;
    const data = Buffer.from(JSON.stringify([u.created_ms, u.id])).toString(
      "base64url",
    );
    next_cursor = data + "." + mac(data);
  }
  return { items, next_cursor };
}

async function detail(c: Context, u: Row) {
  const { sql, now } = c,
    id = u.id;
  const orders = await sql(
    `select * from (
    select o.id,s.kind,o.state,o.amount_minor,o.created_ms::float8,s.pet
      from orders o join slots s on s.id=o.slot where o.user_id=$1
    union all select r.id,g.kind,r.state,r.amount,r.ts::float8,g.pet
      from retail r join goods g on g.id=r.good where r.owner_id=$1
    ) recent order by created_ms desc,id limit 50`,
    [id],
  );
  const adoptions = await sql(
    `select a.pet,p.name,a.active,a.started::float8 from adoptions a join pets p on p.id=a.pet
    where a.user_id=$1 order by a.started desc,a.pet`,
    [id],
  );
  const bonds = await sql(
    "select b.pet,p.name,b.points from bonds b join pets p on p.id=b.pet where b.user_id=$1 order by b.points desc,b.pet",
    [id],
  );
  const devices = await sql(
    `select device_label label,last_active_ms::float8,refresh_until::float8 expires_ms
    from sessions where user_id=$1 and refresh_until>$2 order by last_active_ms desc,id limit 50`,
    [id, now],
  );
  const notes = await sql(
    `select body as text,actor,created_ms::float8 from customer_notes
    where user_id=$1 and action='note' order by created_ms desc,id limit 50`,
    [id],
  );
  const counts = await one(
    sql,
    `select
    count(*) filter(where kind='password' and subject=$1)>=3 password_failures,
    count(*) filter(where kind='factor' and subject=$2)>=3 factor_failures,
    exists(select 1 from reports r join contributions p on p.id=r.post where p.owner_id=$2 and r.ts>$4) community_reports
    from attempts where ts>$3`,
    [sign(c.env.secret, u.email ?? ""), id, now - 900000, now - 30 * DAY],
  );
  const flags: Record<string, boolean> = {
    ...counts,
    excessive_sessions: devices.length >= 5,
    muted: u.muted_until != null,
    banned: u.banned,
    deletion_pending: u.deletion_ms != null,
  };
  return {
    ...publicFields(u),
    email: u.email,
    adult: u.adult,
    as_of_ms: now,
    ban_reason: u.ban_reason,
    orders,
    adoptions,
    bonds,
    devices,
    notes,
    risks: Object.keys(flags).filter((k) => flags[k]),
  };
}

async function revoke(c: Context, u: Row) {
  const { sql, now } = c;
  await sql(
    `insert into customer_revocations(user_id,revoked_ms) values($1,$2)
    on conflict(user_id) do update set revoked_ms=excluded.revoked_ms`,
    [u.id, now],
  );
  for (const table of [
    "sessions",
    "known_devices",
    "factor_challenges",
    "passkey_requests",
    "watch_tickets",
  ])
    await sql("delete from " + table + " where user_id=$1", [u.id]);
  await sql("delete from challenges where email=$1 or purpose=$2", [
    u.email,
    "change-" + u.id,
  ]);
  await sql(
    "delete from email_changes where user_id=$1 and rollback_hash is null",
    [u.id],
  );
  const ended = await sql(
    `update controls set state='ended',ended_ms=least($2,coalesce(deadline_ms,$2)),end_reason='SESSION_REVOKED'
    where user_id=$1 and state in ('queued','active') returning pet`,
    [u.id, now],
  );
  for (const seat of ended)
    await sql(
      `insert into event_outbox(channel,kind,detail,ts)
    select 'habitat:'||habitat,'control.queue',jsonb_build_object('pet',id),$2 from pets where id=$1`,
      [seat.pet, now],
    );
}

export async function customerAdmin(op: Op, c: Context) {
  if (
    !["customers", "customerDetail", "customerAction", "customerNote"].includes(
      op,
    )
  )
    return;
  const {
      sql,
      now,
      params: { id },
      body: b,
    } = c,
    actor = c.staff?.actor;
  if (actor !== "support" && actor !== "admin") deny(403, "FORBIDDEN");
  if (op === "customers") return directory(c);
  if (!id || id.length > 180 || id.includes("\0")) deny(400, "INVALID_QUERY");
  const action = op === "customerNote" ? "note" : b.action;
  if (
    ["ban", "unban", "process_deletion"].includes(action) &&
    actor !== "admin"
  )
    deny(403, "FORBIDDEN");
  const u = await one(
    sql,
    summary +
      " and u.id=$2" +
      (op === "customerDetail" ? "" : " for update of u"),
    [now, id],
  );
  if (op === "customerDetail") return detail(c, u);
  switch (action) {
    case "note":
      break;
    case "mute": {
      if (u.muted_until != null) deny(409, "CUSTOMER_STATE_CHANGED");
      const until = now + b.hours * 3600000;
      await sql(
        `insert into community_mutes values($1,$2,$3,$4,$5) on conflict(user_id) do update set
        until_ms=excluded.until_ms,reason=excluded.reason,actor=excluded.actor,created_ms=excluded.created_ms`,
        [id, until, b.reason, actor, now],
      );
      await notice(sql, id, "community.muted", String(until), now);
      break;
    }
    case "unmute":
      if (u.muted_until == null) deny(409, "CUSTOMER_STATE_CHANGED");
      await sql("delete from community_mutes where user_id=$1", [id]);
      await notice(sql, id, "community.unmuted", id, now);
      break;
    case "ban":
      if (u.banned || u.deletion_ms != null)
        deny(409, "CUSTOMER_STATE_CHANGED");
      await sql("insert into customer_bans values($1,$2,$3,$4)", [
        id,
        now,
        actor,
        b.reason,
      ]);
      await cancelStays(sql, now, "ACCOUNT_BANNED", {
        owner: id,
        silent: true,
      });
      await cancelOpenVisits(sql, now, "account-banned", id);
      await revoke(c, u);
      for (const n of await sql(
        "select * from voice_notes where user_id=$1 and state in ('approved','review','transcribing')",
        [id],
      ))
        await finishVoice(sql, n, "suppressed", "ACCOUNT_BANNED", now);
      break;
    case "unban":
      if (!u.banned) deny(409, "CUSTOMER_STATE_CHANGED");
      await sql("delete from customer_bans where user_id=$1", [id]);
      await revoke(c, u);
      break;
    case "logout":
      await revoke(c, u);
      break;
    case "reset":
      if (u.banned) deny(409, "ACCOUNT_BANNED");
      if (!u.email) deny(409, "CUSTOMER_STATE_CHANGED");
      await auth("sendCode", {
        ...c,
        body: { email: u.email, purpose: "reset" },
      });
      break;
    case "review_deletion":
      if (u.deletion_ms == null) deny(409, "NO_DELETION_REQUEST");
      if (u.reviewed_ms != null) deny(409, "CUSTOMER_STATE_CHANGED");
      await sql("insert into customer_reviews values($1,$2,$3,$4)", [
        id,
        u.deletion_ms,
        now,
        actor,
      ]);
      break;
    case "process_deletion":
      if (u.deletion_ms == null) deny(409, "NO_DELETION_REQUEST");
      if (u.deletion_ms > now) deny(409, "DELETION_COOLING_OFF");
      await expireAccounts(sql, now, id);
      return ok;
    default:
      deny(422, "INVALID_INPUT");
  }
  await sql("insert into customer_notes values($1,$2,$3,$4,$5,$6)", [
    uuid(),
    id,
    action,
    action === "note" ? b.text : b.reason,
    actor,
    now,
  ]);
  return ok;
}
