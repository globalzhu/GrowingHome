import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, sha, uuid } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { dispatchPolls, pollDeliveryActive } from "../services/api/polls";
import {
  dispatchNotifications,
  stageNotice,
} from "../services/api/notifications";
import { expireAccounts } from "../services/api/auth";

test("family polls stay private, enforce the voting window and preserve results", async (t) => {
  let now = Date.parse("2026-12-10T15:30:00Z");
  const db = await database(),
    staffKeys = { keeper: "keep", operations: "ops", admin: "root" };
  const app = await server(
    db,
    {
      now: () => now,
      local: true,
      secret: "polls",
      mediaBase: "http://example.test/media",
      staffKeys,
      mail: async () => {},
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "dana", "erin", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms,email) values($1,$1,$2,$3,$4)",
        [id, id === "guest", now, id + "@example.test"],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 14 * DAY],
      );
    }
  });
  let cookie = "",
    csrf = "";
  async function call(
    who: string,
    op: keyof typeof operations,
    id = "pip",
    body?: object,
  ) {
    const spec = operations[op],
      r = await fetch(host + spec.path.replace("{id}", id), {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          ...(who ? { authorization: "Bearer " + who } : {}),
          cookie,
          "x-csrf-token": csrf,
        },
        body: body && JSON.stringify(body),
      });
    const v = await r.json();
    if (op === "staffLogin" && r.ok) {
      cookie = r.headers.get("set-cookie")!.split(";")[0];
      csrf = v.csrf;
    }
    return { s: r.status, v };
  }
  async function yes(...args: Parameters<typeof call>) {
    const r = await call(...args);
    assert.equal(r.s, 200, args[1] + " " + JSON.stringify(r.v));
    return r.v;
  }
  const login = (role: keyof typeof staffKeys) =>
    yes("", "staffLogin", "", { role, password: staffKeys[role] });
  const adopt = (who: string, pet = "pip") =>
    yes(who, "adopt", pet, { agreement: true });
  const tick = () => db.tx((sql) => dispatchPolls(sql, now));
  const deliver = () => db.tx((sql) => dispatchNotifications(sql, now));
  const noticeRows = (ref: string) =>
    db.tx((sql) =>
      sql(
        "select n.user_id,n.kind,n.category,n.pet,d.state,d.reason from notices n join notification_deliveries d on d.notice_id=n.id and d.channel='push' where n.ref=$1 order by n.kind,n.user_id",
        [ref],
      ),
    );
  const activity = {
    kind: "naming",
    title: "What should we name the new arrival?",
    options: ["Willow", "Olive", "Birch"],
    request_id: uuid(),
    starts_ms: now + 5000,
    ends_ms: now + 20000,
  };
  assert.equal((await call("", "pollDesk")).s, 401);
  assert.equal((await call("guest", "pollList")).s, 403);
  assert.equal((await call("alice", "pollList")).s, 404);
  await adopt("alice");
  await adopt("bob");
  await adopt("dana", "moss");
  await login("keeper");
  assert.equal((await call("", "pollDesk")).s, 403);
  assert.equal((await call("", "createPoll", "pip", activity)).s, 403);
  await login("operations");
  for (const invalid of [
    { options: ["One"] },
    { options: ["Willow", " Ｗillow "] },
    { options: ["A", "www.example.com"] },
    { kind: "order" },
    { starts_ms: now - 1 },
    { starts_ms: activity.ends_ms },
    { ends_ms: 0 },
  ]) {
    assert.equal(
      (await call("", "createPoll", "pip", { ...activity, ...invalid })).s,
      422,
    );
  }
  const created = await yes("", "createPoll", "pip", activity),
    id = created.id;
  assert.equal(created.status, "upcoming");
  assert.equal((await yes("", "createPoll", "pip", activity)).id, id);
  assert.equal(
    (await call("", "createPoll", "pip", { ...activity, title: "changed" })).s,
    409,
  );
  assert.equal((await yes("alice", "pollList")).items.length, 1);
  assert.deepEqual((await yes("dana", "pollList", "moss")).items, []);
  assert.equal((await call("dana", "pollDetail", id)).s, 404);
  assert.equal((await call("dana", "castVote", id, { choice: 0 })).s, 404);
  assert.equal(
    (await call("alice", "castVote", id, { choice: 0 })).v.error.code,
    "POLL_NOT_OPEN",
  );
  await tick();
  assert.deepEqual(await noticeRows(id), []);
  now = activity.starts_ms;
  await tick();
  await tick();
  const open = await noticeRows(id);
  assert.deepEqual(
    open.map((r) => r.user_id),
    ["alice", "bob"],
  );
  assert.ok(
    open.every(
      (r) =>
        r.pet === "pip" &&
        r.category === "activity" &&
        r.kind === "poll.opened",
    ),
  );
  assert.equal((await call("alice", "castVote", id, { choice: 7 })).s, 422);
  const racing = await Promise.all(
    [0, 1].map((choice) => call("alice", "castVote", id, { choice })),
  );
  assert.deepEqual(racing.map((r) => r.s).sort(), [200, 409]);
  const mine = racing.find((r) => r.s === 200)!.v.mine;
  const retry = await yes("alice", "castVote", id, { choice: mine });
  assert.equal(retry.mine, mine);
  assert.equal(retry.status, "open");
  assert.ok(
    !("total" in retry) &&
      !("winners" in retry) &&
      retry.options.every((o: object) => !("votes" in o)),
  );
  assert.equal((await yes("bob", "pollDetail", id)).mine, null);
  await yes("alice", "unadopt");
  assert.equal((await call("alice", "pollDetail", id)).s, 404);
  assert.equal((await call("alice", "castVote", id, { choice: mine })).s, 404);
  await deliver();
  const sent = await noticeRows(id);
  assert.equal(sent[0].state, "suppressed");
  assert.equal(sent[1].state, "simulated");
  now += 100;
  await adopt("alice");
  assert.equal(
    (await call("alice", "castVote", id, { choice: 2 })).v.error.code,
    "POLL_ALREADY_VOTED",
  );
  await yes("bob", "castVote", id, { choice: 2 });
  await adopt("erin");
  await tick();
  await tick();
  assert.deepEqual(
    (await noticeRows(id)).map((r) => r.user_id),
    ["alice", "bob", "erin"],
  );
  await yes("erin", "unadopt");
  const desk = (await yes("", "pollDesk")).items.find(
    (r: { id: string }) => r.id === "pip",
  );
  assert.equal(desk.polls.length, 1);
  assert.ok(
    !("mine" in desk.polls[0]) && !JSON.stringify(desk).includes("alice"),
  );
  now = activity.ends_ms;
  assert.equal(
    (await call("alice", "castVote", id, { choice: mine })).v.error.code,
    "POLL_ENDED",
  );
  assert.equal((await call("", "cancelPoll", id)).s, 409);
  await tick();
  await tick();
  await deliver();
  const closed = await yes("bob", "pollDetail", id);
  assert.equal(closed.status, "closed");
  assert.equal(closed.total, 2);
  assert.deepEqual(closed.winners, [mine, 2]);
  assert.equal(closed.options[mine].votes, 1);
  assert.ok(!JSON.stringify(closed).includes("alice"));
  assert.deepEqual(
    (await noticeRows(id))
      .filter((x) => x.kind === "poll.closed")
      .map((x) => x.user_id),
    ["alice", "bob"],
  );
  await adopt("dana");
  await tick();
  assert.equal((await noticeRows(id)).length, 5);
  const birthday = await yes("", "createPoll", "pip", {
    title: "生日会布置",
    kind: "birthday",
    options: ["纸花", "彩旗"],
    request_id: uuid(),
    ends_ms: now + 6000,
  });
  assert.equal(birthday.status, "open");
  assert.equal((await noticeRows(birthday.id)).length, 3);
  await login("keeper");
  assert.equal((await call("", "cancelPoll", birthday.id)).s, 403);
  await login("admin");
  await yes("", "cancelPoll", birthday.id);
  await yes("", "cancelPoll", birthday.id);
  assert.equal(
    (await yes("bob", "pollDetail", birthday.id)).status,
    "cancelled",
  );
  assert.equal(
    (await call("alice", "castVote", birthday.id, { choice: 1 })).v.error.code,
    "POLL_CANCELLED",
  );
  assert.equal(
    await db.tx((sql) =>
      pollDeliveryActive(sql, "bob", "poll.opened", birthday.id, now),
    ),
    false,
  );
  await deliver();
  assert.ok(
    (await noticeRows(birthday.id)).every((r) => r.state === "suppressed"),
  );
  const noVotes = await yes("", "createPoll", "pip", {
    title: "生日会的主题色",
    kind: "birthday",
    options: ["浅蓝", "浅绿"],
    request_id: uuid(),
    ends_ms: now + 1000,
  });
  now += 6500;
  await tick();
  assert.deepEqual((await yes("bob", "pollDetail", noVotes.id)).winners, []);
  await t.test(
    "retired wish polls and badges stay outside voting, notifications, unread counts and delivery previews",
    async () => {
      const body = {
        title: "旧心愿投票",
        options: ["垫子", "隧道"],
        kind: "wish",
        request_id: uuid(),
        ends_ms: now + 5000,
      };
      const rejected = await call("", "createPoll", "pip", body);
      assert.equal(rejected.s, 410);
      assert.equal(rejected.v.error.code, "COMPANION_COMMERCE_RETIRED");
      const archived = uuid(),
        legacyNotices: string[] = [uuid(), uuid(), uuid()];
      const before = await yes("bob", "notices");
      const rows = (q: string, a: any[] = []) => db.tx((sql) => sql(q, a));
      assert.deepEqual(await rows("select 1 from polls where kind='wish'"), []);
      await rows(
        "insert into polls(id,pet,kind,title,starts_ms,ends_ms,created_ms,actor,request_id,request_hash) values ($1,'pip','wish','Prior poll',$2,$3,$2,'operations',$4,'archived')",
        [archived, now - 10, body.ends_ms, body.request_id],
      );
      await rows("insert into poll_options values($1,0,'A'),($1,1,'B')", [
        archived,
      ]);
      await rows("insert into poll_votes values($1,'alice',1,$2)", [
        archived,
        now - 1,
      ]);
      await db.tx(async (sql) => {
        for (const [kind, ref] of [
          ["poll.opened", archived],
          ["poll.closed", archived],
          ["badge.earned", "wish_fulfilled"],
        ]) {
          await stageNotice(sql, "bob", kind, ref, now, "pip");
        }
      });
      assert.deepEqual(
        await rows("select 1 from notices where ref in ($1,'wish_fulfilled')", [
          archived,
        ]),
        [],
      );
      for (const [i, kind] of [
        "poll.opened",
        "poll.closed",
        "badge.earned",
      ].entries()) {
        await rows(
          "insert into notices(id,user_id,kind,ref,ts,category,pet,event_key) values($1,'bob',$2,$3,$4,'activity','pip',$3)",
          [legacyNotices[i], kind, i === 2 ? "wish_fulfilled" : archived, now],
        );
        await rows(
          "insert into notification_deliveries(notice_id,channel,state) values($1,'push','pending')",
          [legacyNotices[i]],
        );
      }
      await tick();
      assert.equal((await call("bob", "pollDetail", archived)).s, 410);
      assert.equal((await call("erin", "pollDetail", archived)).s, 404);
      assert.equal(
        (await call("bob", "castVote", archived, { choice: 0 })).s,
        410,
      );
      assert.equal((await call("", "cancelPoll", archived)).s, 410);
      assert.equal(
        await db.tx((sql) =>
          pollDeliveryActive(sql, "bob", "poll.opened", archived, now),
        ),
        false,
      );
      assert.deepEqual(await yes("bob", "notices"), before);
      await deliver();
      const states = await rows(
        "select distinct state from notification_deliveries where notice_id=any($1::text[])",
        [legacyNotices],
      );
      assert.deepEqual(states, [{ state: "suppressed" }]);
      assert.ok(
        (await yes("bob", "notificationDeliveries")).items.every(
          (d: { id: string }) => !legacyNotices.includes(d.id.split("|")[0]),
        ),
      );
      await yes("bob", "noticesReadAll", "", {});
      assert.equal((await yes("bob", "notices")).unread, 0);
      assert.deepEqual(
        await rows(
          "select distinct seen from notices where id=any($1::text[])",
          [legacyNotices],
        ),
        [{ seen: false }],
      );
      now = body.ends_ms;
      await tick();
      await deliver();
      assert.equal(
        await db.tx((sql) =>
          pollDeliveryActive(sql, "bob", "poll.closed", archived, now),
        ),
        false,
      );
      assert.equal((await noticeRows(archived)).length, 2);
      assert.equal((await yes("bob", "notices")).unread, 0);
      for (const data of [
        await yes("bob", "pollList"),
        await yes("", "pollDesk"),
      ])
        assert.ok(!JSON.stringify(data).includes(archived));
      const archive = await yes("bob", "pollDetail", archived);
      assert.deepEqual(archive.winners, [1]);
      assert.equal(archive.total, 1);
      assert.equal(
        (await call("bob", "castVote", archived, { choice: 0 })).s,
        410,
      );
      assert.equal((await call("erin", "pollDetail", archived)).s, 404);
    },
  );
  assert.ok(
    (await noticeRows(birthday.id)).every((r) => r.kind === "poll.opened"),
  );
  const audit = await yes("", "audit");
  assert.ok(
    audit.items.some(
      (r: any) =>
        r.action === "createPoll" &&
        r.actor === "operations" &&
        r.target === "pip" &&
        r.detail.request_id === activity.request_id,
    ),
  );
  assert.ok(
    audit.items.some(
      (r: any) => r.action === "cancelPoll" && r.target === birthday.id,
    ),
  );
  await db.tx(async (sql) => {
    await sql("update users set deletion_ms=$1 where id='alice'", [now + 1000]);
  });
  assert.equal((await call("alice", "pollDetail", id)).s, 404);
  now += 1000;
  await db.tx((sql) => expireAccounts(sql, now));
  assert.equal((await yes("bob", "pollDetail", id)).total, 2);
  const anonymous = await db.tx((sql) =>
    sql("select choice from poll_votes where poll=$1 and user_id is null", [
      id,
    ]),
  );
  assert.deepEqual(anonymous, [{ choice: mine }]);
});
