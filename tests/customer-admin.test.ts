import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign as signAssertion,
} from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { realtime } from "../services/api/realtime";
import { DAY, day, nonce, sha, sign, uuid } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { Worker } from "../services/worker/worker";

const email = "orchard.member@example.test",
  password = "Test-account-71*",
  privateText = "Private case 204";
const origin = "https://localhost";
async function fixture(t: TestContext) {
  const db = await database();
  let now = Date.parse("2026-12-07T12:00:00Z");
  const mails: { subject: string; body: string; to: string }[] = [];
  const roles = {
    admin: nonce(),
    support: nonce(),
    operations: nonce(),
    finance: nonce(),
  };
  const env = {
    now: () => now,
    secret: nonce(),
    local: true,
    staffKeys: roles,
    passkeys: { rpID: "localhost", origin },
    mediaBase: "",
    mail: async (to: string, subject: string, body: string) => {
      mails.push({ to, subject, body });
    },
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl(),
    close = await realtime(app.getHttpServer(), db, env);
  t.after(async () => {
    await close();
    await app.close();
    await db.close();
  });
  const headers: Record<string, Record<string, string>> = {};
  async function call(
    actor: string,
    op: keyof typeof operations,
    body?: object,
    id = "",
    expected = 200,
    query = "",
    extra: Record<string, string> = {},
  ) {
    const route = operations[op];
    const res = await fetch(
      host + route.path.replace("{id}", encodeURIComponent(id)) + query,
      {
        method: route.method,
        headers: {
          "content-type": "application/json",
          "x-device-name": "Test handset",
          ...headers[actor],
          ...extra,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    const v = await res.json();
    assert.equal(res.status, expected, op + " " + JSON.stringify(v.error));
    if (op === "staffLogin")
      headers[actor] = {
        cookie: res.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": v.csrf,
      };
    if (op === "customers" || op === "customerDetail")
      assert.match(res.headers.get("cache-control")!, /no-store/);
    return v;
  }
  async function staff() {
    for (const [role, password] of Object.entries(roles))
      await call(role, "staffLogin", { role, password });
  }
  await staff();
  await call("", "sendCode", { email, purpose: "register" });
  const member = await call("", "register", {
    email,
    password,
    nickname: "Sky Farmer",
    code: mails.at(-1)!.body,
    age: 22,
    terms: true,
  });
  const id = member.user_id as string;
  headers.member = { authorization: "Bearer " + member.access_token };
  const action = (role: string, action: string, status = 200, extra = {}) =>
    call(
      role,
      "customerAction",
      { action, reason: privateText, ...extra },
      id,
      status,
    );
  const detail = () => call("support", "customerDetail", undefined, id);
  async function session(token: string) {
    const ws = new WebSocket(host.replace("http:", "ws:") + "/api/v1/realtime");
    await once(ws, "open");
    const subscribed = once(ws, "message");
    ws.send(JSON.stringify({ op: "subscribe", access_token: token }));
    assert.equal(
      JSON.parse((await subscribed)[0].toString()).type,
      "subscribed",
    );
    return ws;
  }
  return {
    db,
    call,
    member,
    id,
    env,
    action,
    detail,
    staff,
    session,
    mails,
    step: (ms: number) => (now += ms),
  };
}

test("support directory is masked, scoped, paged, audited and limits sensitive actions", async (t) => {
  const { db, call, id, env, action, detail, mails, step } = await fixture(t);
  await db.tx(async (sql) => {
    const now = env.now();
    await sql(
      `insert into users(id,nickname,email,guest,created_ms) select 'other-'||i,'Sky Walker','other'||i||'@example.test',false,$1 from generate_series(1,26) i`,
      [now],
    );
    await sql(
      "insert into users(id,nickname,created_ms) values('guest','Sky Guest',$1)",
      [now],
    );
    await sql(
      "insert into adoptions values($1,'pip',true,'private-certificate',$2)",
      [id, now],
    );
    await sql(
      "insert into bond_events(user_id,pet,kind,ref,points,day,ts) values($1,'pip','visit','sample',4,$2,$3)",
      [id, day(now), now],
    );
    await sql(
      "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values('order-1',$1,$2,'private-idem','paid',150,$3,$3)",
      [id, "pip-" + day(now) + "-meal", now],
    );
    await sql(
      "insert into attempts select 'password',$1,$2 from generate_series(1,3)",
      [sign(env.secret, email), now],
    );
  });
  for (const actor of ["finance", "operations"]) {
    await call(actor, "customers", undefined, "", 403);
    await call(actor, "customerDetail", undefined, id, 403);
    await action(actor, "logout", 403);
  }
  await call("support", "customerDetail", undefined, "guest", 404);
  const search = (q: string, status = 200) =>
    call("support", "customers", undefined, "", status, q);
  for (const q of [id.toUpperCase(), email.toUpperCase(), "farmer"]) {
    const row = await search("?q=" + encodeURIComponent(q));
    assert.equal(row.items.length, 1);
    assert.equal(row.items[0].id, id);
    assert.ok(!JSON.stringify(row).includes(email));
    assert.ok(!("email" in row.items[0]));
  }
  const first = await search("?q=Sky");
  assert.equal(first.items.length, 25);
  const second = await search("?q=Sky&cursor=" + first.next_cursor);
  assert.equal(
    new Set([...first.items, ...second.items].map((u: Row) => u.id)).size,
    27,
  );
  assert.equal(second.next_cursor, null);
  await search("?q=other&cursor=" + first.next_cursor, 400);
  assert.equal((await search("?q=%25")).items.length, 0);
  await search("?q=%00", 400);
  await call("support", "customerNote", { text: "bad\0text" }, id, 422);
  await call("support", "customerNote", { text: privateText }, id);
  await call("support", "customerNote", { text: "Bad" }, id, 403, "", {
    "x-csrf-token": "bad",
  });
  const d = await detail();
  assert.equal(d.email, email);
  assert.deepEqual(
    d.devices.map((s: Row) => s.label),
    ["Test handset"],
  );
  assert.equal(d.orders[0].id, "order-1");
  assert.equal(d.adoptions[0].name, "Pip");
  assert.equal(d.bonds[0].points, 4);
  assert.equal(d.notes[0].text, privateText);
  assert.deepEqual(d.risks, ["password_failures"]);
  assert.doesNotMatch(
    JSON.stringify(d),
    /private-idem|private-certificate|password_hash|access_hash|device_hash|secret_box/,
  );
  await action("support", "ban", 403);
  await action("support", "process_deletion", 403);
  await action("support", "mute", 422, { hours: 0 });
  await action("support", "mute", 200, { hours: 2 });
  assert.equal((await detail()).muted_until, env.now() + 7200000);
  assert.equal(
    (await call("member", "say", { body: "hello" }, "orchard", 403)).error.code,
    "COMMUNITY_MUTED",
  );
  await action("support", "unmute");
  assert.equal((await detail()).muted_until, null);
  step(61000);
  await action("support", "reset");
  assert.equal(mails.at(-1)!.subject, "reset");
  assert.equal(mails.at(-1)!.to, email);
  assert.match(mails.at(-1)!.body, /^\d{6}$/);
  await action("support", "reset", 429);
  const audit = await db.tx((sql) =>
    sql("select * from audit where action like 'customer%'"),
  );
  assert.ok(
    audit.some(
      (a) =>
        a.action === "customerDetail" &&
        a.target === id &&
        a.actor === "support",
    ),
  );
  assert.ok(audit.some((a) => a.action === "customers"));
  for (const secret of [email, privateText, mails.at(-1)!.body])
    assert.ok(!JSON.stringify(audit.map((a) => a.detail)).includes(secret));
});

test("forced sign-out and bans revoke sessions, realtime, factor tickets, trusted devices and prior passkey challenges", async (t) => {
  const { db, call, member, id, action, session, mails, step, env } =
    await fixture(t);
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const jwk = publicKey.export({ format: "jwk" }),
    credential = nonce();
  const key = Buffer.concat([
    Buffer.from("a5010203262001215820", "hex"),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from("225820", "hex"),
    Buffer.from(jwk.y!, "base64url"),
  ]);
  await db.tx(async (sql) => {
    await sql("insert into passkeys values($1,$2,$3,0,'test',$4,null)", [
      credential,
      id,
      key.toString("base64url"),
      env.now(),
    ]);
    await sql(
      "insert into user_factors(user_id,secret_box,active,setup_until) values($1,'private',true,0)",
      [id],
    );
  });
  const passkey = async () => {
    const { request_id, options } = await call("", "passkeyOptions", {});
    const client = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: options.challenge,
        origin,
      }),
    );
    const hash = (v: string | Buffer) =>
      createHash("sha256").update(v).digest();
    const auth = Buffer.concat([
      hash("localhost"),
      Buffer.from([5, 0, 0, 0, 0]),
    ]);
    const signature = signAssertion(
      "sha256",
      Buffer.concat([auth, hash(client)]),
      privateKey,
    );
    return {
      request_id,
      credential: {
        id: credential,
        rawId: credential,
        type: "public-key",
        response: {
          clientDataJSON: client.toString("base64url"),
          authenticatorData: auth.toString("base64url"),
          signature: signature.toString("base64url"),
          userHandle: Buffer.from(id).toString("base64url"),
        },
      },
    };
  };
  const challenge = await call("", "login", { email, password }, "", 401, "", {
    "x-device-token": member.device_token,
  });
  assert.equal(challenge.error.code, "SECOND_FACTOR_REQUIRED");
  const ticket = challenge.error.details.ticket;
  assert.ok(ticket);
  const pending = await passkey();
  step(61000);
  await call("", "sendCode", { email, purpose: "login" });
  const code = mails.at(-1)!.body;
  const ws = await session(member.access_token),
    closed = once(ws, "close", { signal: AbortSignal.timeout(5000) });
  await call("member", "queue", {}, "orchard");
  await action("support", "logout");
  assert.equal((await closed)[0], 1008);
  await call("member", "me", undefined, "", 401);
  await call("", "refresh", { refresh_token: member.refresh_token }, "", 401);
  await call("", "loginCode", { email, code }, "", 401);
  await call("", "factorLogin", { ticket, factor: "012345" }, "", 401);
  await call("", "passkeyLogin", pending, "", 401);
  await db.tx(async (sql) => {
    for (const table of ["known_devices", "factor_challenges", "sessions"])
      assert.equal(
        (await sql("select 1 from " + table + " where user_id=$1", [id]))
          .length,
        0,
      );
    assert.equal(
      (await sql("select state from controls where user_id=$1", [id]))[0].state,
      "ended",
    );
    await sql("delete from user_factors where user_id=$1", [id]);
  });
  step(1);
  const account = await call("", "passkeyLogin", await passkey());
  assert.equal(account.user_id, id);
  const current = await session(account.access_token),
    cut = once(current, "close", { signal: AbortSignal.timeout(5000) });
  await action("admin", "ban");
  assert.equal((await cut)[0], 1008);
  await call("", "refresh", { refresh_token: account.refresh_token }, "", 401);
  assert.equal(
    (await call("", "login", { email, password }, "", 403)).error.code,
    "ACCOUNT_BANNED",
  );
  step(61000);
  await call("", "sendCode", { email, purpose: "login" });
  assert.equal(mails.at(-1)!.subject, "account-help");
  await call("", "passkeyLogin", await passkey(), "", 403);
  await action("support", "unban", 403);
  await action("admin", "unban");
  step(1);
  assert.equal((await call("", "passkeyLogin", await passkey())).user_id, id);
});

test("support review keeps the 14-day withdrawal period; expiry erases only the requested account and its ticket contents", async (t) => {
  const { db, id, call, mails, action, detail, step, staff, env } =
    await fixture(t);
  const original = await call("member", "createTicket", {
    category: "other",
    request_id: uuid(),
    body: "Private support content",
  });
  await call("support", "customerNote", { text: privateText }, id);
  await call("member", "exportMe", {});
  const exported = JSON.parse(mails.at(-1)!.body);
  assert.equal(exported.tickets[0].id, original.id);
  assert.equal(exported.tickets[0].messages[0].body, "Private support content");
  assert.ok(!JSON.stringify(exported).includes(privateText));
  assert.equal(
    (await action("admin", "process_deletion", 409)).error.code,
    "NO_DELETION_REQUEST",
  );
  await call("member", "deletion", { password });
  const until = env.now() + 14 * DAY;
  await action("support", "review_deletion");
  const pending = await detail();
  assert.equal(pending.deletion_ms, until);
  assert.equal(pending.reviewed_ms, env.now());
  assert.equal(
    (await action("admin", "process_deletion", 409)).error.code,
    "DELETION_COOLING_OFF",
  );
  assert.equal(
    (await action("admin", "ban", 409)).error.code,
    "CUSTOMER_STATE_CHANGED",
  );
  await call("member", "undoDeletion", {});
  assert.equal((await detail()).reviewed_ms, null);
  await action("support", "review_deletion", 409);
  await action("admin", "process_deletion", 409);
  step(1000);
  await call("member", "deletion", { password });
  const pendingPage = await call(
    "support",
    "customers",
    undefined,
    "",
    200,
    "?pending=true",
  );
  assert.deepEqual(
    pendingPage.items.map((r: Row) => r.id),
    [id],
  );
  assert.equal(pendingPage.items[0].reviewed_ms, null);
  await action("support", "review_deletion");
  step(14 * DAY - 1);
  await staff();
  await action("admin", "process_deletion", 409);
  step(1);
  await db.tx((sql) =>
    sql(
      "insert into users(id,nickname,guest,created_ms,deletion_ms) values('untouched','Other member',false,0,$1)",
      [env.now()],
    ),
  );
  await action("admin", "process_deletion");
  await call("support", "customerDetail", undefined, id, 404);
  await db.tx(async (sql) => {
    assert.deepEqual(
      await sql("select email,nickname,guest from users where id=$1", [id]),
      [{ email: null, nickname: "Anonymous", guest: true }],
    );
    assert.equal(
      (await sql("select id from users where id='untouched' and not guest"))
        .length,
      1,
    );
    for (const table of [
      "customer_notes",
      "customer_reviews",
      "customer_bans",
      "customer_revocations",
      "passkeys",
      "sessions",
    ])
      assert.equal(
        (await sql("select * from " + table + " where user_id=$1", [id]))
          .length,
        0,
      );
    const [erased] = await sql("select * from tickets where id=$1", [
      original.id,
    ]);
    assert.equal(Number(erased.erased_ms), env.now());
    assert.equal(
      (
        await sql("select * from ticket_messages where ticket_id=$1", [
          original.id,
        ])
      ).length,
      0,
    );
    assert.equal(
      (
        await sql("select * from ticket_requests where ticket_id=$1", [
          original.id,
        ])
      ).length,
      0,
    );
  });
});

test("a ban revokes free participation and support access, and no account renews a legacy card", async (t) => {
  const { db, call, id, action, env } = await fixture(t);
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,adult,guest,created_ms) values('other','Other',true,false,$1)",
      [env.now()],
    );
    for (const user of [id, "other"])
      await sql("insert into cards values($1,$2,'clover','active',$3)", [
        "card-" + user,
        user,
        env.now(),
      ]);
  });
  const ticket = await call("member", "createTicket", {
    category: "other",
    request_id: uuid(),
    body: "Question about care",
  });
  await action("admin", "ban");
  await call("member", "joinMeal", {}, "moss-" + day(env.now()) + "-meal", 401);
  await call(
    "member",
    "ticketReply",
    { request_id: uuid(), body: "Other message" },
    ticket.id,
    401,
  );
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "rejected" }),
    async () => ({ kind: "video", media: {} }),
  );
  await worker.tick();
  await action("admin", "unban");
  await worker.tick();
  await call("member", "joinMeal", {}, "moss-" + day(env.now()) + "-meal", 401);
  await call("member", "subscribe", { pet: "pip", agreement: true }, "", 410);
  await db.tx(async (sql) => {
    assert.equal(
      (await sql("select 1 from cards where state='cancelled'")).length,
      2,
    );
    for (const table of ["orders", "meal_witnesses", "sandbox_transactions"])
      assert.equal((await sql("select 1 from " + table)).length, 0);
  });
});
