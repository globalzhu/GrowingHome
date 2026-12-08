import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  deny,
  equal,
  Failure,
  notice,
  one,
  sha,
  sign,
  uuid,
} from "./base";
import type { Row, SQL } from "./db";
import { guardianEligible, keeper } from "./growth";
import { chargeVisit, refundVisit } from "./visit-payments";

const schedule = `select v.*,v.starts_ms+v.duration_minutes*60000::bigint ends_ms,
  v.capacity-(select count(*)::int from applications a where a.kind='visits' and a.slot=v.id and a.state<>'declined') remaining
  from visit_slots v`;
const tickets = `select a.id booking,a.slot,a.owner_id,a.ts,a.state,t.redeemed_ms,t.cancelled_ms withdrawn_ms,
 coalesce(r.amount_minor,0) refunded_minor,s.* from applications a
 join visit_tickets t on t.application=a.id
 join (${schedule}) s on s.id=a.slot
 left join visit_finance_entries r on r.order_id=a.id and r.kind='refund'
 where a.kind='visits'`;

async function priority(c: Context) {
  if (!c.user || c.user.guest || c.user.deletion_ms != null)
    return { guardian: false, keeper_priority: false };
  // The family entitlement follows an active relationship. Overall keeper
  // level uses the same lifetime points as the growth account.
  const r = await one(
    c.sql,
    `select coalesce(max(b.points) filter(where a.active and p.health<>'departed'),0) points,
    coalesce(sum(b.points),0) total from bonds b
    left join adoptions a on a.user_id=b.user_id and a.pet=b.pet
    left join pets p on p.id=b.pet where b.user_id=$1`,
    [c.user.id],
  );
  return {
    guardian: guardianEligible(Number(r.points)),
    keeper_priority: keeper(Number(r.total)) >= 5,
  };
}
type Access = { enabled: boolean; guardian: boolean; keeper_priority: boolean };
function slot(r: Row, c: Context, access: Access) {
  const starts_ms = Number(r.starts_ms),
    ends_ms = Number(r.ends_ms),
    public_ms = Number(r.public_ms),
    priority_only = public_ms > c.now,
    cancelled = r.cancelled_ms != null;
  return {
    id: r.id,
    site_id: r.site_id,
    site_name: r.site_name,
    guide: r.guide,
    starts_ms,
    ends_ms,
    public_ms,
    capacity: r.capacity,
    remaining: Math.max(0, r.remaining),
    price_minor: r.price_minor,
    cancelled,
    priority_only,
    bookable:
      access.enabled &&
      !cancelled &&
      starts_ms > c.now &&
      r.remaining > 0 &&
      (!priority_only || access.guardian || access.keeper_priority) &&
      !!c.user &&
      !c.user.guest &&
      c.user.deletion_ms == null &&
      (!r.price_minor || c.user.adult),
  };
}
// Only the active holder sees the derived credential. Staff look up a ticket
// by the presented code, never by a display name or a roster entry.
function pass(c: Context, r: Row) {
  return sign(
    c.env.secret,
    JSON.stringify(["visit-pass-v1", r.slot, r.booking, r.owner_id]),
  )
    .slice(0, 10)
    .toUpperCase();
}
function ticket(r: Row, c: Context, access: Access) {
  const s = slot(r, c, access),
    state = r.state === "approved" && s.ends_ms <= c.now ? "expired" : r.state;
  const holder =
    !!c.user && c.user.id === r.owner_id && c.user.deletion_ms == null;
  return {
    id: r.booking,
    slot: s,
    state,
    booked_ms: Number(r.ts),
    redeemed_ms: r.redeemed_ms == null ? null : Number(r.redeemed_ms),
    cancelled_ms: r.withdrawn_ms == null ? null : Number(r.withdrawn_ms),
    code:
      holder && access.enabled && state === "approved" && !s.cancelled
        ? pass(c, r)
        : null,
    can_cancel: holder && state === "approved" && c.now < s.starts_ms,
    refunded_minor: r.refunded_minor,
  };
}

type Reason =
  | "account-banned"
  | "account-deletion"
  | "account-erasure"
  | "member-cancelled"
  | "slot-cancelled"
  | "feature-closed";
async function cancel(sql: SQL, id: string, now: number, reason: Reason) {
  const [booking] = await sql(
    "update applications set state='declined' where id=$1 and kind='visits' and state='approved' returning owner_id",
    [id],
  );
  if (!booking) return;
  await sql(
    "update visit_tickets set cancelled_ms=$2,cancelled_reason=$3 where application=$1",
    [id, now, reason],
  );
  await refundVisit(sql, id, now, reason);
  if (!reason.startsWith("account-"))
    await notice(sql, booking.owner_id, "visit.cancelled", id, now);
}

export async function cancelOpenVisits(
  sql: SQL,
  now: number,
  reason: Exclude<Reason, "member-cancelled">,
  owner?: string,
  slotId?: string,
) {
  // Completed admissions and past no-shows are historical. Closing the park
  // also compensates a visitor still waiting at the entrance during a tour.
  const rows = await sql(
    `select a.id from applications a join visit_slots v on v.id=a.slot
 where a.kind='visits' and a.state='approved' and v.starts_ms+v.duration_minutes*60000::bigint>$1
 and ($2::text is null or a.owner_id=$2) and ($3::text is null or a.slot=$3) order by a.id for update of a`,
    [now, owner ?? null, slotId ?? null],
  );
  for (const row of rows) await cancel(sql, row.id, now, reason);
}

async function create(c: Context, access: Access) {
  const { sql, body: b, now } = c;
  const start = Date.parse(b.starts_at),
    open = Date.parse(b.public_at),
    end = start + b.duration_minutes * 60000;
  const [duplicate] = await sql(schedule + " where v.request_id=$1", [
    b.request_id,
  ]);
  if (duplicate) {
    if (
      Number(duplicate.starts_ms) !== start ||
      Number(duplicate.public_ms) !== open ||
      [
        "site_id",
        "site_name",
        "guide",
        "duration_minutes",
        "capacity",
        "price_minor",
      ].some((k) => duplicate[k] !== b[k])
    )
      deny(409, "IDEMPOTENCY_CONFLICT");
    return slot(duplicate, c, access);
  }
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(open) ||
    open < 0 ||
    open > start ||
    start <= now
  )
    deny(422, "INVALID_DATE");
  if (
    (
      await sql(
        "select 1 from visit_slots where site_id=$1 and cancelled_ms is null and starts_ms<$2 and starts_ms+duration_minutes*60000::bigint>$3",
        [b.site_id, end, start],
      )
    ).length
  )
    deny(409, "VISIT_CONFLICT");
  const id = uuid();
  await sql(
    `insert into visit_slots(id,starts_ms,capacity,site_id,site_name,guide,duration_minutes,public_ms,price_minor,request_id)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      id,
      start,
      b.capacity,
      b.site_id,
      b.site_name,
      b.guide,
      b.duration_minutes,
      open,
      b.price_minor,
      b.request_id,
    ],
  );
  return slot(await one(sql, schedule + " where v.id=$1", [id]), c, access);
}

export async function visits(op: Op, c: Context) {
  if (
    ![
      "visitDesk",
      "createVisit",
      "visitSlots",
      "myVisits",
      "bookVisit",
      "cancelVisit",
      "visitRoster",
      "cancelVisitSlot",
      "redeemVisit",
    ].includes(op)
  )
    return;
  const {
    sql,
    now,
    params: { id },
    user,
    body: b,
  } = c;
  const { enabled } = await one(
    sql,
    "select enabled from flags where name='visits'",
  );
  const access = { enabled, ...(await priority(c)) };
  const get = async (key: string) =>
    ticket(
      await one(sql, tickets + " and a.id=$1 and a.owner_id=$2", [
        key,
        user!.id,
      ]),
      c,
      access,
    );
  const readSlot = async (key: string) =>
    one(sql, schedule + " where v.id=$1 for update of v", [key]);
  if (op === "createVisit") return create(c, access);
  if (op === "visitSlots") {
    const all = enabled
      ? await sql(
          schedule +
            " where v.starts_ms>$1 and v.cancelled_ms is null order by v.starts_ms,v.id",
          [now],
        )
      : [];
    const booked = new Set(
      (enabled
        ? await sql(
            "select slot from applications where owner_id=$1 and kind='visits' and state in ('approved','completed')",
            [user!.id],
          )
        : []
      ).map((r) => r.slot),
    );
    return {
      ...access,
      items: all.map((r) => {
        const s = slot(r, c, access);
        return { ...s, bookable: s.bookable && !booked.has(s.id) };
      }),
    };
  }
  if (op === "visitDesk")
    return {
      enabled,
      as_of_ms: now,
      items: (
        await sql(
          schedule +
            " order by (v.starts_ms+v.duration_minutes*60000::bigint<=$1),case when v.starts_ms+v.duration_minutes*60000::bigint>$1 then v.starts_ms else -v.starts_ms end,v.id",
          [now],
        )
      ).map((r) => slot(r, c, access)),
    };
  if (op === "myVisits")
    return {
      enabled,
      items: (
        await sql(
          tickets +
            " and a.owner_id=$1 order by (a.state='approved' and s.ends_ms>$2) desc,case when a.state='approved' and s.ends_ms>$2 then s.starts_ms else -a.ts end,a.id",
          [user!.id, now],
        )
      ).map((r) => ticket(r, c, access)),
    };
  if (op === "bookVisit") {
    const request = sha(JSON.stringify([user!.id, b.request_id]));
    const [prior] = await sql(
      "select application from visit_tickets where request_id=$1",
      [request],
    );
    if (prior) {
      const old = await get(prior.application);
      if (
        old.slot.id !== b.slot_id ||
        old.slot.price_minor !== b.expected_price
      )
        deny(409, "IDEMPOTENCY_CONFLICT");
      return old;
    }
    if (!enabled) deny(409, "FEATURE_CLOSED");
    const s = slot(await readSlot(b.slot_id), c, access);
    if (s.cancelled || s.starts_ms <= now) deny(409, "VISIT_CLOSED");
    if (s.priority_only && !access.guardian && !access.keeper_priority)
      deny(403, "VISIT_PRIORITY");
    if (s.price_minor !== b.expected_price) deny(409, "PRICE_CHANGED");
    if (s.price_minor && !user!.adult) deny(403, "ADULT_REQUIRED");
    if (
      (
        await sql(
          "select 1 from applications where owner_id=$1 and slot=$2 and state<>'declined'",
          [user!.id, s.id],
        )
      ).length
    )
      deny(409, "VISIT_ALREADY_BOOKED");
    if (s.remaining < 1) deny(409, "VISIT_FULL");
    const key = uuid();
    await sql(
      "insert into applications(id,owner_id,kind,state,slot,ts) values($1,$2,'visits','approved',$3,$4)",
      [key, user!.id, s.id, now],
    );
    await sql(
      "insert into visit_tickets(application,request_id,rules_ms) values($1,$2,$3)",
      [key, request, now],
    );
    await chargeVisit(c, key, s.id, s.price_minor, b.confirmation);
    await notice(sql, user!.id, "visit.booked", key, now);
    return get(key);
  }
  if (op === "cancelVisit") {
    const old = await get(id);
    if (old.state === "declined") return old;
    if (!old.can_cancel) deny(409, "VISIT_CLOSED");
    await cancel(sql, id, now, "member-cancelled");
    return get(id);
  }
  const s = slot(await readSlot(id), c, access);
  if (op === "visitRoster")
    return {
      enabled,
      as_of_ms: now,
      slot: s,
      items: (
        await sql(tickets + " and a.slot=$1 order by a.ts desc,a.id", [id])
      ).map((r) => ticket(r, c, access)),
    };
  if (op === "cancelVisitSlot") {
    if (s.cancelled) return s;
    if (s.starts_ms <= now) deny(409, "VISIT_CLOSED");
    if (
      (
        await sql(
          "select 1 from applications where slot=$1 and state='completed'",
          [id],
        )
      ).length
    )
      deny(409, "VISIT_HAS_ADMISSIONS");
    await sql("update visit_slots set cancelled_ms=$2 where id=$1", [id, now]);
    await cancelOpenVisits(sql, now, "slot-cancelled", undefined, id);
    return slot(await readSlot(id), c, access);
  }
  if (!enabled) deny(409, "FEATURE_CLOSED");
  if (s.cancelled || now >= s.ends_ms) deny(409, "VISIT_CLOSED");
  if (now < s.starts_ms - 15 * 60000) deny(409, "VISIT_TOO_EARLY");
  const subject = sha(JSON.stringify([c.staff!.token, id]));
  await sql("delete from attempts where kind='admission' and ts<=$1", [
    now - 60000,
  ]);
  if (
    (
      await one(
        sql,
        "select count(*)::int n from attempts where kind='admission' and subject=$1",
        [subject],
      )
    ).n >= 10
  )
    deny(429, "RATE_LIMITED");
  const roster = await sql(
    tickets +
      ` and a.slot=$1 and a.state in ('approved','completed')
   and exists(select 1 from users u where u.id=a.owner_id and not u.guest and u.deletion_ms is null
   and not exists(select 1 from customer_bans x where x.user_id=u.id))`,
    [id],
  );
  const matches = roster.filter((r) => equal(pass(c, r), b.code));
  if (matches.length !== 1) {
    await sql("insert into attempts values('admission',$1,$2)", [subject, now]);
    throw new Failure(404, "INVALID_VISIT_CODE", {}, true);
  }
  const r = matches[0];
  if (r.state === "completed") deny(409, "VISIT_REDEEMED");
  await sql("update applications set state='completed' where id=$1", [
    r.booking,
  ]);
  await sql("update visit_tickets set redeemed_ms=$2 where application=$1", [
    r.booking,
    now,
  ]);
  await notice(sql, r.owner_id, "visit.redeemed", r.booking, now);
  return ticket({ ...r, state: "completed", redeemed_ms: now }, c, access);
}
