import { postRefund, recordPayment, refundState } from "./payment-ledger";
import { type Context, deny, one, uuid } from "./base";
import type { SQL, Row } from "./db";
import type { Op } from "../../packages/contracts/registry";
import { retiredCommerce } from "../../packages/contracts/companion";
export const summary = (o: Row) => ({
  id: o.id,
  slot: o.slot,
  anonymous: !!o.anonymous,
  message_state: o.message_state ?? null,
  timeout_action: o.timeout_action,
  waiting_since_ms:
    o.state === "paid" && o.waiting_since_ms != null
      ? Number(o.waiting_since_ms)
      : null,
  deferred_until_ms:
    o.state === "paid" && o.deferred_until_ms != null
      ? Number(o.deferred_until_ms)
      : null,
  state: o.state,
  amount_minor: o.amount_minor,
  currency: "USD",
  refunded_minor: o.refunded_minor ?? 0,
  refund_state: refundState(o),
  hold_until: o.state === "pending" ? Number(o.hold_until) : null,
  kind: o.feed_kind ?? undefined,
  product_id: o.feed_product_id ?? null,
  product_name: o.feed_name ?? null,
  grams: o.feed_grams ?? undefined,
  quoted_minor: o.quoted_minor ?? undefined,
  ...(o.service_day
    ? {
        service_day: o.service_day,
        pet: o.pet,
        due_ms: Number(o.due_ms),
        receipt_id: o.receipt_id,
        execution: o.execution,
        queue_position: o.queue_position,
      }
    : {}),
});
// Keep pending holds discoverable after a restart, even on large accounts.
// Queue ranks describe the live execution queue, never the number of sponsors.
const readOrders = `select o.*,s.day service_day,s.pet,s.due_ms,ms.message_state,j.waiting_since_ms,j.deferred_until_ms,
    case when o.state='served' then r.id end receipt_id,
    case when o.state='paid' and j.state='scheduled' and j.deferred_until_ms>$2 then 'deferred'
      when o.state in ('paid','served') then j.state end execution,
    case when o.state='paid' and (j.state in ('retrying','waiting_pet','queued') or (j.state='scheduled' and j.due_ms<=$2)) then
      (select 1+count(*)::int from jobs ahead where ahead.pet=s.pet and (ahead.state in ('retrying','waiting_pet','queued') or (ahead.state='scheduled' and ahead.due_ms<=$2))
       and (ahead.due_ms,ahead.id)<(j.due_ms,j.id)) end queue_position
  from orders o join slots s on s.id=o.slot
  left join meal_message_status ms on ms.order_id=o.id
  left join job_orders jo on jo.order_id=o.id
  left join jobs j on j.id=jo.job and j.slot=s.id
  left join receipts r on r.job=j.id
  where o.user_id=$1`;
export async function refund(sql: SQL, o: Row, now: number, reason: string) {
  if (o.state === "paid") await postRefund(sql, o.id, now, reason);
}
export async function createJob(
  sql: SQL,
  s: Row,
  due: number,
  now: number,
  orders: Row[],
) {
  const jid = s.kind === "meal" ? s.id : uuid();
  await sql(
    "insert into jobs(id,pet,slot,state,due_ms,created_ms) values($1,$2,$3,'scheduled',$4,$5) on conflict(id) do nothing",
    [jid, s.pet, s.id, due, now],
  );
  for (const o of orders)
    await sql("insert into job_orders values($1,$2) on conflict do nothing", [
      jid,
      o.id,
    ]);
  await sql(
    "insert into ledger values($1,$2,'allocated',1,$3) on conflict(job,kind) do nothing",
    [uuid(), jid, now],
  );
  return jid;
}
export async function payEvent(
  c: Context,
  e: {
    event_id: string;
    order_id: string;
    result: string;
    amount_minor: number;
    currency: string;
  },
) {
  const { sql, now } = c;
  const o = await one(
    sql,
    `select o.*,ms.message_state,not u.guest and u.adult and u.deletion_ms is null
      and not exists(select 1 from customer_bans b where b.user_id=u.id) as payer_active
      from orders o join users u on u.id=o.user_id
      left join meal_message_status ms on ms.order_id=o.id where o.id=$1 for update of o`,
    [e.order_id],
  );
  if (o.amount_minor !== e.amount_minor || e.currency !== "USD")
    deny(422, "PAYMENT_MISMATCH");
  const seen = (
    await sql("select * from payment_events where id=$1", [e.event_id])
  )[0];
  if (seen && (seen.order_id !== o.id || seen.result !== e.result))
    deny(409, "EVENT_CONFLICT");
  // Reconciliation may only reverse money that was demonstrably captured
  // before retirement. Never create a payment, move a hold or enqueue a meal.
  if (seen || ["paid", "served", "refunded"].includes(o.state))
    return summary(o);
  if (
    e.result !== "succeeded" ||
    o.amount_minor <= 0 ||
    !(
      await sql(
        "select 1 from sandbox_transactions where order_id=$1 and event_id=$2 and amount_minor=$3 and kind='payment'",
        [o.id, e.event_id, o.amount_minor],
      )
    ).length
  )
    deny(409, "HISTORICAL_CAPTURE_REQUIRED");
  await sql(
    "insert into payment_events(id,order_id,result,ts) values($1,$2,$3,$4)",
    [e.event_id, o.id, e.result, now],
  );
  await recordPayment(sql, o, e.event_id, now);
  await sql("update orders set state='paid' where id=$1", [o.id]);
  await postRefund(sql, o.id, now, "commerce-retired");
  return summary({ ...o, state: "refunded", refunded_minor: o.amount_minor });
}
export async function commerce(op: Op, c: Context) {
  const {
    sql,
    params: { id },
    user: u,
    now,
  } = c;
  if (retiredCommerce.has(op)) deny(410, "COMPANION_COMMERCE_RETIRED");
  if (op === "orders")
    return {
      items: (
        await sql(
          readOrders +
            " order by (o.state='pending' and o.hold_until>$2) desc, o.created_ms desc,o.id limit 100",
          [u!.id, now],
        )
      ).map(summary),
    };
  if (op === "order" || op === "cancel") {
    const o = await one(
      sql,
      "select * from orders where id=$1 and user_id=$2",
      [id, u!.id],
    );
    if (op === "cancel") {
      if (o.state === "pending")
        await sql("update orders set state='cancelled' where id=$1", [id]);
      else if (o.state === "paid") await refund(sql, o, now, "user-request");
      else if (o.state === "served") deny(409, "ALREADY_SERVED");
      return summary(await one(sql, "select * from orders where id=$1", [id]));
    }
    return summary(
      await one(sql, readOrders + " and o.id=$3", [u!.id, now, o.id]),
    );
  }
}
