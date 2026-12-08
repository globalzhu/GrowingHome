import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  type Runtime,
  Failure,
  day,
  deny,
  equal,
  log,
  notice,
  ok,
  one,
  sha,
  sign,
  uuid,
} from "./base";
import type { SQL, Row } from "./db";
import { pollInterval } from "./payment-ledger";
import { movement, releaseRetail } from "./retail";

const dirty = (sql: SQL, ts: number) =>
  sql("insert into finance_dirty_days(day) values($1) on conflict do nothing", [
    day(ts),
  ]);

// One authorization covers the entire cart. An individual cart line can only
// be used as a refund/fulfilment reference, never as a second charge target.
async function subject(sql: SQL, id: string, owner?: string) {
  const [cart] = await sql(
    "select id,owner_id,amount,expires_ms from cart_orders where id=$1 for update",
    [id],
  );
  if (cart && owner !== undefined && cart.owner_id !== owner)
    deny(404, "NOT_FOUND");
  const lines = await sql(
    `select r.id,r.owner_id,r.good,r.qty,r.state,r.amount,r.address,r.ts,r.refunded_minor,
   s.kind,s.unit_price,l.cart_id,not u.guest and u.adult and u.deletion_ms is null
     and not exists(select 1 from customer_bans b where b.user_id=u.id) as active,
   exists(select 1 from addresses a where a.id=r.address and a.owner_id=r.owner_id) as has_address
   from retail r join retail_snapshots s on s.retail_id=r.id join users u on u.id=r.owner_id
   left join cart_lines l on l.retail_id=r.id
   where ${cart ? "l.cart_id=$1" : "r.id=$1"} order by r.id for update of r`,
    [id],
  );
  if (
    !lines.length ||
    (owner !== undefined && lines.some((l) => l.owner_id !== owner))
  )
    deny(404, "NOT_FOUND");
  if (!cart && lines[0].cart_id) deny(409, "CART_ORDER_REQUIRED");
  if (lines.some((l) => l.kind !== "physical")) deny(409, "PHYSICAL_ONLY");
  const total = lines.reduce((v, l) => v + l.amount, 0),
    account = cart?.owner_id ?? lines[0].owner_id;
  if (
    (cart && total !== cart.amount) ||
    lines.some(
      (l) => l.owner_id !== account || l.amount !== l.qty * l.unit_price,
    )
  )
    deny(409, "PAYMENT_MISMATCH");
  return {
    id,
    cart: !!cart,
    lines,
    account,
    total,
    expires: Number(cart?.expires_ms ?? Number(lines[0].ts) + 900000),
  };
}
type Subject = Awaited<ReturnType<typeof subject>>;

async function intent(sql: SQL, s: Subject, now: number) {
  const [created] = await sql(
    `insert into retail_intents(subject_id,amount_minor,next_ms) values($1,$2,$3)
 on conflict(subject_id) do nothing returning subject_id`,
    [s.id, s.total, now + pollInterval],
  );
  if (created) {
    for (const r of s.lines)
      await sql(
        "insert into retail_allocations(order_id,subject_id,amount_minor) values($1,$2,$3)",
        [r.id, s.id, r.amount],
      );
  } else {
    const saved = await sql(
      `select a.order_id,a.amount_minor,i.amount_minor total from retail_intents i join retail_allocations a on a.subject_id=i.subject_id where i.subject_id=$1 order by a.order_id for update of i,a`,
      [s.id],
    );
    if (
      saved.length !== s.lines.length ||
      saved.some(
        (a, i) =>
          a.total !== s.total ||
          a.order_id !== s.lines[i].id ||
          a.amount_minor !== s.lines[i].amount,
      )
    )
      deny(409, "PAYMENT_MISMATCH");
  }
}
export async function scheduleRetailPayment(sql: SQL, id: string, now: number) {
  const s = await subject(sql, id);
  await intent(sql, s, now);
}
async function boundKey(c: Context, s: Subject, operation: string) {
  const key = c.headers["idempotency-key"]?.trim();
  if (!key || key.length > 200) deny(400, "IDEMPOTENCY_KEY_REQUIRED");
  const digest = sha(JSON.stringify([s.account, key]));
  const [prior] = await c.sql(
    "select subject_id from retail_pay_requests where operation=$1 and key_hash=$2",
    [operation, digest],
  );
  if (prior && prior.subject_id !== s.id) deny(409, "IDEMPOTENCY_CONFLICT");
  if (!prior)
    await c.sql("insert into retail_pay_requests values($1,$2,$3)", [
      operation,
      digest,
      s.id,
    ]);
  return !!prior;
}
async function capture(sql: SQL, s: Subject, event: string, now: number) {
  const [already] = await sql(
    "select * from retail_captures where subject_id=$1",
    [s.id],
  );
  if (already) {
    if (already.amount_minor !== s.total) deny(422, "PAYMENT_MISMATCH");
    return already;
  }
  const row = await one(
    sql,
    "insert into retail_captures(id,subject_id,amount_minor,ts,event_id) values($1,$2,$3,$4,$5) returning *",
    [uuid(), s.id, s.total, now, event],
  );
  await sql(
    "update retail_intents set next_ms=least(coalesce(next_ms,$2),$2) where subject_id=$1",
    [s.id, now + pollInterval],
  );
  await dirty(sql, now);
  return row;
}

export async function postRetailRefund(
  sql: SQL,
  id: string,
  now: number,
  reason: string,
  review?: Row,
) {
  const r = await one(
    sql,
    `select r.*,u.guest,u.deletion_ms from retail r join retail_snapshots s on s.retail_id=r.id and s.kind='physical'
 join users u on u.id=r.owner_id where r.id=$1 for update of r`,
    [id],
  );
  if (review) {
    const [previous] = await sql(
      "select order_id,amount_minor from retail_postings where refund_id=$1",
      [review.id],
    );
    if (previous) {
      if (
        previous.order_id !== id ||
        previous.amount_minor !== review.amount_minor
      )
        deny(409, "IDEMPOTENCY_CONFLICT");
      return;
    }
  }
  const remaining = r.amount - r.refunded_minor;
  if (!remaining && !review) return;
  const amount = review ? review.amount_minor : remaining;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > remaining)
    deny(409, "REFUND_EXCEEDS_REMAINING");
  const late = !review && reason === "late-payment" && r.state === "cancelled";
  if (!late && !["paid", "shipped", "delivered"].includes(r.state))
    deny(409, "ORDER_NOT_REFUNDABLE");
  const [payment] = await sql(
    "select amount_minor from retail_postings where order_id=$1 and kind='payment'",
    [id],
  );
  if (!payment || payment.amount_minor !== r.amount)
    deny(409, "ORDER_NOT_REFUNDABLE");
  const full = amount === remaining,
    tx = "shop-refund-" + uuid();
  await sql(
    "insert into retail_provider_refunds(id,order_id,amount_minor,ts) values($1,$2,$3,$4)",
    [tx, id, amount, now],
  );
  await sql(
    `insert into retail_postings(id,order_id,kind,amount_minor,ts,reason,refund_id)
  values($1,$2,'refund',$3,$4,$5,$6)`,
    [tx, id, amount, now, reason, review?.id ?? null],
  );
  await dirty(sql, now);
  await sql(
    `update retail set refunded_minor=refunded_minor+$2,
   state=case when $3 and state in ('paid','cancelled') then 'refunded' else state end where id=$1`,
    [id, amount, full],
  );
  // A cancelled reservation was already released. A parcel that has left
  // the warehouse is never counted as returned stock just because of a refund.
  if (full && r.state === "paid")
    await movement(sql, r, now, "release", "refund");
  if (!r.guest && r.deletion_ms == null)
    await notice(sql, r.owner_id, "shop.refund", id, now, undefined, tx);
  await log(
    sql,
    "sandbox",
    "shop.refund",
    id,
    { amount_minor: amount, reason, refund_id: review?.id ?? null },
    now,
  );
}
type Result = "succeeded" | "failed";
async function processEvent(
  sql: SQL,
  s: Subject,
  event: string,
  result: Result,
  now: number,
) {
  const [seen] = await sql(
    "select subject_id,result from retail_callbacks where id=$1",
    [event],
  );
  if (seen) {
    if (seen.subject_id !== s.id || seen.result !== result)
      deny(409, "EVENT_CONFLICT");
    return;
  }
  const [claimed] = await sql(
    "select subject_id from retail_captures where event_id=$1",
    [event],
  );
  if (claimed && (claimed.subject_id !== s.id || result !== "succeeded"))
    deny(409, "EVENT_CONFLICT");
  const [posted] = await sql(
    `select p.id from retail_postings p join retail_allocations a on a.order_id=p.order_id
 where a.subject_id=$1 and p.kind='payment' limit 1`,
    [s.id],
  );
  if (
    result === "failed" &&
    (posted ||
      (await sql("select 1 from retail_captures where subject_id=$1", [s.id]))
        .length)
  )
    deny(409, "EVENT_CONFLICT");
  await sql("insert into retail_callbacks values($1,$2,$3,$4)", [
    event,
    s.id,
    result,
    now,
  ]);
  // A repeated success may arrive under a fresh provider event ID. Bind
  // that ID too, without repeating any monetary or inventory effects.
  if (posted) return;
  if (result === "failed") {
    for (const r of s.lines)
      await releaseRetail(sql, r.id, now, "payment-failed");
  } else {
    const charge = await capture(sql, s, event, now);
    const late =
      now >= s.expires ||
      s.lines.some(
        (r) =>
          r.state !== "pending" ||
          Number(r.ts) + 900000 <= now ||
          !r.active ||
          !r.has_address,
      );
    for (const r of s.lines) {
      await sql(
        `insert into retail_postings(id,order_id,kind,amount_minor,ts,reason)
    values($1,$2,'payment',$3,$4,'sandbox')`,
        ["shop-charge-" + r.id, r.id, r.amount, charge.ts],
      );
      if (late) {
        await releaseRetail(sql, r.id, now, "expired");
        await postRetailRefund(sql, r.id, now, "late-payment");
      } else {
        await sql("update retail set state='paid' where id=$1", [r.id]);
        await movement(sql, r, now, "sale");
      }
    }
    await dirty(sql, Number(charge.ts));
    if (!late) {
      if (s.cart)
        await sql(
          "insert into cart_payments(cart_id,id,amount,paid_ms) values($1,$2,$3,$4)",
          [s.id, charge.id, s.total, charge.ts],
        );
      await notice(sql, s.account, "shop.paid", s.id, now);
    }
  }
  await sql("update retail_intents set next_ms=null where subject_id=$1", [
    s.id,
  ]);
}

async function member(c: Context, id: string, captureOnly: boolean) {
  const { sql, now } = c;
  if (!c.env.local) deny(404, "NOT_FOUND");
  if (!c.user!.adult) deny(403, "ADULT_REQUIRED");
  const s = await subject(sql, id, c.user!.id);
  await intent(sql, s, now);
  const replay = await boundKey(
    c,
    s,
    captureOnly ? "capture" : s.cart ? "cartPay" : "retailPay",
  );
  if (replay && captureOnly) {
    const [prior] = await sql(
      "select * from retail_captures where subject_id=$1",
      [id],
    );
    if (prior) return prior;
  }
  if (
    !captureOnly &&
    s.lines.every((l) =>
      ["paid", "shipped", "delivered", "refunded"].includes(l.state),
    )
  )
    return;
  if (s.lines.some((l) => !l.active)) deny(403, "ACCOUNT_UNAVAILABLE");
  if (s.lines.some((l) => !l.has_address)) deny(404, "ADDRESS_NOT_FOUND");
  if (s.lines.some((l) => l.state !== "pending"))
    deny(409, "ORDER_NOT_PENDING");
  if (s.expires <= now) {
    for (const r of s.lines) await releaseRetail(sql, r.id, now, "expired");
    throw new Failure(409, "ORDER_EXPIRED", {}, true);
  }
  const charge = await capture(sql, s, "shop-" + uuid(), now);
  if (!captureOnly)
    await processEvent(sql, s, charge.event_id, "succeeded", now);
  return charge;
}
export async function payPhysical(c: Context, id: string) {
  await member(c, id, false);
}

export async function retailPayments(op: Op, c: Context) {
  if (op !== "retailCapture" && op !== "retailWebhook") return;
  if (!c.env.local) deny(404, "NOT_FOUND");
  if (op === "retailCapture") {
    const row = await member(c, c.params.id, true);
    return {
      id: c.params.id,
      event_id: row!.event_id,
      amount_minor: row!.amount_minor,
      currency: "USD",
      captured_ms: Number(row!.ts),
    };
  }
  if (
    !equal(
      c.headers["x-signature"] ?? "",
      sign(c.env.secret, "retail-payment:" + c.raw),
    )
  )
    deny(401, "BAD_SIGNATURE");
  const b = c.body,
    s = await subject(c.sql, b.order_id);
  if (b.amount_minor !== s.total || b.currency !== "USD")
    deny(422, "PAYMENT_MISMATCH");
  await intent(c.sql, s, c.now);
  await processEvent(c.sql, s, b.event_id, b.result, c.now);
  return ok;
}

export async function retailPaymentTick(sql: SQL, env: Runtime, now: number) {
  if (!env.local) return;
  const due = await sql(
    `select i.subject_id,c.event_id,c.amount_minor from retail_intents i left join retail_captures c on c.subject_id=i.subject_id
 where i.next_ms<=$1 order by i.next_ms,i.subject_id limit 100 for update of i`,
    [now],
  );
  for (const row of due) {
    const s = await subject(sql, row.subject_id);
    if (row.event_id && row.amount_minor === s.total) {
      // Release every remaining hold first. A late provider record triggers
      // reversal only, even if the original deadline has not elapsed.
      for (const line of s.lines)
        if (line.state === "pending")
          await releaseRetail(sql, line.id, now, "commerce-retired");
      await processEvent(
        sql,
        await subject(sql, s.id),
        row.event_id,
        "succeeded",
        now,
      );
      await log(
        sql,
        "worker",
        "shop.payment.recovered",
        s.id,
        { amount_minor: s.total },
        now,
      );
    } else {
      const active =
        s.lines.some((l) => l.state === "pending") && now < s.expires;
      if (now >= s.expires)
        for (const line of s.lines)
          await releaseRetail(sql, line.id, now, "expired");
      await sql(
        "update retail_intents set next_ms=$2,attempts=attempts+1 where subject_id=$1",
        [s.id, active || row.event_id ? now + pollInterval : null],
      );
      if (row.event_id)
        await log(sql, "worker", "shop.payment.mismatch", s.id, {}, now);
    }
  }
}
