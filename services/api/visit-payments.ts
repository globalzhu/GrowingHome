import { type Context, DAY, day, deny, one, uuid } from "./base";
import type { SQL } from "./db";
import { beforePayment } from "./spending";

// The sandbox captures immediately, in the same transaction as the seat.
// The two records are independent so a provider discrepancy remains visible.
async function post(
  sql: SQL,
  booking: string,
  kind: "payment" | "refund",
  amount: number,
  now: number,
  reason: string,
) {
  const values = ["visit-" + kind + "-" + uuid(), booking, kind, amount, now];
  await sql(
    "insert into visit_sandbox_transactions(id,order_id,kind,amount_minor,ts) values($1,$2,$3,$4,$5)",
    values,
  );
  await sql(
    "insert into visit_finance_entries(id,order_id,kind,amount_minor,ts,reason) values($1,$2,$3,$4,$5,$6)",
    [...values, reason],
  );
  await sql(
    "insert into finance_dirty_days(day) values($1) on conflict do nothing",
    [day(now)],
  );
}

export async function chargeVisit(
  c: Context,
  bookingId: string,
  slotId: string,
  amount: number,
  confirmation?: string,
) {
  const { sql, now } = c;
  const ticket = await one(
    sql,
    `select a.state,s.price_minor,s.starts_ms,s.cancelled_ms
     from applications a join visit_tickets t on t.application=a.id
     join visit_slots s on s.id=a.slot
     where a.id=$1 and a.kind='visits' and a.owner_id=$2 and a.slot=$3
     for update of a,s`,
    [bookingId, c.user!.id, slotId],
  );
  if (
    ticket.price_minor !== amount ||
    !Number.isSafeInteger(amount) ||
    amount < 0
  )
    deny(422, "PAYMENT_MISMATCH");
  if (!amount) return;
  if (!c.env.local) deny(404, "NOT_FOUND");
  const [prior] = await sql(
    "select amount_minor from visit_finance_entries where order_id=$1 and kind='payment'",
    [bookingId],
  );
  if (prior) {
    if (prior.amount_minor !== amount) deny(409, "IDEMPOTENCY_CONFLICT");
    return;
  }
  if (
    ticket.state !== "approved" ||
    ticket.cancelled_ms != null ||
    Number(ticket.starts_ms) <= now
  )
    deny(409, "ORDER_NOT_PENDING");
  await beforePayment(c, "visit", slotId, confirmation, bookingId);
  await post(sql, bookingId, "payment", amount, now, "sandbox");
  await sql(
    `insert into spending_days(user_id,start_ms) values($1,$2)
   on conflict do nothing`,
    [c.user!.id, Math.floor(now / DAY) * DAY],
  );
}

export async function refundVisit(
  sql: SQL,
  bookingId: string,
  now: number,
  reason: string,
) {
  const [payment] = await sql(
    "select amount_minor from visit_finance_entries where order_id=$1 and kind='payment' for update",
    [bookingId],
  );
  // Free and legacy admissions have no charge. A cancelled and rebooked
  // seat has a different booking ID, so a retry cannot touch the new ticket.
  if (
    !payment ||
    (
      await sql(
        "select 1 from visit_finance_entries where order_id=$1 and kind='refund'",
        [bookingId],
      )
    ).length
  )
    return;
  await post(sql, bookingId, "refund", payment.amount_minor, now, reason);
}
