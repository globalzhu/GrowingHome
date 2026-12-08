import test from "node:test";
import assert from "node:assert/strict";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { sha, uuid, DAY } from "../services/api/base";
import { seed } from "../services/api/welfare";
import { operations } from "../packages/contracts/operations";
import { welfareContact } from "../packages/contracts/contact";
import { eraseSupport, exportSupport } from "../services/api/ticket-data";

test("contact configuration rejects unsafe links and clearly identifies the demo", () => {
  for (const bad of [
    "",
    "wrong",
    "desk@example.test",
    "welfare@local.invalid",
    "a@b.org?bcc=x@a.org",
    "x@y.org\r\nBcc: a@b.org",
  ])
    assert.deepEqual(welfareContact(bad), {
      enabled: false,
      address: "welfare@growinghome.example",
    });
  assert.deepEqual(welfareContact(" rescue+park@domain.org "), {
    enabled: true,
    address: "rescue+park@domain.org",
  });
});
async function fixture(t: test.TestContext) {
  let now = Date.parse("2026-12-09T12:00:00Z");
  const db = await database();
  const staffKeys = {
    admin: uuid(),
    support: uuid(),
    keeper: uuid(),
    finance: uuid(),
  };
  const app = await server(
    db,
    {
      now: () => now,
      secret: uuid(),
      staffKeys,
      mail: async () => {},
      local: true,
      mediaBase: "",
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    await seed(sql, now);
    for (const id of ["a", "b", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [id, id === "guest", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + DAY],
      );
    }
    await sql(
      "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) select 'purchase','a',id,'key','paid',200,$1,$1 from slots limit 1",
      [now],
    );
  });
  const auth: Record<string, Record<string, string>> = {};
  async function api(
    who: string,
    op: keyof typeof operations,
    id = "",
    body?: Row,
    expected = 200,
    query = "",
  ) {
    const spec = operations[op],
      res = await fetch(
        (await app.getUrl()) + spec.path.replace("{id}", id) + query,
        {
          method: spec.method,
          headers: {
            "content-type": "application/json",
            ...(auth[who] ?? { authorization: "Bearer " + who }),
          },
          body: body && JSON.stringify(body),
        },
      );
    const data = await res.json();
    assert.equal(res.status, expected, op + " " + JSON.stringify(data.error));
    if (op === "staffLogin")
      auth[who] = {
        cookie: res.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      };
    else assert.match(res.headers.get("cache-control")!, /no-store/);
    return data;
  }
  for (const [who, password] of Object.entries(staffKeys))
    await api(who, "staffLogin", "", { role: who, password });
  await api("peer", "staffLogin", "", {
    role: "support",
    password: staffKeys.support,
  });
  auth.unsafe = { cookie: auth.support.cookie };
  return { db, api, advance: (ms: number) => (now += ms) };
}
const request = () => ({
  request_id: uuid(),
  body: "Sensitive order question",
  category: "feeding",
  order_id: "purchase",
});
const action = (action: string) => ({
  request_id: uuid(),
  action,
  body: "private answer",
});
test("appeals enforce ownership, exclusive leases, retry safety, audited replies, and private refunds", async (t) => {
  const { db, api, advance } = await fixture(t);
  const b = request();
  await api("guest", "createTicket", "", b, 403);
  await api("b", "createTicket", "", b, 404);
  await api("a", "createTicket", "", { ...b, body: "   " }, 422);
  await api("a", "createTicket", "", { ...b, order_id: "x\0y" }, 422);
  await api("a", "ticketDetail", "x%00y", undefined, 422);
  const [firstAttempt, secondAttempt] = await Promise.all([
    api("a", "createTicket", "", b),
    api("a", "createTicket", "", b),
  ]);
  const { id } = firstAttempt;
  assert.equal(secondAttempt.id, id);
  assert.equal((await api("a", "createTicket", "", b)).id, id);
  await api("a", "createTicket", "", { ...b, body: "edited" }, 409);
  await api("b", "ticketDetail", id, undefined, 404);
  await api("b", "ticketReply", id, { body: "other", request_id: uuid() }, 404);
  await api("keeper", "ticketDesk", "", undefined, 403);
  await api("finance", "staffTicket", id, undefined, 403);
  await api("unsafe", "claimTicket", id, {}, 403);
  const first = await api("support", "claimTicket", id, {});
  assert.equal(first.mine, true);
  assert.equal(first.order.id, "purchase");
  assert.equal(first.messages.length, 1);
  await api("peer", "claimTicket", id, {}, 409);
  await api("peer", "handleTicket", id, action("reply"), 409);
  const reply = action("reply");
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await api("support", "handleTicket", id, reply)).messages.length,
      2,
    );
  assert.equal((await api("a", "ticketDetail", id)).state, "waiting");
  const more = { body: "more", request_id: uuid() };
  for (let i = 0; i < 2; i++)
    assert.equal((await api("a", "ticketReply", id, more)).messages.length, 3);
  const afterExpiry = advance(1800001);
  assert.equal(
    (await db.tx((sql) => exportSupport(sql, "a", afterExpiry)))[0].state,
    "open",
  );
  assert.equal(
    (await api("peer", "ticketDesk", "", undefined, 200, "?state=open")).items
      .length,
    1,
  );
  await api("support", "handleTicket", id, action("reply"), 409);
  await api("peer", "claimTicket", id, {});
  await api("peer", "staffLogout", "", {});
  assert.equal((await api("a", "ticketDetail", id)).state, "open");
  await api("support", "claimTicket", id, {});
  await db.tx((sql) =>
    sql(
      "insert into refund_requests(id,ticket_id,request_id,order_id,state,amount_minor,created_ms,required_role,reason) values('r',$1,'rr','purchase','pending',50,1,'finance','internal reason')",
      [id],
    ),
  );
  await api("support", "handleTicket", id, action("resolve"), 409);
  await db.tx((sql) =>
    sql(
      "update refund_requests set state='rejected',note='finance note' where id='r'",
    ),
  );
  const finish = action("resolve");
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await api("support", "handleTicket", id, finish)).state,
      "resolved",
    );
  await api("support", "claimTicket", id, {}, 409);
  const visible = await api("a", "ticketDetail", id);
  assert.equal(visible.refunds[0].state, "rejected");
  assert.doesNotMatch(
    JSON.stringify(visible),
    /claim_session|claim_until|finance note|internal reason|user_id|mine/,
  );
  assert.equal(
    (await api("a", "ticketReply", id, { ...more, request_id: uuid() })).state,
    "open",
  );
  const notices = await db.tx((sql) =>
    sql("select ref,category from notices where kind='ticket.updated'"),
  );
  assert.deepEqual(notices, [
    { ref: id, category: "transaction" },
    { ref: id, category: "transaction" },
  ]);
  const logs = await db.tx((sql) =>
    sql("select detail from audit where target=$1", [id]),
  );
  assert.ok(logs.length >= 4);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /answer|Sensitive|finance note|internal reason/,
  );
  const exported = await db.tx((sql) => exportSupport(sql, "a", afterExpiry));
  assert.equal(exported[0].messages.length, 5);
  assert.doesNotMatch(JSON.stringify(exported), /session|reason|finance note/);
  await db.tx((sql) => eraseSupport(sql, "a", Date.now()));
  await api("admin", "staffTicket", id, undefined, 404);
  for (const table of ["ticket_messages", "ticket_requests"])
    assert.equal(
      (await db.tx((sql) => sql("select * from " + table))).length,
      0,
    );
  assert.doesNotMatch(
    JSON.stringify(await db.tx((sql) => sql("select * from refund_requests"))),
    /finance note|internal reason/,
  );
});
test("ticket cursors are bound to the reader and filter even for identical timestamps", async (t) => {
  const { api } = await fixture(t);
  for (let i = 0; i < 26; i++) await api("a", "createTicket", "", request());
  const first = await api("a", "myTickets");
  const next = "?cursor=" + first.next_cursor;
  const last = await api("a", "myTickets", "", undefined, 200, next);
  assert.equal(
    new Set([...first.items, ...last.items].map((x) => x.id)).size,
    26,
  );
  assert.equal(last.next_cursor, null);
  await api("b", "myTickets", "", undefined, 400, next);
  const desk = await api("support", "ticketDesk");
  await api(
    "support",
    "ticketDesk",
    "",
    undefined,
    400,
    "?state=open&cursor=" + desk.next_cursor,
  );
  await api(
    "admin",
    "ticketDesk",
    "",
    undefined,
    400,
    "?cursor=" + desk.next_cursor,
  );
  const id = desk.items[0].id;
  await api("support", "claimTicket", id, {});
  await api("support", "handleTicket", id, {
    action: "release",
    request_id: uuid(),
  });
  assert.equal((await api("peer", "claimTicket", id, {})).mine, true);
});
