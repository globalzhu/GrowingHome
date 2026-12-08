import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, equal, notice, ok, one, sign } from "./base";

// Queue, label and dispatch use the same eligibility check. Join addresses
// by owner as well as id, including for rows from older installations.
const active = "not u.guest and u.deletion_ms is null";
const pending = `exists(select 1 from refund_requests rr where rr.retail_id=r.id and rr.state='pending')`;
const eligible = `r.state='paid' and r.refunded_minor<r.amount and not ${pending} and ${active}
  and exists(select 1 from addresses a where a.id=r.address and a.owner_id=r.owner_id
    and btrim(a.recipient)<>'' and btrim(a.delivery)<>'')`;
const source = `from retail r join retail_snapshots s on s.retail_id=r.id and s.kind='physical'
  join users u on u.id=r.owner_id left join shipments h on h.order_id=r.id`;
const timeline = `r.id,r.state,
  case when ${active} then h.carrier end carrier,
  case when ${active} then r.tracking end tracking,
  h.shipped_ms::float8,h.delivered_ms::float8`;
const statuses = ["paid", "shipped", "delivered", "all"];
const pageSize = 30;
async function desk(c: Context) {
  const {
    sql,
    query: { state = "paid", cursor },
  } = c;
  if (typeof state !== "string" || !statuses.includes(state))
    deny(422, "INVALID_INPUT");
  const mac = (payload: string) =>
    sign(
      c.env.secret,
      JSON.stringify(["shipping", c.staff!.token, state, payload]),
    );
  let after: number | null = null,
    id: string | null = null;
  if (cursor !== undefined) {
    const m =
      typeof cursor === "string" &&
      cursor.match(/^([A-Za-z0-9_-]{1,500})\.([a-f0-9]{64})$/);
    if (!m || !equal(m[2], mac(m[1]))) deny(422, "INVALID_CURSOR");
    [after, id] = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
  }
  const totals = await one(
    sql,
    `select
    count(*) filter(where r.state='paid')::int paid,
    count(*) filter(where r.state='shipped')::int shipped,
    count(*) filter(where r.state='delivered')::int delivered
    from retail r join retail_snapshots s on s.retail_id=r.id and s.kind='physical'
    where r.state in ('paid','shipped','delivered')`,
  );
  const rows = await sql(
    `select ${timeline},r.ts::float8 created_ms,r.good,s.name,r.qty,r.amount,
      l.cart_id,r.refunded_minor,(${pending}) refund_pending,(${eligible}) can_ship
    ${source} left join cart_lines l on l.retail_id=r.id
    where r.state in ('paid','shipped','delivered') and ($1='all' or r.state=$1)
    and ($2::bigint is null or (r.ts,r.id)>($2::bigint,$3::text))
    order by r.ts,r.id limit $4`,
    [state, after, id, pageSize + 1],
  );
  const items = rows.slice(0, pageSize),
    last = items.at(-1);
  let next_cursor: string | null = null;
  if (rows.length > pageSize && last) {
    const payload = Buffer.from(
      JSON.stringify([last.created_ms, last.id]),
    ).toString("base64url");
    next_cursor = payload + "." + mac(payload);
  }
  return { items, next_cursor, totals };
}

export async function shipping(op: Op, c: Context) {
  if (
    ![
      "shippingDesk",
      "shippingAddress",
      "ship",
      "deliver",
      "shipment",
    ].includes(op)
  )
    return;
  const {
    sql,
    body: b,
    now,
    params: { id },
  } = c;
  if (op === "shipment")
    return one(
      sql,
      `select ${timeline} ${source} where r.id=$1 and r.owner_id=$2`,
      [id, c.user!.id],
    );
  if (op === "shippingDesk") return desk(c);
  if (op === "shippingAddress")
    return one(
      sql,
      `select r.id,a.recipient,a.delivery ${source}
      join addresses a on a.id=r.address and a.owner_id=r.owner_id
      where r.id=$1 and ${eligible}`,
      [id],
    );

  const row = await one(
    sql,
    `select ${timeline},r.owner_id,r.ts::float8,
       (${eligible}) can_ship,(${active}) contactable
    ${source} where r.id=$1 for update of r`,
    [id],
  );
  if (op === "ship") {
    if (row.state === "shipped" || row.state === "delivered") {
      // The legacy payload has no carrier. An identical retry must never
      // rewrite the timestamp or regress a delivered line back to shipped.
      if (
        row.tracking === b.tracking &&
        (b.carrier === undefined || b.carrier === row.carrier)
      )
        return ok;
      deny(409, "SHIPMENT_CONFLICT");
    }
    if (!row.can_ship) deny(409, "SHIPPING_UNAVAILABLE");
    if (now < row.ts) deny(409, "INVALID_SHIPMENT_TIME");
    await sql(
      "insert into shipments(order_id,carrier,shipped_ms) values($1,$2,$3)",
      [id, b.carrier ?? null, now],
    );
    await sql("update retail set tracking=$2,state='shipped' where id=$1", [
      id,
      b.tracking,
    ]);
    await notice(sql, row.owner_id, "shop.shipped", id, now);
    return ok;
  }
  if (row.state === "delivered") return ok;
  if (row.state !== "shipped") deny(409, "NOT_SHIPPED");
  if (now < (row.shipped_ms ?? row.ts)) deny(409, "INVALID_SHIPMENT_TIME");
  // Delivery can still be recorded for a parcel already dispatched before
  // account closure. No subsequent contact or address lookup is necessary.
  await sql(
    `insert into shipments(order_id,delivered_ms) values($1,$2)
    on conflict(order_id) do update set delivered_ms=excluded.delivered_ms`,
    [id, now],
  );
  await sql("update retail set state='delivered' where id=$1", [id]);
  if (row.contactable)
    await notice(sql, row.owner_id, "shop.delivered", id, now);
  return ok;
}
