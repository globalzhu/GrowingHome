import { day, deny, log, notice, one, uuid } from "./base";
import type { Row, SQL } from "./db";

export const pollInterval = 300000;
export const refundState = (o: Row) =>
  !o.refunded_minor
    ? "none"
    : o.refunded_minor === o.amount_minor
      ? "full"
      : "partial";

const dirty = (sql: SQL, ts: number) =>
  sql("insert into finance_dirty_days(day) values($1) on conflict do nothing", [
    day(ts),
  ]);

export async function schedulePaymentCheck(sql: SQL, id: string, now: number) {
  await sql(
    `insert into payment_checks(order_id,next_ms) values($1,$2)
    on conflict(order_id) do update set next_ms=least(payment_checks.next_ms,excluded.next_ms)`,
    [id, now + pollInterval],
  );
}

// Charging and accepting a callback are deliberately separate: a captured
// order is not eligible for service until its payment has been verified.
export async function sandboxCapture(
  sql: SQL,
  o: Row,
  event: string,
  now: number,
) {
  const id = "charge-" + o.id;
  const [old] = await sql(
    "select * from sandbox_transactions where id=$1 or event_id=$2 order by id<>$1 desc limit 1",
    [id, event],
  );
  if (old) {
    if (old.order_id !== o.id || old.kind !== "payment")
      deny(409, "EVENT_CONFLICT");
    if (old.amount_minor !== o.amount_minor) deny(422, "PAYMENT_MISMATCH");
    return old;
  }
  const charge = await one(
    sql,
    `insert into sandbox_transactions(id,order_id,kind,amount_minor,ts,event_id)
    values($1,$2,'payment',$3,$4,$5) returning *`,
    [id, o.id, o.amount_minor, now, event],
  );
  await dirty(sql, now);
  return charge;
}

export async function recordPayment(
  sql: SQL,
  o: Row,
  event: string,
  now: number,
) {
  if (o.amount_minor > 0) {
    const charge = await sandboxCapture(sql, o, event, now);
    await sql(
      `insert into finance_entries(id,order_id,kind,amount_minor,ts,reason)
      values($1,$2,'payment',$3,$4,'sandbox') on conflict(id) do nothing`,
      [charge.id, o.id, o.amount_minor, charge.ts],
    );
    await dirty(sql, Number(charge.ts));
  }
  await sql("delete from payment_checks where order_id=$1", [o.id]);
}

// Re-read the balance under the transaction lock. A stale job, cancellation
// or account closure can only refund the remainder after a partial approval.
export async function postRefund(
  sql: SQL,
  id: string,
  now: number,
  reason: string,
  approval?: Row,
) {
  const order = await one(
    sql,
    `select o.*,u.deletion_ms is null and (not u.guest or o.amount_minor=0)
    and not exists(select 1 from customer_bans b where b.user_id=u.id) as can_notify
    from orders o join users u on u.id=o.user_id where o.id=$1 for update of o`,
    [id],
  );
  if (order.state !== "paid" && !(approval && order.state === "served")) {
    if (approval) deny(409, "ORDER_NOT_REFUNDABLE");
    return;
  }
  const remaining = order.amount_minor - order.refunded_minor;
  const amount = approval?.amount_minor ?? remaining;
  if (amount > remaining || (approval && amount <= 0))
    deny(409, "REFUND_EXCEEDS_REMAINING");
  const full = amount === remaining,
    transaction = approval ? "refund-" + approval.id : "refund-" + uuid();
  if (amount > 0) {
    await sql(
      `insert into sandbox_transactions(id,order_id,kind,amount_minor,ts)
      values($1,$2,'refund',$3,$4)`,
      [transaction, id, amount, now],
    );
    await sql(
      `insert into finance_entries(id,order_id,kind,amount_minor,ts,reason,refund_id)
      values($1,$2,'refund',$3,$4,$5,$6)`,
      [transaction, id, amount, now, reason, approval?.id ?? null],
    );
    await dirty(sql, now);
  }
  await sql(
    `update orders set refunded_minor=refunded_minor+$2,
    state=case when $3 and state='paid' then 'refunded' else state end where id=$1`,
    [id, amount, full],
  );
  if (full)
    await sql(
      `update refund_requests set state='superseded',reviewed_ms=$2
    where order_id=$1 and state='pending'`,
      [id, now],
    );
  if (order.can_notify)
    await notice(sql, order.user_id, "refund", id, now, undefined, transaction);
  await log(
    sql,
    "sandbox",
    "payment.refund",
    id,
    { amount_minor: amount, reason, refund_id: approval?.id ?? null },
    now,
  );
  if (!full || order.state === "served") return;
  const sponsorLeft = [
    "user-request",
    "account-deletion",
    "support-refund",
    "welfare-adjustment",
  ].includes(reason);
  // Platform meals continue even when the last sponsor withdraws. A welfare
  // veto or a failed service still closes the actual job.
  await sql(
    `update jobs j set state='refunded' from slots s
      where j.slot=s.id and j.id in(select job from job_orders where order_id=$1)
      and not ($2::boolean and s.kind='meal') and j.state not in ('served','dispatching')
      and not exists(select 1 from job_orders jo join orders o on o.id=jo.order_id
        where jo.job=j.id and o.state='paid')`,
    [id, sponsorLeft],
  );
}
