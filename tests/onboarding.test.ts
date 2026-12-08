import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { recordCelebration } from "../services/api/celebrations";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { Worker } from "../services/worker/worker";
import { DAY, day, nonce } from "../services/api/base";
import { recordGrowth, rotation } from "../services/api/growth";

test("a guest can keep exactly their free observation receipt, bond, and first certificate", async (t) => {
  let now = Date.parse("2026-12-07T17:57:00Z"),
    code = "";
  const db = await database(),
    env = {
      now: () => now,
      local: true,
      secret: nonce(),
      mediaBase: "http://sandbox.test/media",
      staffKeys: {},
      mail: async (_address: string, kind: string, text: string) => {
        if (kind === "register") code = text;
      },
    };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const prefix = (await app.getUrl()) + "/api/v1";
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
  );
  let token = "";
  async function http(path: string, body?: object, status = 200, as = token) {
    const r = await fetch(prefix + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        "idempotency-key": nonce(),
        ...(as ? { authorization: "Bearer " + as } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json();
    assert.equal(r.status, status, path + " " + JSON.stringify(data.error));
    return data;
  }
  const guest = await http("/auth/guest", {}),
    stranger = await http("/auth/guest", {});
  token = guest.access_token;
  const pet = "pip",
    room = "/pets/" + pet;
  await http(room + "/pat", {});
  await http("/welcome/device", { installation: nonce() }, 410);
  await http(room + "/welcome-offer", {}, 410);
  const slot = pet + "-" + day(now) + "-meal",
    feed = "/me/celebrations";
  await http("/orders", { slot_id: slot, sponsored: true }, 410);
  const observe = (id: string) => http("/planned-meals/" + id + "/join", {});
  const firstPlan = await observe(slot);
  assert.equal(firstPlan.joined, true);
  assert.deepEqual(await observe(slot), firstPlan);
  await observe("clover-" + day(now) + "-meal");
  assert.deepEqual((await http(feed)).items, []);
  await worker.tick();
  assert.deepEqual((await http("/me/receipts")).items, []);
  now += 180000;
  await worker.tick();
  await worker.tick();
  const { items: allEvents } = await http(feed);
  assert.equal(allEvents.length, 2);
  const event = allEvents.find((e: any) => e.pet === pet);
  const extra = allEvents.find((e: any) => e.pet === "clover");
  assert.equal(event.level, 2);
  assert.equal(allEvents.filter((e: any) => e.compact).length, 1);
  assert.equal(event.treat, true);
  assert.equal(event.days, 1);
  assert.equal(event.points, 10);
  assert.equal(event.hearts, 0);
  assert.equal(event.pet, pet);
  const served = await observe(slot);
  assert.equal(served.state, "executed");
  assert.ok(served.receipt_id);
  assert.equal(event.receipt_id, served.receipt_id);
  assert.equal(event.order_id, null);
  assert.equal(extra.order_id, null);
  assert.notEqual(event.receipt_id, extra.receipt_id);
  assert.deepEqual(
    (await http(feed, undefined, 200, stranger.access_token)).items,
    [],
  );
  assert.deepEqual(
    (await http("/me/receipts", undefined, 200, stranger.access_token)).items,
    [],
  );
  await http(feed + "/" + extra.id + "/seen", {});
  await t.test(
    "witness celebration requires matching membership, one served unit and the right execution",
    async () => {
      const rollback = Error("restore verified ledger");
      await assert.rejects(
        db.tx(async (sql) => {
          const [job] = await sql("select id from jobs where slot=$1", [slot]);
          const attempt = (who: string, when = now) =>
            recordCelebration(
              sql,
              who,
              pet,
              "treat",
              job.id,
              when,
              10,
              1,
              2,
              false,
            );
          const entries = () =>
            sql(
              "select user_id,order_id from celebrations where witness_job=$1",
              [job.id],
            );
          await sql("delete from celebrations where witness_job=$1", [job.id]);
          await attempt(stranger.user_id);
          await attempt(guest.user_id, now - 1);
          assert.deepEqual(await entries(), []);
          await sql(
            "update ledger set units=2 where kind='served' and job=$1",
            [job.id],
          );
          await attempt(guest.user_id);
          assert.deepEqual(await entries(), []);
          const [ledger] = await sql(
            "delete from ledger where kind='served' and job=$1 returning *",
            [job.id],
          );
          await attempt(guest.user_id);
          assert.deepEqual(await entries(), []);
          await sql("insert into ledger values($1,$2,'served',1,$3)", [
            ledger.id,
            job.id,
            now,
          ]);
          await attempt(guest.user_id);
          await attempt(guest.user_id);
          assert.deepEqual(await entries(), [
            { user_id: guest.user_id, order_id: null },
          ]);
          throw rollback;
        }),
        (e) => e === rollback,
      );
    },
  );
  const seen = feed + "/" + event.id + "/seen";
  await http(seen, {}, 404, stranger.access_token);
  await http(seen, {});
  await http(seen, {});
  assert.deepEqual((await http(feed)).items, []);
  const email = "onboarding@example.test",
    pre = "/auth/register/check-code";
  await http("/auth/email/code", { email, purpose: "register" });
  const wrong = code === "000000" ? "000001" : "000000";
  await http(pre, { email, code: wrong }, 401);
  await http(pre, { email, code });
  assert.equal((await http("/me")).guest, true);
  const profile = {
    email,
    code,
    password: "GuestGarden2026!",
    nickname: "Visitor",
    age: 19,
    terms: true,
  };
  const member = await http("/auth/register", profile);
  assert.equal(member.user_id, guest.user_id);
  token = member.access_token;
  await http("/me", undefined, 401, guest.access_token);
  await http(pre, { email, code }, 401, stranger.access_token);
  assert.equal(
    (await http("/me/receipts")).items.find((r: any) => r.pet === pet).id,
    event.receipt_id,
  );
  const joined = await http(room + "/adopt", { agreement: true });
  assert.ok(joined.certificate);
  const p = await http("/me/progress");
  assert.equal(p.quests.length, 3);
  assert.equal(p.bonds.find((b: any) => b.pet === pet).points, 11);
  assert.equal((await observe(slot)).receipt_id, event.receipt_id);
  assert.deepEqual((await http(feed)).items, []);

  await t.test(
    "same-day repeats collapse and daily tasks celebrate on completion before claims",
    async () => {
      now += 5000;
      await observe(slot);
      await worker.tick();
      assert.deepEqual((await http(feed)).items, []);
      await db.tx(async (sql) => {
        for (const kind of rotation(member.user_id, day(now))) {
          for (let i = 0; i < (kind === "pat" ? 12 : 2); i++) {
            await recordGrowth(sql, member.user_id, pet, kind, now, nonce());
          }
        }
      });
      const events = (await http(feed)).items;
      const done = events.filter((e: any) => e.quests);
      assert.equal(done.length, 1);
      assert.equal(done[0].compact, false);
      const today = await http("/me/progress");
      assert.equal(today.chest_open, false);
      assert.ok(
        today.quests.every((q: any) => q.target === q.count && !q.claimed),
      );
      assert.ok(today.badges.includes("all_quests"));
      assert.equal(today.hearts, 0);
      assert.equal(
        events
          .filter((e: any) => e.level)
          .every((e: any) => e.compact || e.quests),
        true,
      );
      now += DAY - 180000;
      const refreshed = await http(
        "/auth/refresh",
        { refresh_token: member.refresh_token },
        200,
        "",
      );
      token = refreshed.access_token;
      assert.deepEqual((await http(feed)).items, []);
      assert.equal((await observe(slot)).receipt_id, served.receipt_id);
      await observe(pet + "-" + day(now) + "-meal");
      now += 180000;
      await worker.tick();
      await worker.tick();
      const first = (await http(feed)).items;
      assert.equal(first.length, 1);
      assert.equal(first[0].compact, false);
      assert.equal(first[0].days, 2);
    },
  );
  await t.test(
    "email preflight and final registration share one five-attempt limit",
    async () => {
      token = (await http("/auth/guest", {}, 200, "")).access_token;
      const email = "second@example.test";
      await http("/auth/email/code", { email, purpose: "register" });
      const bad = code === "000000" ? "123456" : "000000";
      for (let i = 0; i < 4; i++) await http(pre, { email, code: bad }, 401);
      await http("/auth/register", { ...profile, email, code: bad }, 401);
      assert.equal(
        (await http(pre, { email, code }, 401)).error.code,
        "INVALID_CODE",
      );
      await http("/auth/register", { ...profile, email, code }, 401);
    },
  );
});

test("the witness migration preserves historical order celebrations and is safe to reapply", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = (name: string) =>
    readFileSync(
      new URL("../services/api/migrations/" + name + ".sql", import.meta.url),
      "utf8",
    );
  await db.exec(`create table users(id text primary key); create table pets(id text primary key);
    create table orders(id text primary key); create table jobs(id text primary key);
    insert into users values('old'),('friend'); insert into pets values('pip');
    insert into orders values('historic'); insert into jobs values('one');`);
  await db.exec(migration("034_celebrations"));
  await db.exec(
    "insert into celebrations values ('previous','old','pip','2026-12-01',0,'historic',true,false,null,10,1,0,false,true)",
  );
  await db.exec(migration("070_witness_celebrations"));
  await db.exec(
    "insert into celebrations values ('free','friend','pip','2026-12-02',1,null,true,false,null,10,2,0,false,false,'one')",
  );
  await db.exec(migration("034_celebrations"));
  await db.exec(migration("070_witness_celebrations"));
  assert.deepEqual(
    (
      await db.query(
        "select id,order_id,witness_job,seen from celebrations order by ts",
      )
    ).rows,
    [
      { id: "previous", order_id: "historic", witness_job: null, seen: true },
      { id: "free", order_id: null, witness_job: "one", seen: false },
    ],
  );
  await assert.rejects(
    db.exec("update celebrations set witness_job='one' where id='previous'"),
    /celebration_source/,
  );
  await assert.rejects(
    db.exec("update celebrations set witness_job=null where id='free'"),
    /celebration_source/,
  );
});
