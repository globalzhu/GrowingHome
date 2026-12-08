import { welfareContact } from "../../packages/contracts/contact";
import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  deny,
  equal,
  notice,
  one,
  sha,
  sign,
  uuid,
} from "./base";
import type { Row } from "./db";
import { ticketRetail, ticketRetailJoin } from "./ticket-data";

const visible = `select t.id,t.category,t.order_id,t.user_id,u.nickname,
  physical.id retail_id,physical.summary retail,
  t.created_ms::float8,t.updated_ms::float8,
  case when t.state in ('claimed','waiting') and s.token is null then 'open' else t.state end as state,
  coalesce(s.token=$2,false) as mine,
  case when s.token is not null then t.claim_until_ms::float8 end as claim_until_ms
  from tickets t join users u on u.id=t.user_id
  ${ticketRetailJoin}
  left join staff_sessions s on s.token=t.claim_session and s.expires>$1 and t.claim_until_ms>$1
  where t.erased_ms is null`;
function bindings(c: Context) {
  return [c.now, c.staff?.token ?? "", c.user?.id ?? null];
}
async function read(c: Context, id: string) {
  return one(
    c.sql,
    visible + " and ($3::text is null or t.user_id=$3) and t.id=$4",
    [...bindings(c), id],
  );
}
async function list(c: Context) {
  const { cursor, state = "" } = c.query;
  if (
    !["", "open", "claimed", "waiting", "resolved"].includes(state) ||
    (!c.staff && state)
  )
    deny(400, "INVALID_QUERY");
  const seal = (page: string) =>
    sign(
      c.env.secret,
      JSON.stringify(["ticket", c.user?.id ?? c.staff?.token, state, page]),
    );
  let ts: number | null = null,
    id: string | null = null;
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || cursor.length > 160)
      deny(400, "INVALID_CURSOR");
    const m = cursor.match(/^(\d{1,16})\.([\da-f-]{36})\.([\da-f]{64})$/);
    if (
      !m ||
      !Number.isSafeInteger(+m[1]) ||
      !equal(seal(m[1] + "." + m[2]), m[3])
    )
      deny(400, "INVALID_CURSOR");
    ts = Number(m[1]);
    id = m[2];
  }
  const rows = await c.sql(
    `select * from (${visible} and ($3::text is null or t.user_id=$3)) q
 where ($4='' or state=$4) and ($5::float8 is null or (updated_ms,id)<($5,$6))
 order by updated_ms desc,id desc limit 26`,
    [...bindings(c), state, ts, id],
  );
  const last = rows[24],
    token = last && last.updated_ms + "." + last.id;
  return {
    items: rows.slice(0, 25),
    next_cursor: rows.length > 25 ? token + "." + seal(token) : null,
  };
}
async function detail(c: Context, t: Row) {
  const messages = await c.sql(
    "select id,author,body,created_ms::float8 from ticket_messages where ticket_id=$1 order by seq",
    [t.id],
  );
  const order = t.order_id
    ? await one(
        c.sql,
        `select o.id,o.state,o.amount_minor,'USD' as currency,s.pet,
    j.state as job_state,j.cause,j.served_ms::float8,r.id as receipt_id
    from orders o join slots s on s.id=o.slot left join job_orders jo on jo.order_id=o.id
    left join jobs j on j.id=jo.job left join receipts r on r.job=j.id where o.id=$1 and o.user_id=$2`,
        [t.order_id, t.user_id],
      )
    : null;
  const refunds = await c.sql(
    "select id,amount_minor,state,created_ms::float8,reviewed_ms::float8 from refund_requests where ticket_id=$1 order by created_ms,id",
    [t.id],
  );
  return { ...t, messages, order, refunds };
}
async function append(c: Context, id: string) {
  await c.sql(
    "insert into ticket_messages(id,ticket_id,author,body,created_ms) values($1,$2,$3,$4,$5)",
    [uuid(), id, c.staff ? "support" : "member", c.body.body, c.now],
  );
}
export async function tickets(op: Op, c: Context) {
  if (op === "helpContact") return welfareContact();
  if (op === "ticketDesk" || op === "myTickets") return list(c);
  if (op === "staffTicket" || op === "ticketDetail")
    return detail(c, await read(c, c.params.id));
  if (
    !["createTicket", "ticketReply", "claimTicket", "handleTicket"].includes(op)
  )
    return;
  const { sql, now, body: b } = c;
  let id = c.params.id;
  if (op === "claimTicket") {
    const t = await read(c, id);
    if (t.state === "resolved") deny(409, "TICKET_RESOLVED");
    if (t.state !== "open" && !t.mine) deny(409, "TICKET_BUSY");
    await sql(
      `update tickets set claim_session=$1,claim_until_ms=$2,state=$3,updated_ms=$4 where id=$5`,
      [
        c.staff!.token,
        Math.min(now + 1800000, Number(c.staff!.expires)),
        t.state === "waiting" ? "waiting" : "claimed",
        now,
        id,
      ],
    );
    return detail(c, await read(c, id));
  }
  const principal = c.user
    ? "member:" + c.user.id
    : "session:" + c.staff!.token;
  const digest = sha(JSON.stringify([op, id, b]));
  const [previous] = await sql(
    "select digest,ticket_id from ticket_requests where principal=$1 and request_id=$2",
    [principal, b.request_id],
  );
  if (previous) {
    if (previous.digest !== digest) deny(409, "REQUEST_CONFLICT");
    const t = await read(c, previous.ticket_id);
    return op === "createTicket" ? t : detail(c, t);
  }
  if (op === "createTicket") {
    if (b.retail_id) {
      if (b.order_id || b.category !== "order") deny(422, "INVALID_INPUT");
      await one(
        sql,
        `select id from (${ticketRetail}) line where id=$1 and owner_id=$2`,
        [b.retail_id, c.user!.id],
      );
    }
    if (b.order_id)
      await one(sql, "select id from orders where id=$1 and user_id=$2", [
        b.order_id,
        c.user!.id,
      ]);
    id = uuid();
    await sql(
      "insert into tickets(id,user_id,category,order_id,retail_id,state,created_ms,updated_ms) values($1,$2,$3,$4,$5,'open',$6,$6)",
      [
        id,
        c.user!.id,
        b.category,
        b.order_id ?? null,
        b.retail_id ?? null,
        now,
      ],
    );
    await append(c, id);
  } else {
    const t = await read(c, id);
    if (op === "ticketReply") {
      await append(c, id);
      await sql(`update tickets set state=$1,updated_ms=$2 where id=$3`, [
        t.claim_until_ms ? "claimed" : "open",
        now,
        id,
      ]);
    } else {
      if (!t.mine) deny(409, "CLAIM_REQUIRED");
      if (
        b.action === "resolve" &&
        (
          await sql(
            "select 1 from refund_requests where ticket_id=$1 and state='pending'",
            [id],
          )
        ).length
      )
        deny(409, "REFUND_PENDING");
      if (b.action !== "release") {
        await append(c, id);
        await notice(sql, t.user_id, "ticket.updated", id, now);
      }
      if (b.action === "reply")
        await sql(
          "update tickets set state='waiting',updated_ms=$1 where id=$2",
          [now, id],
        );
      else
        await sql(
          "update tickets set state=$1,updated_ms=$2,claim_session=null,claim_until_ms=null where id=$3",
          [b.action === "resolve" ? "resolved" : "open", now, id],
        );
    }
  }
  await sql(
    "insert into ticket_requests(principal,request_id,digest,ticket_id) values($1,$2,$3,$4)",
    [principal, b.request_id, digest, id],
  );
  const t = await read(c, id);
  return op === "createTicket" ? t : detail(c, t);
}
