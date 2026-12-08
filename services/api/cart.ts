import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, Failure, log, one, sha, uuid } from "./base";
import type { SQL } from "./db";
import { expireRetail, releaseRetail, reserveRetail } from "./retail";
import { scheduleRetailPayment, payPhysical } from "./retail-payments";

type Input = { good: string; quantity: number; expected_price: number };
type Line = {
  id: string;
  good: string;
  name: string;
  qty: number;
  unit_price: number;
  amount: number;
  state: string;
  refunded_minor: number;
  refund_state: "none" | "partial" | "full";
};
type Order = {
  id: string;
  address: string | null;
  state: "pending" | "paid" | "cancelled";
  fulfillment:
    "pending" | "unfulfilled" | "partial" | "fulfilled" | "cancelled";
  refunded_minor: number;
  amount: number;
  currency: "USD";
  created_ms: number;
  expires_ms: number;
  items: Line[];
};

export async function cartID(sql: SQL, id: string): Promise<string | null> {
  const [line] = await sql(
    "select cart_id from cart_lines where retail_id=$1",
    [id],
  );
  return line?.cart_id ?? null;
}

// Include every outstanding reservation, independent of how many subsequent
// checkouts have already closed. Load the immutable retail snapshots in one query.
async function orders(sql: SQL, owner: string, id: string | null) {
  const rows = await sql(
    `with owned as (
    select c.*,p.cart_id is not null paid,
      exists(select 1 from cart_lines cl join retail r on r.id=cl.retail_id
        where cl.cart_id=c.id and r.state='pending') pending
    from cart_orders c left join cart_payments p on p.cart_id=c.id
    where c.owner_id=$1 and ($2::text is null or c.id=$2)
  ), visible as (
    select * from owned where pending
    union all
    (select * from owned where not pending order by created_ms desc,id desc limit 50)
  )
  select c.id,c.amount,c.created_ms::float8,c.expires_ms::float8,c.paid,c.pending,
    r.id retail_id,r.address,r.good,r.qty,r.amount line_amount,r.state,r.refunded_minor,s.name,s.unit_price
    from visible c join cart_lines l on l.cart_id=c.id
    join retail r on r.id=l.retail_id and r.owner_id=c.owner_id
    join retail_snapshots s on s.retail_id=r.id
    order by c.pending desc,c.created_ms desc,c.id desc,l.position`,
    [owner, id],
  );
  const grouped = new Map<string, Order>();
  for (const row of rows) {
    let order = grouped.get(row.id);
    if (!order) {
      order = {
        id: row.id,
        address: row.address,
        state: row.paid ? "paid" : row.pending ? "pending" : "cancelled",
        fulfillment: row.paid
          ? "unfulfilled"
          : row.pending
            ? "pending"
            : "cancelled",
        refunded_minor: 0,
        amount: row.amount,
        currency: "USD",
        created_ms: row.created_ms,
        expires_ms: row.expires_ms,
        items: [],
      };
      grouped.set(row.id, order);
    }
    if (order.address !== row.address) deny(409, "CART_NOT_PENDING");
    order.refunded_minor += row.refunded_minor;
    order.items.push({
      id: row.retail_id,
      good: row.good,
      name: row.name,
      qty: row.qty,
      unit_price: row.unit_price,
      amount: row.line_amount,
      state: row.state,
      refunded_minor: row.refunded_minor,
      refund_state:
        row.refunded_minor === 0
          ? "none"
          : row.refunded_minor === row.line_amount
            ? "full"
            : "partial",
    });
  }
  const list = Array.from(grouped.values());
  for (const o of list) {
    if (o.items.reduce((sum, i) => sum + i.amount, 0) !== o.amount)
      deny(409, "CART_NOT_PENDING");
    if (o.state === "paid") {
      const active = o.items.filter(
        (i) => i.state !== "refunded" && i.state !== "cancelled",
      );
      o.fulfillment = !active.length
        ? "cancelled"
        : active.every((i) => i.state === "delivered")
          ? "fulfilled"
          : active.some((i) => i.state === "delivered" || i.state === "shipped")
            ? "partial"
            : "unfulfilled";
    }
  }
  return list;
}

async function load(sql: SQL, owner: string, id: string) {
  return (await orders(sql, owner, id))[0] ?? deny(404, "NOT_FOUND");
}
async function address(sql: SQL, owner: string, id: string | null) {
  if (
    !id ||
    !(
      await sql("select 1 from addresses where id=$1 and owner_id=$2", [
        id,
        owner,
      ])
    ).length
  )
    deny(404, "ADDRESS_NOT_FOUND");
}

async function checkout(c: Context, items: Input[]) {
  const { sql, now, user, body: b } = c,
    owner = user!.id;
  const id = uuid();
  await address(sql, owner, b.address);
  if (new Set(items.map((i) => i.good)).size !== items.length)
    deny(422, "DUPLICATE_GOOD");
  // Validate all SKUs before touching inventory. Each subsequent reservation
  // rechecks current price, stock and the shared per-account spending budget.
  let total = 0;
  for (const i of items) {
    const g = await one(
      sql,
      "select kind,price from goods where id=$1 for update",
      [i.good],
    );
    if (g.kind !== "physical") deny(422, "CART_PHYSICAL_ONLY");
    if (g.price !== i.expected_price)
      deny(409, "PRICE_CHANGED", { good: i.good, price: g.price });
    total += g.price * i.quantity;
  }
  if (!Number.isSafeInteger(total) || total < 1 || total > 400000000)
    deny(422, "INVALID_CART_TOTAL");
  await sql(
    "insert into cart_orders(id,owner_id,created_ms,expires_ms,amount) values($1,$2,$3,$4,$5)",
    [id, owner, now, now + 900000, total],
  );
  for (const [position, line] of items.entries()) {
    const r = await reserveRetail(
      c,
      { ...line, address: b.address },
      "cart-line:" + id + ":" + position,
      true,
    );
    if (
      r.kind !== "physical" ||
      r.state !== "pending" ||
      r.amount !== line.quantity * line.expected_price
    )
      deny(409, "CART_NOT_PENDING");
    await sql(
      "insert into cart_lines(cart_id,retail_id,position) values($1,$2,$3)",
      [id, r.id, position],
    );
  }
  await scheduleRetailPayment(sql, id, now);
  await log(
    sql,
    owner,
    "cart.checkout",
    id,
    { amount: total, lines: items.length },
    now,
  );
  return load(sql, owner, id);
}

async function settle(c: Context, op: "cartPay" | "cartCancel", order: Order) {
  const { sql, now } = c,
    owner = c.user!.id;
  if (
    (op === "cartPay" && order.state === "paid") ||
    (op === "cartCancel" && order.state === "cancelled")
  )
    return order;
  // expireRetail already restored every hold, with no attempted payments in
  // this transaction. Preserve that cleanup even when the caller is too late.
  if (
    op === "cartPay" &&
    order.state === "cancelled" &&
    now >= order.expires_ms
  )
    throw new Failure(409, "ORDER_EXPIRED", {}, true);
  if (
    order.state !== "pending" ||
    order.items.some((i) => i.state !== "pending")
  )
    deny(409, "CART_NOT_PENDING");
  if (op === "cartPay") {
    await address(sql, owner, order.address);
    await payPhysical(c, order.id);
  } else {
    for (const line of order.items)
      if (!(await releaseRetail(sql, line.id, now, "member-cancel")))
        deny(409, "CART_NOT_PENDING");
  }
  await log(
    sql,
    owner,
    op === "cartPay" ? "cart.paid" : "cart.cancelled",
    order.id,
    { amount: order.amount, lines: order.items.length },
    now,
  );
  return load(sql, owner, order.id);
}

export async function cart(op: Op, c: Context) {
  if (
    op !== "cartCheckout" &&
    op !== "cartOrders" &&
    op !== "cartOrder" &&
    op !== "cartPay" &&
    op !== "cartCancel"
  )
    return;
  const {
      sql,
      now,
      body: b,
      params: { id },
    } = c,
    owner = c.user!.id;
  await expireRetail(sql, now);
  if (op === "cartOrders") return { items: await orders(sql, owner, null) };
  if (op === "cartOrder") return load(sql, owner, id);
  if (op === "cartPay" && !c.env.local) deny(404, "NOT_FOUND");
  if (op !== "cartCancel" && !c.user!.adult) deny(403, "ADULT_REQUIRED");
  const key = c.headers["idempotency-key"]?.trim();
  if (!key || key.length > 200) deny(400, "IDEMPOTENCY_KEY_REQUIRED");
  const keyHash = sha(key);
  // Reordering a cart in the client does not change a checkout request.
  const fingerprint =
    op === "cartCheckout"
      ? sha(
          JSON.stringify([
            b.address,
            (b.items as Input[])
              .map((i) => [i.good, i.quantity, i.expected_price])
              .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
          ]),
        )
      : sha(id);
  const [prior] = await sql(
    "select request_hash,cart_id from cart_requests where owner_id=$1 and operation=$2 and key_hash=$3",
    [owner, op, keyHash],
  );
  if (prior) {
    if (prior.request_hash !== fingerprint) deny(409, "IDEMPOTENCY_CONFLICT");
    return load(sql, owner, prior.cart_id);
  }
  const order =
    op === "cartCheckout"
      ? await checkout(c, b.items)
      : await settle(c, op, await load(sql, owner, id));
  await sql(
    "insert into cart_requests(owner_id,operation,key_hash,request_hash,cart_id) values($1,$2,$3,$4,$5)",
    [owner, op, keyHash, fingerprint, order.id],
  );
  return order;
}
