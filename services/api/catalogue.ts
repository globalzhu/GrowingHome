import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, equal, one, sha, sign } from "./base";
import { expireRetail, openStock } from "./retail";
import { textFlags } from "./room-chat";

const products = `select g.id,g.kind,g.name,g.pet,g.price,g.stock,g.target,g.funded,g.state,g.listed,g.version,
 coalesce(t.reserved,0)::int reserved,coalesce(t.sold,0)::int sold
 from goods g left join lateral (
 select sum(qty) filter (where state='pending') reserved,
 sum(qty) filter (where state in ('paid','shipped','delivered','served','contributed')) sold
 from retail where good=g.id) t on true`;
const read = (c: Context, id: string) =>
  one(c.sql, products + " where g.id=$1", [id]);

async function history(c: Context) {
  const {
    sql,
    query: { cursor },
    params: { id },
  } = c;
  await one(sql, "select id from goods where id=$1", [id]);
  const mac = (value: string) =>
    sign(c.env.secret, JSON.stringify(["stock", id, c.staff!.token, value]));
  let before: string | null = null;
  if (cursor !== undefined) {
    const match =
      typeof cursor === "string" &&
      cursor.match(/^(\d{1,19})\.([a-f0-9]{64})$/);
    if (!match || !equal(match[2], mac(match[1]))) deny(422, "INVALID_CURSOR");
    before = match[1];
  }
  const entries = await sql(
    `select seq::text id,kind,delta,balance,quantity,reason,order_id,actor,ts::float8
   from stock_events where good=$1 and ($2::bigint is null or seq<$2) order by seq desc limit 51`,
    [id, before],
  );
  const items = entries.slice(0, 50),
    last = items.at(-1);
  return {
    items,
    next_cursor:
      entries.length > 50 && last ? last.id + "." + mac(last.id) : null,
  };
}

function wishTotal(price: number, units: number) {
  const target = units * price;
  if (units < 1 || units > 10000 || target > 2000000000)
    deny(422, "INVALID_WISH_TARGET");
  return target;
}

async function mutate(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    body: b,
  } = c;
  if (!/^[a-z][a-z0-9-]{1,47}$/.test(id)) deny(422, "INVALID_GOOD_ID");
  const digest = sha(JSON.stringify([c.staff!.token, op, id, b]));
  const [prior] = await sql(
    "select digest,response from catalogue_requests where request_id=$1",
    [b.request_id],
  );
  if (prior) {
    if (prior.digest !== digest) deny(409, "IDEMPOTENCY_CONFLICT");
    return prior.response;
  }
  if (
    op === "saveGood" &&
    (/[\p{Cc}\p{Cf}<>]/u.test(b.name) || textFlags(b.name).length)
  )
    deny(422, "INVALID_GOOD_NAME");
  if (b.version === 0) {
    let target = 0;
    if (b.kind === "wish") {
      const pet = await one(
        sql,
        "select health from pets where id=$1 for update",
        [b.pet],
      );
      if (pet.health === "departed") deny(409, "RESIDENT_DEPARTED");
      target = wishTotal(b.price, b.stock);
    }
    const [created] = await sql(
      `insert into goods(id,kind,pet,name,price,stock,target,funded,state,listed)
     values($1,$2,$3,$4,$5,$6,$7,0,'open',$8) on conflict(id) do nothing returning id`,
      [id, b.kind, b.pet ?? null, b.name, b.price, b.stock, target, b.listed],
    );
    if (!created) deny(409, "GOOD_VERSION_CONFLICT");
    await openStock(sql, now, c.staff!.actor, id);
  } else {
    const g = await one(sql, products + " where g.id=$1 for update of g", [id]);
    if (g.version !== b.version) deny(409, "GOOD_VERSION_CONFLICT");
    if (g.state !== "open") deny(409, "GOOD_LOCKED");
    if (
      g.pet &&
      (await one(sql, "select health from pets where id=$1", [g.pet]))
        .health === "departed"
    )
      deny(409, "RESIDENT_DEPARTED");
    if (op === "saveGood") {
      if (g.kind === "wish" && (g.reserved || g.sold || g.funded))
        deny(409, "WISH_COMMITTED");
      const target = g.kind === "wish" ? wishTotal(b.price, g.stock) : 0;
      await sql("update goods set name=$1,price=$2,target=$3 where id=$4", [
        b.name,
        b.price,
        target,
        id,
      ]);
    } else if (op === "setGoodListing") {
      await sql("update goods set listed=$1 where id=$2", [b.listed, id]);
    } else {
      if (g.kind !== "physical") deny(409, "PHYSICAL_ONLY");
      const next = g.stock + b.delta;
      // Cancelling a hold or fully refunding an unshipped line restores its
      // entire quantity, even after a partial refund. Shipped lines stay out.
      const [adjusted] = await sql(
        `update goods set stock=$1 where id=$2 and $1::int>=0
         and $1::int + coalesce((select sum(qty) from retail
           where good=$2 and state in ('pending','paid')),0) <= 1000000
         returning id`,
        [next, id],
      );
      if (!adjusted) deny(409, "STOCK_RANGE");
      await sql(
        `insert into stock_events(good,kind,delta,balance,quantity,reason,actor,ts)
      values($1,'adjust',$2,$3,$4,$5,$6,$7)`,
        [id, b.delta, next, Math.abs(b.delta), b.reason, c.staff!.actor, now],
      );
    }
  }
  const result = await read(c, id);
  await sql(
    "insert into catalogue_requests(request_id,digest,response) values($1,$2,$3)",
    [b.request_id, digest, JSON.stringify(result)],
  );
  return result;
}

export async function catalogue(op: Op, c: Context) {
  if (
    ![
      "catalogueDesk",
      "saveGood",
      "adjustStock",
      "setGoodListing",
      "stockHistory",
    ].includes(op)
  )
    return;
  const readonly = op === "catalogueDesk" || op === "stockHistory";
  const role = c.staff?.actor;
  if (
    !["operations", "admin"].includes(role) &&
    !(readonly && role === "finance")
  )
    deny(403, "FORBIDDEN");
  await expireRetail(c.sql, c.now);
  if (op === "catalogueDesk")
    return {
      items: await c.sql(products + " order by g.id"),
      pets: await c.sql("select id,name,health from pets order by name,id"),
    };
  if (op === "stockHistory") return history(c);
  return mutate(op, c);
}
