import { type Context, DAY, day, deny, one, uuid } from "./base";
import type { Row, SQL } from "./db";
import { beforePayment } from "./spending";

type Reversal = "return" | "cancelled";

async function post(
  sql: SQL,
  id: string,
  fees: Row,
  now: number,
  reason: Reversal | "sandbox",
) {
  const kind = reason === "sandbox" ? "payment" : "refund";
  const transport = reason === "return" ? 0 : fees.transport_minor,
    insurance = reason === "return" ? 0 : fees.insurance_minor,
    food = reason === "return" ? 0 : fees.food_minor,
    service = transport + insurance + food,
    amount = service + fees.deposit_minor;
  const values = ["stay-" + kind + "-" + uuid(), id, kind, amount, now];
  await sql(
    `insert into stay_sandbox_transactions(id,order_id,kind,amount_minor,ts)
    values($1,$2,$3,$4,$5)`,
    values,
  );
  await sql(
    `insert into stay_finance_entries(id,order_id,kind,amount_minor,ts,
    transport_minor,insurance_minor,food_minor,service_minor,deposit_minor,reason)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      ...values,
      transport,
      insurance,
      food,
      service,
      fees.deposit_minor,
      reason,
    ],
  );
  await sql(
    "insert into finance_dirty_days(day) values($1) on conflict do nothing",
    [day(now)],
  );
}

export async function chargeStay(
  c: Context,
  applicationId: string,
  expectedTotal: number,
  confirmation?: string,
) {
  if (!c.env.local) deny(404, "NOT_FOUND");
  const { sql, now } = c;
  const plan = await one(
    sql,
    `select a.state,a.departure_ms,p.starts_ms,p.transport_minor,p.insurance_minor,p.food_minor,p.deposit_minor
     from applications a join stay_plans p on p.application=a.id
     where a.id=$1 and a.kind='sleepovers' and a.owner_id=$2 for update of a,p`,
    [applicationId, c.user!.id],
  );
  const [prior] = await sql(
    "select amount_minor from stay_finance_entries where order_id=$1 and kind='payment'",
    [applicationId],
  );
  if (prior) {
    if (prior.amount_minor !== expectedTotal) deny(409, "IDEMPOTENCY_CONFLICT");
    return;
  }
  const amount =
    plan.transport_minor +
    plan.insurance_minor +
    plan.food_minor +
    plan.deposit_minor;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount !== expectedTotal)
    deny(422, "PAYMENT_MISMATCH");
  if (
    plan.state !== "approved" ||
    plan.departure_ms != null ||
    Number(plan.starts_ms) <= now
  )
    deny(409, "ORDER_NOT_PENDING");
  await beforePayment(c, "stay", applicationId, confirmation);
  await post(sql, applicationId, plan, now, "sandbox");
  await sql(
    `insert into spending_days(user_id,start_ms) values($1,$2) on conflict do nothing`,
    [c.user!.id, Math.floor(now / DAY) * DAY],
  );
}

export async function refundStay(
  sql: SQL,
  applicationId: string,
  now: number,
  reason: Reversal,
) {
  // A return must still work for a former member. Use the capture snapshot,
  // never a mutable plan, active session or person-specific payment token.
  const [payment] = await sql(
    "select * from stay_finance_entries where order_id=$1 and kind='payment' for update",
    [applicationId],
  );
  if (!payment) return;
  if (
    (
      await sql(
        "select 1 from stay_finance_entries where order_id=$1 and kind='refund'",
        [applicationId],
      )
    ).length
  )
    return;
  const a = await one(
    sql,
    "select state,departure_ms from applications where id=$1 and kind='sleepovers' for update",
    [applicationId],
  );
  if (
    reason === "return"
      ? !["returned", "completed"].includes(a.state)
      : a.state !== "declined" || a.departure_ms != null
  )
    deny(409, "ORDER_NOT_REFUNDABLE");
  await post(sql, applicationId, payment, now, reason);
}
