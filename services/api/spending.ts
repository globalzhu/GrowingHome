import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, deny, equal, notice, one, sign } from "./base";
import type { SQL } from "./db";

type Kind = "feeding" | "retail" | "cart" | "visit" | "stay";
const rolling = 30 * 60_000,
  lifetime = 5 * 60_000;
const midnight = (ts: number) => Math.floor(ts / DAY) * DAY;

// Unexpired holds follow the order across UTC midnight. Once captured a
// charge belongs only to its actual payment day, even before reconciliation.
async function totals(sql: SQL, owner: string, now: number) {
  const r = await one(
    sql,
    `
    with charges as (select * from spending_activity where user_id=$1 and ts<=$2),
    holds as (
      select o.amount_minor as cost from orders o
        where o.user_id=$1 and o.state='pending' and o.hold_until>$2
         and not exists (select 1 from charges where kind='feeding' and line_id=o.id)
      union all
      select r.amount from retail r
        where r.owner_id=$1 and r.state='pending' and r.ts+900000>$2
         and not exists (select 1 from charges where kind<>'feeding' and line_id=r.id)
    )
    select coalesce((select sum(greatest(amount_minor-refunded_minor,0)) from charges where ts>=$3),0) spent,
      coalesce((select sum(cost) from holds),0) reserved`,
    [owner, now, midnight(now)],
  );
  return { spent_minor: Number(r.spent), reserved_minor: Number(r.reserved) };
}

export async function reserveAllowed(
  sql: SQL,
  owner: string,
  now: number,
  cost: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(cost) || cost < 0) return false;
  const { settings } = await one(
    sql,
    "select settings from users where id=$1 for update",
    [owner],
  );
  if (settings.daily_cap_minor == null) return true;
  const { spent_minor, reserved_minor } = await totals(sql, owner, now);
  return spent_minor + reserved_minor + cost <= settings.daily_cap_minor;
}

async function atNight(sql: SQL, owner: string, now: number) {
  const [pref] = await sql(
    "select prefs->>'time_zone' zone from notification_preferences where user_id=$1",
    [owner],
  );
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: pref?.zone ?? "UTC",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );
  if (hour >= 6 && hour < 23) return false;
  // A failed checkout (including a committed expiry cleanup) cannot open
  // the cooldown. Look for an actual charge on the confirmed subject.
  const r = await one(
    sql,
    `
    with recent as (
      select kind,subject_id,max(ts) ts from spending_activity
      where user_id=$1 and ts>$2 and ts<=$3 group by kind,subject_id
    ) select (select count(*) from recent)>=2 and not exists(
      select 1 from spending_confirmations n join recent r using(kind,subject_id)
      where n.user_id=$1 and n.confirmed_ms>$2 and r.ts>=n.confirmed_ms
    ) as required`,
    [owner, now - rolling, now],
  );
  return !!r.required;
}

async function target(c: Context, input: Kind | "retailCapture", id: string) {
  const { sql, now } = c,
    owner = c.user!.id;
  const kind: Kind =
    input === "retailCapture"
      ? (
          await sql("select 1 from cart_orders where id=$1 and owner_id=$2", [
            id,
            owner,
          ])
        ).length
        ? "cart"
        : "retail"
      : input;
  let amount: number,
    expiry: number,
    pending: boolean,
    cancelled = false;
  if (kind === "visit") {
    // The offer exists before the booking. A second reservation of a
    // previously cancelled seat is a new purchase, never a payment retry.
    const slot = await one(
      sql,
      `select price_minor,starts_ms from visit_slots where id=$1 and cancelled_ms is null
       and exists(select 1 from flags where name='visits' and enabled)`,
      [id],
    );
    return {
      owner,
      kind,
      id,
      amount: slot.price_minor,
      pending: true,
      charged: false,
      expired: Number(slot.starts_ms) <= now,
    };
  }
  if (kind === "stay") {
    const stay = await one(
      sql,
      `select a.state,a.departure_ms,p.starts_ms,
         p.transport_minor+p.insurance_minor+p.food_minor+p.deposit_minor amount
       from applications a join stay_plans p on p.application=a.id
       where a.kind='sleepovers' and a.id=$1 and a.owner_id=$2
         and exists(select 1 from flags where name='sleepovers' and enabled)`,
      [id, owner],
    );
    amount = stay.amount;
    expiry = Number(stay.starts_ms);
    pending = stay.state === "approved" && stay.departure_ms == null;
  } else if (kind === "feeding") {
    const o = await one(
      sql,
      "select state,amount_minor,hold_until from orders where id=$1 and user_id=$2",
      [id, owner],
    );
    amount = o.amount_minor;
    expiry = Number(o.hold_until);
    // The sandbox models a late charge on a cancelled meal too. Only an
    // expired hold can be rescheduled. Other cancellations refund immediately
    // in payEvent, but this initial charge still requires the same safeguards.
    cancelled = o.state === "cancelled";
    pending = o.state === "pending" || cancelled;
  } else if (kind === "retail") {
    const r = await one(
      sql,
      `select r.state,r.amount,r.ts,l.cart_id from retail r left join cart_lines l on l.retail_id=r.id where r.id=$1 and r.owner_id=$2`,
      [id, owner],
    );
    if (r.cart_id) deny(409, "CART_ORDER_REQUIRED");
    amount = r.amount;
    expiry = Number(r.ts) + 900_000;
    pending = r.state === "pending";
  } else {
    const order = await one(
      sql,
      `select c.amount,c.expires_ms,
     bool_and(r.state='pending' and r.owner_id=c.owner_id) and sum(r.amount)=c.amount as pending
     from cart_orders c join cart_lines l on l.cart_id=c.id join retail r on r.id=l.retail_id
     where c.id=$1 and c.owner_id=$2 group by c.id`,
      [id, owner],
    );
    amount = order.amount;
    expiry = Number(order.expires_ms);
    pending = order.pending;
  }
  const charged = !!(
    await sql(
      `select 1 from spending_activity where user_id=$1 and kind=$2 and subject_id=$3 limit 1`,
      [owner, kind, id],
    )
  ).length;
  return {
    owner,
    kind,
    id,
    amount,
    pending,
    charged,
    expired: cancelled || expiry <= now,
  };
}
type Target = Awaited<ReturnType<typeof target>>;

function proof(c: Context, p: Target, issued: number) {
  const timestamp = issued.toString(16).padStart(12, "0");
  const mac = sign(
    c.env.secret,
    JSON.stringify([
      "night-payment-v1",
      p.owner,
      p.kind,
      p.id,
      p.amount,
      timestamp,
    ]),
  );
  return timestamp + mac.slice(0, 52);
}

async function checkBudget(c: Context, p: Target) {
  // Existing holds are already counted. An expired feeding reservation may
  // still be paid and moved to a later slot, so it needs fresh headroom.
  if (
    !(await reserveAllowed(
      c.sql,
      p.owner,
      c.now,
      p.expired || p.kind === "visit" || p.kind === "stay" ? p.amount : 0,
    ))
  )
    deny(409, "SPENDING_LIMIT");
}

// Run inside the checkout transaction before the first member-initiated
// capture. Signed provider callbacks and automatic billing do not call this.
export async function beforePayment(
  c: Context,
  kind: Kind | "retailCapture",
  id: string,
  confirmation?: string,
  bookingId?: string,
) {
  const p = await target(c, kind, id);
  if (!p.amount || p.charged) return;
  if (!c.user!.adult) deny(403, "ADULT_REQUIRED");
  if (!p.pending || (p.expired && p.kind !== "feeding")) {
    // Leave the original retail expiry/release and idempotency paths intact.
    if (p.kind === "feeding" || p.kind === "visit" || p.kind === "stay")
      deny(409, "ORDER_NOT_PENDING");
    return;
  }
  await checkBudget(c, p);
  if (!(await atNight(c.sql, p.owner, c.now))) return;
  const issued = Number.parseInt(confirmation?.slice(0, 12) ?? "", 16);
  if (
    !confirmation ||
    !/^[a-f0-9]{64}$/.test(confirmation) ||
    issued > c.now ||
    issued <= c.now - lifetime ||
    !equal(proof(c, p, issued), confirmation)
  )
    deny(409, "NIGHT_CONFIRMATION_REQUIRED");
  await c.sql(
    `insert into spending_confirmations(user_id,kind,subject_id,confirmed_ms) values($1,$2,$3,$4)
 on conflict(user_id) do update set kind=excluded.kind,subject_id=excluded.subject_id,confirmed_ms=excluded.confirmed_ms`,
    [p.owner, p.kind, bookingId ?? p.id, c.now],
  );
}

export async function spending(op: Op, c: Context) {
  if (op === "spendingStatus") {
    const u = c.user!;
    return {
      day: day(c.now),
      ...(await totals(c.sql, u.id, c.now)),
      daily_cap_minor: u.settings.daily_cap_minor ?? null,
      daily_reminder_minor: u.settings.daily_reminder_minor ?? 2000,
      night_confirmation: await atNight(c.sql, u.id, c.now),
      currency: "USD",
    };
  }
  if (op === "confirmNightPayment") {
    if (!c.user!.adult) deny(403, "ADULT_REQUIRED");
    const p = await target(c, c.body.kind, c.body.id);
    if (!p.pending || !p.amount || p.charged) deny(409, "ORDER_NOT_PENDING");
    if (p.amount !== c.body.amount_minor) deny(422, "PAYMENT_MISMATCH");
    if (p.expired && p.kind !== "feeding") deny(409, "ORDER_EXPIRED");
    await checkBudget(c, p);
    return { confirmation: proof(c, p, c.now) };
  }
}

export async function spendingTick(sql: SQL, now: number) {
  await sql("delete from spending_confirmations where confirmed_ms<=$1", [
    now - rolling,
  ]);
  const pending = await sql(
    `delete from spending_days where (user_id,start_ms) in (
   select user_id,start_ms from spending_days where start_ms<=$1 order by start_ms,user_id limit 100
 ) returning user_id,start_ms`,
    [now],
  );
  for (const r of pending) {
    const start = Number(r.start_ms);
    // Alerts use gross successful charges. A later refund changes available
    // headroom, never the fact that the day's reminder threshold was crossed.
    const [due] = await sql(
      `select 1 from users u where u.id=$1 and not u.guest and u.deletion_ms is null
     and not exists(select 1 from notices n where n.user_id=u.id and n.kind='spending.reminder' and n.event_key=$4)
     and (select sum(amount_minor) from spending_activity where user_id=u.id and ts>=$2 and ts<$3)
       > coalesce((u.settings->>'daily_reminder_minor')::integer,2000)`,
      [r.user_id, start, start + DAY, day(start)],
    );
    if (due) await notice(sql, r.user_id, "spending.reminder", day(start), now);
  }
}
