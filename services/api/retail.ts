import { reserveAllowed } from "./spending";
import { type Context, deny, notice, one, uuid } from "./base";
import type { SQL, Row } from "./db";
import { scheduleRetailPayment, payPhysical } from "./retail-payments";

// Order descriptions, including the price shown at checkout, never follow
// subsequent catalogue edits. The expiry instant belongs to the reservation.
export const retailColumns = `r.id,r.good,r.qty,r.state,r.amount,s.name,s.kind,s.pet,s.unit_price,
   r.refunded_minor,case when r.refunded_minor=0 then 'none' when r.refunded_minor=r.amount then 'full' else 'partial' end refund_state,
   case when r.state='pending' then (r.ts+900000)::float8 end expires_ms`;
const lookup = `select ${retailColumns},r.address from retail r join retail_snapshots s on s.retail_id=r.id`;

export async function openStock(
  sql: SQL,
  now: number,
  actor = "system",
  good?: string,
) {
  await sql(
    `insert into stock_events(good,kind,delta,balance,quantity,actor,ts)
 select g.id,'opening',g.stock,g.stock,g.stock,$1,$2 from goods g
 where ($3::text is null or g.id=$3) and not exists(select 1 from stock_events e where e.good=g.id and e.kind='opening')
 on conflict do nothing`,
    [actor, now, good ?? null],
  );
}

export async function movement(
  sql: SQL,
  r: Row,
  now: number,
  kind: "reserve" | "release" | "sale",
  reason?: string,
) {
  const delta = kind === "reserve" ? -r.qty : kind === "release" ? r.qty : 0;
  const g = await one(
    sql,
    `update goods set stock=stock+$2 where id=$1 returning stock`,
    [r.good, delta],
  );
  await sql(
    `insert into stock_events(good,kind,delta,balance,quantity,reason,order_id,actor,ts)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      r.good,
      kind,
      delta,
      g.stock,
      r.qty,
      reason ?? null,
      r.id,
      !reason || reason === "member-cancel" ? "member" : "system",
      now,
    ],
  );
}

export async function releaseRetail(
  sql: SQL,
  id: string,
  now: number,
  reason: string,
): Promise<boolean> {
  const [row] = await sql(
    "update retail set state='cancelled' where id=$1 and state='pending' returning id,good,qty",
    [id],
  );
  if (!row) return false;
  await movement(sql, row, now, "release", reason);
  return true;
}

export async function expireRetail(sql: SQL, now: number) {
  for (const r of await sql(
    "select id from retail where state='pending' and ts<=$1 order by ts,id",
    [now - 900000],
  ))
    await releaseRetail(sql, r.id, now, "expired");
}

export async function reserveRetail(
  c: Context,
  input: {
    good: string;
    quantity: number;
    address?: string;
    expected_price?: number;
  },
  idem: string,
  fromCart = false,
): Promise<Row> {
  const { sql, now } = c,
    u = c.user!;
  if (!u.adult) deny(403, "ADULT_REQUIRED");
  if (
    !idem ||
    idem.length > 200 ||
    idem.includes("\0") ||
    idem.startsWith("cart-line:") !== fromCart
  )
    deny(400, "IDEMPOTENCY_KEY_REQUIRED");
  const [prior] = await sql(lookup + " where r.owner_id=$1 and r.idem=$2", [
    u.id,
    idem,
  ]);
  if (prior) {
    if (
      fromCart ||
      prior.good !== input.good ||
      prior.qty !== input.quantity ||
      (prior.address ?? undefined) !== input.address ||
      (input.expected_price !== undefined &&
        prior.unit_price !== input.expected_price)
    )
      deny(409, "IDEMPOTENCY_CONFLICT");
    return prior;
  }
  const g = await one(
    sql,
    `select g.*,p.health from goods g left join pets p on p.id=g.pet where g.id=$1 for update of g`,
    [input.good],
  );
  if (g.kind === "physical")
    await one(sql, "select id from addresses where id=$1 and owner_id=$2", [
      input.address ?? "",
      u.id,
    ]);
  else if (fromCart || input.address !== undefined) deny(422, "INVALID_INPUT");
  if (
    !g.listed ||
    g.state !== "open" ||
    g.stock < input.quantity ||
    g.health === "departed"
  )
    deny(409, "OUT_OF_STOCK");
  if (input.expected_price !== undefined && input.expected_price !== g.price)
    deny(409, "PRICE_CHANGED", { price: g.price });
  const amount = g.price * input.quantity;
  if (g.kind === "wish" && g.funded + amount > g.target)
    deny(409, "OUT_OF_STOCK");
  if (!(await reserveAllowed(sql, u.id, now, amount)))
    deny(409, "SPENDING_LIMIT");
  const id = uuid();
  await sql(
    `insert into retail(id,owner_id,good,qty,amount,idem,address,state,ts)
 values($1,$2,$3,$4,$5,$6,$7,'pending',$8)`,
    [id, u.id, g.id, input.quantity, amount, idem, input.address ?? null, now],
  );
  await movement(sql, { id, good: g.id, qty: input.quantity }, now, "reserve");
  if (g.kind === "physical" && !fromCart)
    await scheduleRetailPayment(sql, id, now);
  return one(sql, lookup + " where r.id=$1", [id]);
}

export async function payRetail(
  c: Context,
  id: string,
  notify = true,
): Promise<Row> {
  const { sql, now } = c;
  if (!c.env.local) deny(404, "NOT_FOUND");
  const r = await one(
    sql,
    lookup + " where r.id=$1 and r.owner_id=$2 for update of r",
    [id, c.user!.id],
  );
  if (r.state === "cancelled" || (r.state === "pending" && r.expires_ms <= now))
    deny(409, "ORDER_EXPIRED");
  if (r.kind === "physical") {
    await payPhysical(c, id);
    return one(sql, lookup + " where r.id=$1 and r.owner_id=$2", [
      id,
      c.user!.id,
    ]);
  }
  if (r.state !== "pending") return r;
  // Delisting or repricing stops new orders. An existing reservation retains
  // the quoted terms, unless the resident left or the wish is already funded.
  if (r.kind === "wish") {
    const [funded] = await sql(
      `update goods g set funded=funded+$1,state=case when funded+$1=target then 'funded' else state end
     where g.id=$2 and state='open' and funded+$1<=target and exists(select 1 from pets p where p.id=g.pet and p.health<>'departed')
     returning g.id`,
      [r.amount, r.good],
    );
    if (!funded) deny(409, "WISH_ALREADY_FUNDED");
  }
  r.state = r.kind === "wish" ? "contributed" : "paid";
  r.expires_ms = null;
  await sql("update retail set state=$1 where id=$2", [r.state, id]);
  await movement(sql, r, now, "sale");
  if (notify) await notice(sql, c.user!.id, "shop.paid", id, now);
  return r;
}
