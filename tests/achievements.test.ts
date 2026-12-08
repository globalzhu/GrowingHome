import { wishFixture } from "./wish-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, day, sha } from "../services/api/base";
import { recordGrowth, rotation } from "../services/api/growth";
import { operations } from "../packages/contracts/operations";
import { seed } from "../services/api/welfare";

test("achievement gallery, verified progress, immediate quest badge, permanent unlock thresholds and audited configuration", async (t) => {
  let now = Date.parse("2026-12-07T12:00:00Z");
  const db = await database();
  const fixture = await wishFixture(t);
  const app = await server(
    db,
    {
      now: () => now,
      mediaBase: "",
      local: true,
      staffKeys: { operations: "ops", support: "help", keeper: "keep" },
      evidence: fixture.evidence,
      secret: "achievements",
      mail: async () => {},
      snapshot: async () => "local-image",
    },
    fixture.root,
  );
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const uid = Array.from({ length: 500 }, (_, i) => "qa" + i).find((user) => {
    const tasks = rotation(user, day(now));
    return (
      tasks.includes("pat") &&
      tasks.includes("visit") &&
      tasks.includes("snapshot")
    );
  })!;
  assert.ok(uid);
  await db.tx(async (sql) => {
    for (const id of [uid, "other", "guest", "removed"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [id, id === "guest", now - 50 * DAY],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 60 * DAY],
      );
    }
  });
  let cookie = "",
    csrf = "";
  async function call(
    op: keyof typeof operations,
    id = "",
    body?: object,
    user = uid,
    status = 200,
    key?: string,
  ) {
    const spec = operations[op];
    const r = await fetch(host + spec.path.replace("{id}", id), {
      method: spec.method,
      headers: {
        authorization: "Bearer " + user,
        cookie,
        "x-csrf-token": csrf,
        "content-type": "application/json",
        ...(key ? { "idempotency-key": key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const v = await r.json();
    assert.equal(r.status, status, op + " " + JSON.stringify(v));
    if (op === "staffLogin") {
      cookie = r.headers.get("set-cookie")!.split(";")[0];
      csrf = v.csrf;
    }
    return v;
  }
  const gallery = async (user = uid) =>
    (await call("achievements", "", undefined, user)).items as Array<{
      id: string;
      target: number;
      earned_ms: number | null;
      count: number;
      team: null | { name: string; count: number; target: number };
    }>;
  const entry = async (id: string, user = uid) =>
    (await gallery(user)).find((row) => row.id === id)!;
  const settings = (
    id: string,
    enabled: boolean,
    target: number,
    position: number,
    status = 200,
  ) =>
    call("updateAchievement", id, { enabled, target, position }, uid, status);
  await call("achievements", "", undefined, "invalid", 401);
  assert.equal((await gallery("guest")).length, 8);
  assert.ok(
    (await gallery()).every((a) => a.count === 0 && a.earned_ms == null),
  );
  await call("adopt", "pip", { agreement: true });
  const watch = await call("visitStart", "pip", {});
  now += 29999;
  await call("visitFinish", "pip", watch, uid, 409);
  assert.equal((await entry("ten_hours")).count, 0);
  now++;
  await call("visitFinish", "pip", watch);
  await call("visitFinish", "pip", watch);
  assert.equal((await entry("ten_hours")).count, 30);
  const photo = { camera: "wide", frame: "garden", sticker: "heart" };
  await call("capture", "pip", photo, uid, 200, "same-photo");
  await call("capture", "pip", photo, uid, 200, "same-photo");
  assert.equal((await entry("snapshot_collection")).count, 1);
  for (let i = 0; i < 9; i++)
    await call("pat", "pip", {}, uid, 200, "touch-" + i);
  assert.deepEqual((await entry("team_pats")).team, {
    name: "Pip",
    target: 10000,
    count: 9,
  });
  assert.equal((await entry("all_quests")).count, 2);
  assert.equal((await entry("all_quests")).earned_ms, null);
  await Promise.all(
    [0, 1].map(() => call("pat", "pip", {}, uid, 200, "touch-9")),
  );
  const complete = await entry("all_quests");
  assert.equal(complete.earned_ms, now);
  assert.equal(complete.count, 3);
  const progress = await call("progress");
  assert.ok(progress.badges.includes("all_quests"));
  assert.ok(progress.quests.every((q: any) => !q.claimed));
  assert.equal(progress.hearts, 0);
  await call("claim", "pat", {});
  await call("pat", "pip", {}, uid, 200, "touch-10");
  assert.equal(
    (await call("celebrations")).items.filter((row: any) => row.quests).length,
    1,
  );
  await db.tx(async (sql) => {
    assert.equal(
      (await sql("select * from growth_quest_days where user_id=$1", [uid]))
        .length,
      1,
    );
    assert.equal(
      (
        await sql(
          "select * from notices where user_id=$1 and kind='badge.earned' and ref='all_quests'",
          [uid],
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await sql(
          "select * from growth_badges where user_id=$1 and kind='all_quests'",
          [uid],
        )
      ).length,
      1,
    );
    await sql(
      "insert into bond_events select $1,'pip','visit','view-'||i,2,$2,$3,false from generate_series(1,1198) i",
      [uid, day(now), now],
    );
  });
  assert.equal((await entry("ten_hours")).count, 35970);
  assert.equal((await entry("ten_hours")).earned_ms, null);
  const final = await call("visitStart", "pip", {});
  now += 30000;
  await call("visitFinish", "pip", final);
  assert.equal((await entry("ten_hours")).earned_ms, now);
  assert.equal((await entry("night_owl")).count, 0);
  assert.equal((await entry("care_days")).count, 1);
  assert.ok(
    (await gallery("other")).every(
      (a) => a.earned_ms === null && a.count === 0,
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(await gallery()),
    /user_id|view-1198|same-photo|certificate/,
  );
  await call("staffLogin", "", { role: "support", password: "help" });
  await call("achievementDesk", "", undefined, uid, 403);
  await settings("care_days", true, 1, 11, 403);
  await call("staffLogin", "", { role: "operations", password: "ops" });
  await settings("first_treat", true, 2, 10, 422);
  await settings("all_quests", false, 3, 50, 422);
  await settings("care_days", true, 0, 1, 422);
  await settings("nobody", true, 1, 11, 404);
  await settings("snapshot_collection", false, 1, 1);
  assert.equal(await entry("snapshot_collection"), undefined);
  await settings("snapshot_collection", true, 1, 1);
  const unlocked = await entry("snapshot_collection");
  assert.equal(unlocked.earned_ms, now);
  assert.equal((await gallery())[0].id, "snapshot_collection");
  await settings("snapshot_collection", false, 15, 2);
  assert.deepEqual(await entry("snapshot_collection"), unlocked);
  assert.equal(await entry("snapshot_collection", "other"), undefined);
  await settings("care_days", true, 2, 6);
  const records = (await call("achievementDesk")).items;
  assert.equal(
    records.find((r: any) => r.id === "snapshot_collection").earned_count,
    1,
  );
  assert.equal(
    records.find((r: any) => r.id === "snapshot_collection").target,
    15,
  );
  assert.doesNotMatch(
    JSON.stringify(records),
    /user_id|nickname|email|certificate/,
  );
  await db.tx(async (sql) => {
    const events = await sql(
      "select * from audit where action='updateAchievement'",
    );
    assert.equal(events.length, 4);
    assert.ok(events.every((r) => r.actor === "operations"));
    assert.deepEqual(events.find((r) => r.target === "care_days")?.detail, {
      target: 2,
      enabled: true,
      position: 6,
    });
    await sql(
      "insert into goods values('qa-wish','wish','pip','Blanket',100,2,100,100,'ordered')",
    );
    await sql(
      "insert into retail values('contribution',$1,'qa-wish',1,100,'qa',null,'contributed',$2,null)",
      [uid, now],
    );
  });
  assert.equal(await entry("wish_fulfilled"), undefined);
  await call("fulfilWish", "qa-wish", { state: "arrived" });
  await call("staffLogin", "", { role: "keeper", password: "keep" });
  await call("fulfilWish", "qa-wish", {
    state: "opened",
    video_base64: fixture.video_base64,
  });
  assert.equal(await entry("wish_fulfilled"), undefined);
  await call("staffLogin", "", { role: "operations", password: "ops" });
  const preview = await call("previewWish", "qa-wish");
  const video = await fetch(host + preview.video_url, { headers: { cookie } });
  assert.equal(video.status, 200);
  assert.ok((await video.arrayBuffer()).byteLength > 0);
  await call("reviewWish", "qa-wish", {
    decision: "approved",
    preview_key: preview.preview_key,
  });
  assert.equal(await entry("wish_fulfilled"), undefined);
  assert.equal(
    records.some((v: any) => v.id === "wish_fulfilled"),
    false,
  );
  await settings("wish_fulfilled", true, 1, 40, 404);
  assert.deepEqual(
    await db.tx((sql) =>
      sql("select 1 from growth_badges where kind='wish_fulfilled'"),
    ),
    [],
  );
  await db.tx(async (sql) => {
    const slot = "pip-" + day(now) + "-snack";
    await sql(
      "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values('snack-order','other',$1,'idempotent','paid',100,$2,$2)",
      [slot, now],
    );
    await sql(
      "insert into jobs(id,pet,slot,state,due_ms,created_ms) values('snack-job','pip',$1,'scheduled',$2,$2)",
      [slot, now],
    );
    await sql("insert into job_orders values('snack-job','snack-order')");
    await recordGrowth(sql, "other", "pip", "treat", now, "snack-order");
  });
  assert.equal((await entry("first_treat", "other")).earned_ms, null);
  await db.tx(async (sql) => {
    await sql("update orders set state='served' where id='snack-order'");
    await sql(
      "update jobs set state='served',served_ms=$1 where id='snack-job'",
      [now],
    );
    await sql(
      "insert into ledger values('qa-event','snack-job','served',1,$1)",
      [now],
    );
    await recordGrowth(sql, uid, "pip", "treat", now, "snack-order");
    await recordGrowth(sql, "other", "pip", "treat", now, "snack-order");
    await recordGrowth(sql, "other", "pip", "treat", now, "snack-order");
    assert.equal(
      (await sql("select * from bond_events where kind='treat'")).length,
      0,
    );
  });
  assert.equal((await entry("first_treat", "other")).earned_ms, null);
  const meal = "pip-" + day(now) + "-meal";
  await call("joinMeal", meal, {}, "other");
  now = Date.parse(day(now) + "T18:00:00Z");
  await db.tx(async (sql) => {
    await sql(
      "insert into jobs(id,pet,slot,state,due_ms,created_ms,served_ms) values('free-job','pip',$1,'served',$2,$2,$2)",
      [meal, now],
    );
    await sql(
      "insert into ledger values('free-event','free-job','served',1,$1)",
      [now],
    );
    await recordGrowth(sql, "other", "pip", "treat", now, "free-job");
    await recordGrowth(sql, "other", "pip", "treat", now, "free-job");
    assert.equal(
      (await sql("select 1 from bond_events where kind='treat'")).length,
      1,
    );
  });
  assert.equal((await entry("first_treat", "other")).earned_ms, now);
  now = Date.parse("2026-12-11T04:59:59Z");
  await call("pat", "pip", {}, uid, 200, "night");
  assert.equal((await entry("night_owl")).earned_ms, now);
  assert.equal((await entry("care_days")).earned_ms, now);
  await call("unadopt", "pip");
  now += 9 * DAY;
  assert.deepEqual(await entry("all_quests"), complete);
  assert.deepEqual(await entry("snapshot_collection"), unlocked);
  assert.equal((await entry("team_pats")).team, null);
  assert.equal((await entry("first_treat")).earned_ms, null);
  now += 1000;
  await call("pat", "pip", {}, "other", 200, "not-night");
  assert.equal((await entry("night_owl", "other")).earned_ms, null);
});

test("upgrading unclaimed historical days recovers the third completion time once, without replaying celebrations", async (t) => {
  const db = await database(),
    now = Date.parse("2026-12-07T15:00:00Z");
  t.after(() => db.close());
  const migration = await readFile(
    "services/api/migrations/033_achievements.sql",
    "utf8",
  );
  await db.tx(async (sql) => {
    await seed(sql, now);
    await sql(
      "insert into users(id,nickname,guest,created_ms) values('history','History',false,$1)",
      [now - DAY],
    );
    await sql("delete from achievement_definitions");
    let timestamp = now;
    for (const kind of rotation("history", day(now))) {
      for (let index = 0; index < (kind === "pat" ? 10 : 1); index++) {
        await sql(
          "insert into bond_events values('history','pip',$1,$2,1,$3,$4,false)",
          [kind, "source-" + index, day(now), ++timestamp],
        );
      }
    }
    // Single-query PostgreSQL drivers require the anonymous block to run alone.
    await sql(migration.slice(migration.indexOf("DO $$")));
    await sql(migration.slice(migration.indexOf("DO $$")));
    const rows = await sql(
      "select * from growth_badges where user_id='history' and kind='all_quests'",
    );
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].ts), timestamp);
    assert.equal(
      (await sql("select * from celebrations where user_id='history'")).length,
      0,
    );
    assert.equal(
      (await sql("select * from notices where user_id='history'")).length,
      0,
    );
    await recordGrowth(sql, "history", "pip", "pat", timestamp + 5, "later");
    assert.equal(
      (await sql("select * from growth_quest_days where user_id='history'"))
        .length,
      1,
    );
  });
});
