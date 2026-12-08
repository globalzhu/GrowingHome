import { test } from "node:test";
import { Worker } from "../services/worker/worker";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, day, sha } from "../services/api/base";
import { operations } from "../packages/contracts/operations";

test("family circles protect membership, weekly ranking and co-adoption privacy", async (t) => {
  let now = Date.parse("2026-12-10T17:30:00Z");
  const db = await database(),
    staffKeys = { keeper: "ka", operations: "ops", finance: "fa" };
  const app = await server(
    db,
    {
      now: () => now,
      local: true,
      secret: "circle-qa",
      mediaBase: "http://example.test/media",
      staffKeys,
      mail: async () => {},
      evidence: async (job) => "qa/" + job + ".mp4",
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
    for (const id of ["alice", "bob", "carol", "dana", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms,settings) values($1,$1,$2,$3,$4)",
        [id, id === "guest", now, JSON.stringify({ anonymous: id === "bob" })],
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
  const board = (who: string, pet = "pip") =>
    yes(who, "circleLeaderboard", pet);
  const family = (who: string, pet = "pip") => yes(who, "circle", pet);
  const desk = async () =>
    (await yes("", "circleDesk")).items.find(
      (r: { id: string }) => r.id === "pip",
    );

  assert.equal((await call("guest", "circle")).s, 403);
  assert.equal((await call("dana", "circle")).s, 404);
  assert.equal((await call("dana", "circleLeaderboard")).s, 404);
  assert.equal(
    (await call("dana", "circlePrivacy", "pip", { visibility: "off" })).s,
    404,
  );
  assert.equal((await call("dana", "familyMessages")).s, 404);
  assert.equal(
    (await call("dana", "familyMessage", "pip", { body: "Hi!" })).s,
    404,
  );
  await adopt("alice");
  await adopt("alice");
  now += 1000;
  await adopt("bob");
  await adopt("bob", "moss");
  assert.equal((await call("alice", "circle", "moss")).s, 404);
  const joined = await family("alice");
  assert.deepEqual(
    joined.welcomes.map((r: { nickname: string }) => r.nickname),
    ["bob", "alice"],
  );
  assert.deepEqual(
    joined.members.map((r: { mine: boolean }) => r.mine),
    [false, true],
  );
  assert.deepEqual(joined.goal.friends, []);
  await yes("alice", "followUser", "bob", {});
  assert.deepEqual((await family("alice")).goal.friends, [
    { id: "bob", nickname: "bob" },
  ]);
  assert.deepEqual((await family("bob")).goal.friends, [
    { id: "alice", nickname: "alice" },
  ]);
  assert.deepEqual((await yes("alice", "circleFriends")).items[0].pets, [
    "pip",
  ]);
  await yes("bob", "setGardenPrivacy", "", { visible: true });
  assert.deepEqual((await yes("alice", "circleFriends")).items[0].pets, [
    "moss",
    "pip",
  ]);
  await yes("bob", "setGardenPrivacy", "", { visible: false });
  await login("finance");
  assert.equal((await call("", "circleDesk")).s, 403);
  await login("operations");
  assert.equal((await desk()).count, 2);
  assert.equal((await call("", "pinCircle", "pip", { body: "Hello!" })).s, 403);
  await login("keeper");
  assert.equal((await call("", "pinCircle", "pip", { body: "  " })).s, 422);
  await yes("", "pinCircle", "pip", { body: "  Visit the shady corner. " });
  assert.equal(
    (await family("alice")).announcement.body,
    "Visit the shady corner.",
  );
  assert.equal((await family("bob", "moss")).announcement, null);
  await yes("", "clearCircle");
  assert.equal((await family("bob")).announcement, null);

  now += 5000;
  await db.tx(async (sql) => {
    await sql(
      `insert into bond_events values
      ('alice','pip','visit','a',2,$1,$2,true),
      ('alice','pip','treat','a',999999,$1,$2,true),
      ('alice','pip','pat','pre',1,$1,$2,false),
      ('alice','pip','voice','a',3,$1,$2,true),
      ('bob','pip','treat','b',0,$1,$2,true),
      ('bob','moss','visit','other',2,$1,$2,true),
      ('bob','pip','visit','b',2,$1,$3,true),
      ('bob','pip','pat','old',1,'2026-12-06',$4,true)`,
      [day(now), now - 100, now, now - 5 * DAY],
    );
    await sql(
      "insert into awards values('alice',$1,'visit',1),('bob',$1,'visit',1)",
      [day(now)],
    );
  });
  const initial = await board("alice");
  assert.equal(initial.week, "2026-12-07");
  assert.deepEqual(initial.items, [
    {
      rank: 1,
      nickname: "alice",
      score: 3,
      visits: 1,
      interactions: 1,
      treats: 0,
      tasks: 1,
    },
    { rank: 2, nickname: null, score: 1 },
  ]);
  assert.equal((await board("bob", "moss")).items[0].score, 2);
  assert.equal((await board("bob")).visibility, "anonymous");
  assert.deepEqual((await desk()).board, initial.items);
  await yes("bob", "circlePrivacy", "pip", { visibility: "off" });
  assert.equal((await board("alice")).items.length, 1);
  assert.equal((await desk()).board.length, 1);
  assert.equal((await board("bob", "moss")).visibility, "anonymous");
  await yes("bob", "circlePrivacy", "pip", { visibility: "named" });
  assert.equal((await board("alice")).items[1].nickname, "bob");
  const msg = await yes("bob", "familyMessage", "pip", {
    body: "A sunny afternoon!",
  });
  assert.equal(msg.state, "published");
  assert.equal((await yes("alice", "familyMessages")).items[0].id, msg.id);
  await yes("alice", "report", "", {
    post_id: msg.id,
    reason: "Please review",
  });
  await yes("alice", "hideAuthor", msg.id, {});
  for (const who of ["alice", "bob"]) {
    const p = await family(who);
    assert.equal(p.members.length, 1);
    assert.equal(p.welcomes.length, 1);
    assert.equal(p.members[0].id, who);
    assert.deepEqual(p.goal.friends, []);
    assert.equal((await board(who)).items.length, 1);
  }
  assert.deepEqual((await yes("alice", "circleFriends")).items, []);
  assert.deepEqual((await yes("alice", "familyMessages")).items, []);
  await adopt("carol");
  assert.equal((await family("carol")).members.length, 3);
  await yes("bob", "unadopt");
  assert.equal((await call("bob", "circle")).s, 404);
  assert.equal((await call("bob", "circleLeaderboard")).s, 404);
  assert.equal((await family("carol")).members.length, 2);
  assert.equal((await board("carol")).items.length, 1);
  await adopt("bob");
  assert.equal((await family("carol")).welcomes.length, 3);
  const events = await db.tx((sql) =>
    sql("select channel,detail from event_outbox where kind='family.changed'"),
  );
  assert.ok(events.length > 0);
  for (const e of events) {
    assert.match(e.channel, /^user:(alice|bob|carol)$/);
    assert.deepEqual(Object.keys(e.detail), ["pet"]);
  }
  await t.test(
    "operators can plan two weeks without changing welfare or multiplying shared meals",
    async () => {
      const today = await desk();
      assert.equal(today.goal.kind, "pat");
      assert.equal(today.goal.target, 10000);
      assert.equal(today.goal.locked, false);
      assert.equal(today.next_goal.week, "2026-12-14");
      assert.equal(today.next_goal.max_treats, 7);
      const current = { week: today.goal.week, kind: "treat", target: 2 },
        next = { week: today.next_goal.week, kind: "treat", target: 7 };
      assert.equal((await call("", "setCircleGoal", "pip", current)).s, 403);
      await login("operations");
      assert.equal(
        (
          await call("", "setCircleGoal", "pip", {
            ...current,
            week: "2026-12-21",
          })
        ).s,
        422,
      );
      assert.equal(
        (await call("", "setCircleGoal", "pip", { ...current, target: 0 })).s,
        422,
      );
      assert.equal(
        (await call("", "setCircleGoal", "pip", { ...next, target: 8 })).v.error
          .code,
        "GOAL_EXCEEDS_WELFARE_LIMIT",
      );
      await yes("", "setCircleGoal", "pip", next);
      await yes("", "setCircleGoal", "pip", current);
      const resident = await desk();
      assert.equal(resident.goal.target, 2);
      assert.equal(resident.next_goal.target, 7);
      assert.equal((await yes("bob", "familyGoal", "moss")).kind, "pat");
      await yes("alice", "pat", "pip", {});
      assert.equal((await family("alice")).goal.count, 0);
      await yes("", "setCircleGoal", "moss", {
        ...current,
        kind: "pat",
        target: 2,
      });
      await yes("bob", "pat", "moss", {});
      assert.equal(
        (await call("", "setCircleGoal", "moss", { ...current, target: 1 })).s,
        409,
      );
      await yes("bob", "pat", "moss", {});
      assert.equal((await yes("bob", "familyGoal", "moss")).completed, true);
      assert.ok((await yes("bob", "progress")).badges.includes("team_pats"));

      async function queue(job: string, kind: string, users: string[]) {
        await db.tx(async (sql) => {
          const [slot] = await sql(
            "select id from slots where day=$1 and pet='pip' and kind=$2",
            [day(now), kind],
          );
          await sql(
            "insert into jobs(id,pet,slot,state,due_ms,created_ms) values($1,'pip',$2,'manual',$3,$3)",
            [job, slot.id, now],
          );
          for (const who of users) {
            const order = job + "-" + who;
            await sql(
              "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values($1,$2,$3,$1,'paid',150,$4,$4)",
              [order, who, slot.id, now],
            );
            await sql("insert into job_orders values($1,$2)", [job, order]);
          }
        });
      }
      const worker = new Worker(
        db,
        {
          local: true,
          secret: "circle-qa",
          now: () => now,
          mediaBase: "http://example.test/media",
          staffKeys,
          mail: async () => {},
        },
        async () => ({ status: "served", units: 1 }),
        async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
      );
      for (const who of ["alice", "bob"])
        await yes(who, "joinMeal", "pip-" + day(now) + "-meal", {});
      const proof = { video_base64: "A".repeat(64), verified: true };
      await login("keeper");
      now = Date.parse("2026-12-10T18:00:00Z");
      await queue("shared", "meal", ["alice", "bob"]);
      assert.equal((await family("alice")).goal.count, 0);
      await yes("", "manualFeed", "shared", proof);
      await worker.tick();
      const shared = await yes("alice", "familyGoal");
      assert.equal(shared.kind, "treat");
      assert.equal(shared.count, 1);
      assert.equal(shared.completed, false);
      assert.equal((await call("", "manualFeed", "shared", proof)).s, 404);
      await login("operations");
      assert.equal(
        (await call("", "setCircleGoal", "pip", { ...current, target: 1 })).v
          .error.code,
        "GOAL_ALREADY_STARTED",
      );
      await login("keeper");
      await queue("other", "snack", ["dana"]);
      await yes("", "manualFeed", "other", proof);
      assert.equal((await family("carol")).goal.count, 1);
      await queue("snack", "snack", ["alice"]);
      assert.equal(
        (await call("", "manualFeed", "snack", proof)).v.error.code,
        "COOLDOWN",
      );
      assert.equal((await family("alice")).goal.count, 1);
      now += 3000;
      await yes("", "manualFeed", "snack", proof);
      await worker.tick();
      assert.equal((await family("carol")).goal.count, 1);
      assert.equal(
        (await board("alice")).items.find((x: any) => x.nickname === "alice")
          .treats,
        1,
      );
      await yes("alice", "joinMeal", "pip-2026-12-11-meal", {});
      now = Date.parse("2026-12-11T18:00:00Z");
      await worker.tick();
      assert.equal((await family("carol")).goal.completed, true);
      await login("operations");
      assert.equal((await desk()).goal.locked, true);
      for (const member of ["alice", "bob", "carol"]) {
        assert.ok(
          (await yes(member, "progress")).badges.includes("team_treats"),
        );
      }
      assert.ok(
        !(await yes("dana", "progress")).badges.includes("team_treats"),
      );
      const credit = await db.tx((sql) =>
        sql("select job from family_goal_jobs order by job"),
      );
      assert.deepEqual(credit, [
        { job: "pip-2026-12-11-meal" },
        { job: "shared" },
      ]);
    },
  );
  now += 7 * DAY;
  assert.deepEqual(await yes("alice", "familyGoal"), {
    kind: "treat",
    count: 0,
    completed: false,
    target: 7,
    week: "2026-12-14",
  });
  assert.deepEqual((await board("alice")).items, []);
  assert.deepEqual((await family("alice")).welcomes, []);
});
