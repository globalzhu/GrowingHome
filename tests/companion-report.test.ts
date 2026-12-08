import test from "node:test";
import assert from "node:assert/strict";
import { operations } from "../packages/contracts/operations";
import { DAY, day, sha, uuid, type Runtime } from "../services/api/base";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { Worker } from "../services/worker/worker";

test("weekly facts and companion metrics • member scope, return window, provenance and missing evidence", async (t) => {
  const db = await database();
  let now = Date.parse("2027-02-19T17:57:00Z");
  const midnight = Date.parse(day(now) + "T00:00:00Z");
  const env: Runtime = {
    now: () => now,
    secret: uuid(),
    local: true,
    mediaBase: "http://local.invalid/media",
    mail: async () => {},
    staffKeys: {
      admin: uuid(),
      operations: uuid(),
      finance: uuid(),
      keeper: uuid(),
      support: uuid(),
    },
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const host = await app.getUrl();
  const sql = (query: string, ...args: unknown[]) =>
    db.tx((s) => s(query, args));
  const staff = new Map<string, Record<string, string>>();
  async function api(
    who: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    status = 200,
    query = "",
  ) {
    const spec = operations[op];
    const r = await fetch(host + spec.path.replace("{id}", id) + query, {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + who,
        ...staff.get(who),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const v = await r.json();
    assert.equal(r.status, status, op + " " + JSON.stringify(v).slice(0, 280));
    if (op === "staffLogin")
      staff.set(who, {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": v.csrf,
      });
    if (op === "companionWeek" || op === "companionMetrics")
      assert.match(r.headers.get("Cache-Control")!, /no-store/);
    return v;
  }
  for (const [role, password] of Object.entries(env.staffKeys))
    await api(role, "staffLogin", "", { role, password });
  for (const user of ["a", "b", "c", "guest", "old"]) {
    await sql(
      "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
      user,
      user === "guest",
      now - 31 * DAY,
    );
    await sql(
      "insert into sessions values($1,$1,$2,$2,$3,$3)",
      user,
      sha(user),
      now + 2 * DAY,
    );
  }
  const metrics = () => api("operations", "companionMetrics");
  const week = async (who = "a") => {
    const result = await api(who, "companionWeek", "moss");
    const key = (v: Row) => JSON.stringify([v.kind, v.source_id, v.day]);
    assert.deepEqual(
      result.summary.flatMap((l: Row) => l.sources.map(key)).sort(),
      result.items.map(key).sort(),
    );
    for (const line of result.summary) {
      assert.match(line.text, /[一-龥]/);
      assert.match(line.text_en, /[a-zA-Z]/);
      assert.ok(line.sources.length > 0);
    }
    return result;
  };
  const summary = (v: Row, topic: string) =>
    v.summary.find((l: Row) => l.topic === topic);
  const slot = "moss-" + day(now) + "-meal";
  const item = (v: Row, kind: string) =>
    v.items.find((i: Row) => i.kind === kind);
  await t.test(
    "only operations and admin see aggregates, no denominator is manufactured",
    async () => {
      await api("guest", "companionWeek", "moss", undefined, 403);
      await api("none", "companionWeek", "moss", undefined, 401);
      await api("a", "companionMetrics", "", undefined, 401);
      for (const role of ["keeper", "finance", "support"])
        await api(role, "companionMetrics", "", undefined, 403);
      const initial = await metrics();
      assert.deepEqual(initial, await api("admin", "companionMetrics"));
      assert.equal(initial.followed, 0);
      assert.equal(initial.real_executions, null);
      assert.equal(initial.verified_real_receipts, null);
      assert.deepEqual(initial.missing, [
        "follow_cohort",
        "witnessed_meals",
        "field_executions",
      ]);
      assert.deepEqual((await week()).items, []);
      assert.deepEqual((await week()).summary, []);
    },
  );
  await t.test(
    "first follows use seven complete future UTC days and require a return to that same resident",
    async () => {
      for (const [u, age] of [
        ["a", 14],
        ["b", 8],
        ["c", 7],
        ["old", 16],
      ] as const) {
        const at = midnight - age * DAY + 10000;
        await sql(
          "insert into adoptions values($1,'moss',true,$2,$3)",
          u,
          "private-" + u,
          at,
        );
        await sql(
          "insert into adoption_periods(certificate,user_id,pet,started,agreement_version) values($1,$2,'moss',$3,'test')",
          "private-" + u,
          u,
          at,
        );
      }
      const visit = async (u: string, pet: string, at: number) =>
        sql(
          "insert into bond_events(user_id,pet,kind,ref,points,day,ts,was_family) values($1,$2,'visit',$3,1,$4,$5,true)",
          u,
          pet,
          uuid(),
          day(at),
          at,
        );
      await visit("a", "moss", midnight - 7 * DAY + 20000);
      await visit("a", "moss", midnight - 7 * DAY + 30000);
      await visit("b", "moss", midnight - 8 * DAY + 99999);
      await visit("b", "moss", midnight + 1);
      await visit("b", "pip", midnight - 2 * DAY);
      await visit("old", "moss", midnight - 15 * DAY);
      const r = await metrics();
      assert.equal(r.followed, 2);
      assert.equal(r.returned, 1);
      assert.equal(r.cohort_from_day, day(midnight - 14 * DAY));
      assert.equal(r.cohort_to_day, day(midnight - 8 * DAY));
      assert.doesNotMatch(
        JSON.stringify(r),
        /private-|user_id|certificate|buyer/,
      );
    },
  );
  await t.test(
    "the report references the current public diary, private cards and retractable visible measurements",
    async () => {
      await sql(
        "insert into diaries(pet,day,body,published_ms) values('moss',$1,'public text',$2),('moss',$3,'unpublished',null),('moss',$4,'outside',$5)",
        day(now - DAY),
        now - DAY,
        day(now - 2 * DAY),
        day(now - 7 * DAY),
        now - 7 * DAY,
      );
      await sql(
        "insert into diary_photos values('photo-ref','moss',$1,'wide','test-bytes')",
        day(now - DAY),
      );
      await sql(
        "insert into anniversary_cards(id,user_id,pet,certificate,kind,day,source_day,years,created_ms) values('own-card','a','moss','private-a','birthday',$1,'2026-02-19',1,$2)",
        day(now),
        now,
      );
      await sql(
        "insert into resident_milestones values('scale','moss','weigh_in',$1,340,'vet',$1)",
        now - 120000,
      );
      await sql(
        "insert into pet_health_records(id,version,pet,kind,at_ms,grams,note,state,source,recorded_by,recorded_ms,request_id,request_digest) values('hidden',1,'moss','weight',$1,841,'sensitive chart','active','vet','vet',$1,$2,'digest')",
        now - 5000,
        uuid(),
      );
      const mine = await week();
      assert.equal(mine.from_day, day(now - 6 * DAY));
      assert.deepEqual(item(mine, "diary").photo_ids, ["photo-ref"]);
      assert.equal(item(mine, "diary").source_id, day(now - DAY));
      assert.equal(item(mine, "anniversary").source_id, "own-card");
      assert.equal(item(mine, "weigh_in").grams, 340);
      assert.equal(mine.items.length, 3);
      assert.match(summary(mine, "milestone").text_en, /340 g/);
      assert.match(summary(mine, "diary").text, /1 篇附有照片/);
      assert.equal(summary(await week("b"), "anniversary"), undefined);
      assert.doesNotMatch(
        JSON.stringify(mine),
        /private-|test-bytes|sensitive chart|hidden|buyer/,
      );
      assert.equal(item(await week("b"), "anniversary"), undefined);
      await sql(
        "insert into pet_health_records(id,version,pet,kind,at_ms,grams,note,state,source,recorded_by,recorded_ms,request_id,request_digest,reason) values('scale',2,'moss','weight',$1,340,'private','withdrawn','milestone','vet',$2,$3,'digest','correcting')",
        now - 120000,
        now,
        uuid(),
      );
      assert.equal(item(await week(), "weigh_in"), undefined);
      assert.equal(summary(await week(), "milestone"), undefined);
      await sql("delete from diary_photos where id='photo-ref'");
      assert.ok((await week()).missing.includes("diary_photo"));
    },
  );
  await t.test(
    "two participants, one execution and no extra order. A member sees only their own source links",
    async () => {
      for (const u of ["a", "b", "a"]) await api(u, "joinMeal", slot, {});
      assert.equal(item(await week(), "witness").outcome, "joined");
      assert.equal((await metrics()).witnessed_meals, 0);
      const worker = new Worker(
        db,
        env,
        async () => ({ status: "served", units: 1 }),
        async (job) => ({ kind: "video", media: { landscape: job + ".mp4" } }),
      );
      now += 180000;
      await worker.tick();
      await worker.tick();
      const mine = await week();
      const receipt = item(mine, "receipt");
      assert.equal(receipt.source_id, (await api("a", "receipts")).items[0].id);
      assert.equal(receipt.media_kind, "video");
      assert.equal(receipt.provenance, "simulation");
      assert.equal(receipt.outcome, "executed");
      assert.match(summary(mine, "witness").text, /尚未确认进食/);
      assert.equal(summary(mine, "witness").sources.length, 1);
      assert.equal(
        summary(mine, "receipt").sources[0].source_id,
        receipt.source_id,
      );
      assert.equal(summary(await week("c"), "witness"), undefined);
      assert.equal(item(await week("c"), "receipt"), undefined);
      assert.equal(item(await week("c"), "witness"), undefined);
      assert.equal((await sql("select * from orders")).length, 0);
      const monthly = (u: string) =>
        api(u, "monthlyReport", "moss", undefined, 200, "?month=2027-02");
      assert.equal((await monthly("a")).meals, 1);
      assert.equal((await monthly("c")).meals, 0);
      assert.equal(
        item(await api("a", "timeline", "moss"), "first_meal").at_ms,
        now,
      );
      assert.equal(
        item(await api("c", "timeline", "moss"), "first_meal"),
        undefined,
      );
      const ask = (u: string) =>
        api(u, "ask", "moss", { question: "我见证的餐执行了吗？" });
      assert.equal((await ask("a")).sources[0].kind, "my_delivery");
      assert.deepEqual((await ask("c")).sources, []);
      const stats = await metrics();
      assert.equal(stats.witnessed_meals, 1);
      assert.equal(stats.shared_meals, 1);
      assert.equal(stats.witnesses, 2);
      assert.equal(stats.executed_meals, 1);
      assert.equal(stats.simulated_receipts, 1);
      assert.equal(stats.simulated_executions, 1);
      assert.equal(stats.verified_real_receipts, null);
      const [job] = await sql(
        "select job from receipts where id=$1",
        receipt.source_id,
      );
      await sql(
        "insert into meal_observations values($1,'observed','private keeper notes','keeper',$2)",
        job.job,
        now,
      );
      const verified = await week();
      assert.equal(item(verified, "receipt").outcome, "observed");
      assert.match(summary(verified, "witness").text_en, /eating observed/);
      assert.doesNotMatch(JSON.stringify(verified), /private keeper notes/);
    },
  );
  await t.test(
    "missing or mismatched media, a poster and an absent serving never count as verified receipts",
    async () => {
      const [row] = await sql(
        "select r.id,r.job,p.media_ref from receipts r join receipt_provenance p on p.receipt=r.id join jobs j on j.id=r.job where j.slot=$1",
        slot,
      );
      await sql(
        "update receipt_provenance set media_ref='different.mp4' where receipt=$1",
        row.id,
      );
      assert.equal(item(await week(), "receipt").media_kind, "missing");
      assert.match(summary(await week(), "receipt").text, /缺少可核对的影像/);
      assert.equal((await metrics()).missing_receipts, 1);
      await sql(
        "update receipts set kind='snapshot',media=$1 where id=$2",
        JSON.stringify({ image: "poster-moss.png" }),
        row.id,
      );
      await sql(
        "update receipt_provenance set media_ref='poster-moss.png' where receipt=$1",
        row.id,
      );
      assert.equal((await metrics()).simulated_receipts, 0);
      await sql(
        "update receipts set kind='video',media=$1 where id=$2",
        JSON.stringify({ landscape: row.media_ref }),
        row.id,
      );
      await sql(
        "update receipt_provenance set source='field',media_ref=$1 where receipt=$2",
        row.media_ref,
        row.id,
      );
      assert.equal((await metrics()).unknown_receipts, 1);
      await sql(
        "update meal_execution_provenance set source='field' where job=$1",
        row.job,
      );
      assert.equal((await metrics()).real_executions, null);
      // This isolated fixture exercises the non-simulator projection only.
      // It is not operational evidence and no external device is contacted.
      env.local = false;
      try {
        assert.equal((await metrics()).real_executions, 1);
        // Relabeling a simulator row does not create a signed field video.
        assert.equal((await metrics()).verified_real_receipts, 0);
        assert.equal(item(await week(), "receipt").provenance, "unknown");
        await sql("delete from receipt_provenance where receipt=$1", row.id);
        const degraded = await metrics();
        assert.equal(degraded.real_executions, 1);
        assert.equal(degraded.verified_real_receipts, 0);
        assert.ok((await week()).missing.includes("receipt_media"));
      } finally {
        env.local = true;
      }
      await sql("delete from meal_execution_provenance where job=$1", row.job);
      assert.equal((await metrics()).unknown_executions, 1);
      await sql("delete from ledger where job=$1 and kind='served'", row.job);
      assert.equal((await metrics()).executed_meals, 0);
      const unknown = await week();
      assert.equal(item(unknown, "receipt"), undefined);
      assert.equal(item(unknown, "witness").outcome, "unknown");
      assert.match(summary(unknown, "witness").text, /无法确认/);
      assert.equal(summary(unknown, "receipt"), undefined);
    },
  );
});
