import assert from "node:assert/strict";
import test from "node:test";
import { DAY, day, one } from "../services/api/base";
import { database, type SQL, type Row } from "../services/api/db";
import { fleetSnapshot } from "../services/api/fleet-data";
import {
  reconcileOfflineMeal,
  rememberOfflinePlan,
} from "../services/api/offline-meal";
import { seed } from "../services/api/welfare";
import { createJob } from "../services/api/orders";
import { Worker } from "../services/worker/worker";

const at = Date.parse("2026-12-01T18:00:00Z"),
  issued = at - 3600000,
  later = at + 8 * 3600000;
const rooms: Record<string, string> = {
  pip: "orchard",
  moss: "pond",
  clover: "meadow",
};
const slot = (pet: string) => pet + "-" + day(at) + "-meal";
function event(pet: string, ts = later, fields: Row = {}) {
  const home = rooms[pet];
  return {
    topic: "gh/demo/gw-" + home + "/" + home + "-feeder/event",
    seq: 10,
    version: 1,
    ts_ms: ts,
    kind: "offline_meal",
    command_id: slot(pet),
    served_ms: at + 6000,
    units: 1,
    ...fields,
  };
}
async function plan(sql: SQL, pet: string) {
  const { plan } = await fleetSnapshot(sql, "gw-" + rooms[pet], issued);
  await rememberOfflinePlan(sql, plan);
}
const report = (sql: SQL, pet: string, fields: Row = {}) =>
  reconcileOfflineMeal(
    sql,
    rooms[pet] + "-feeder",
    event(pet, later, fields),
    later,
  );

test("a delayed meal report credits only free witnesses on the service day once and enters the normal receipt queue", async (t) => {
  const db = await database();
  t.after(() => db.close());
  const id = slot("pip");
  await db.tx(async (sql) => {
    await seed(sql, issued);
    await plan(sql, "pip");
    await plan(sql, "pip");
    for (const buyer of ["first", "second", "withdrawn"]) {
      await sql(
        "insert into users(id,nickname,adult,guest,created_ms) values($1,$1,true,false,$2)",
        [buyer, issued],
      );
      await sql(
        `insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until)
        values($1,$1,$2,$1,$3,150,$4,$4)`,
        [buyer, id, buyer === "withdrawn" ? "refunded" : "paid", issued],
      );
    }
    await sql(
      "insert into meal_witnesses(slot,user_id,joined_ms) values($1,'first',$2)",
      [id, issued],
    );
    await sql("update gateways set version=version+1 where id='gw-orchard'");
  });
  const results = await Promise.all(
    [11, 12, 13].map((seq) =>
      db.tx((sql) => report(sql, "pip", { version: 2, seq })),
    ),
  );
  assert.deepEqual(results.sort(), ["duplicate", "duplicate", "served"]);
  await db.tx(async (sql) => {
    const job = await one(sql, "select * from jobs where id=$1", [id]);
    assert.equal(job.state, "served");
    assert.equal(job.cause, "offline-meal");
    assert.equal(Number(job.served_ms), at + 6000);
    assert.deepEqual(
      await sql("select kind,units from ledger where job=$1 order by kind", [
        id,
      ]),
      [
        { kind: "allocated", units: 1 },
        { kind: "served", units: 1 },
      ],
    );
    assert.deepEqual(await sql("select id,state from orders order by id"), [
      { id: "first", state: "served" },
      { id: "second", state: "served" },
      { id: "withdrawn", state: "refunded" },
    ]);
    assert.deepEqual(
      await sql("select 1 from bond_events where kind='treat'"),
      [],
    );
    assert.deepEqual(
      await sql("select remaining_g,version from hoppers where pet='pip'"),
      [{ remaining_g: 980, version: 1 }],
    );
    assert.equal(
      (await sql("select * from hopper_dispenses where job=$1", [id])).length,
      1,
    );
    const audit = await sql(
      "select detail from audit where action='offline_meal.served'",
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].detail.cross_day, true);
    assert.equal(audit[0].detail.late, true);
    assert.equal(
      await report(sql, "pip", { served_ms: at + 7000 }),
      "rejected",
    );
    assert.equal((await sql("select * from receipts")).length, 0);
  });
  const env = {
    now: () => later,
    local: true,
    secret: "test",
    staffKeys: {},
    mediaBase: "",
    mail: async () => {},
  };
  const calls: string[] = [];
  const worker = new Worker(
    db,
    env,
    async (job) => {
      calls.push(job.id);
      return { status: "rejected" };
    },
    async (_job, names) => ({
      kind: "video",
      media: { portrait: names.sort().join("-") + ".mp4" },
    }),
  );
  await worker.tick();
  await worker.tick();
  assert.deepEqual(calls, []);
  await db.tx(async (sql) => {
    const receipts = await sql("select job,media,sponsors from receipts");
    assert.deepEqual(receipts, [
      {
        job: id,
        media: { portrait: "GrowingHome.mp4" },
        sponsors: ["GrowingHome"],
      },
    ]);
    assert.deepEqual(
      await sql("select user_id from notices where kind='receipt.ready'"),
      [{ user_id: "first" }],
    );
    assert.deepEqual(
      await sql("select user_id,day from bond_events where kind='treat'"),
      [{ user_id: "first", day: day(at) }],
    );
  });
});

test("reports require matching authorization, serving window, binding and an unsettled automatic meal", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await seed(sql, issued);
    assert.equal(await report(sql, "pip"), "rejected");
    await plan(sql, "pip");
    for (const fields of [
      { units: 2 },
      { served_ms: at - 1 },
      { served_ms: at + 1800000 },
      { ts_ms: later + 2001, served_ms: at + 6001 },
      { version: 99 },
      { topic: event("moss").topic, served_ms: at + 6002 },
      { command_id: slot("moss") },
      { command_id: slot("pip").replace("meal", "snack") },
    ])
      assert.equal(await report(sql, "pip", fields), "rejected");
    assert.equal(
      await reconcileOfflineMeal(sql, "orchard-sensor", event("pip"), later),
      "rejected",
    );
    assert.equal(
      await reconcileOfflineMeal(
        sql,
        "orchard-feeder",
        event("pip"),
        at + 6000 + 3 * DAY,
      ),
      "rejected",
    );
    await sql(
      "insert into meal_preparations(slot,preparation,updated_ms,actor) values($1,'wet',$2,'vet')",
      [slot("pip"), issued + 1000],
    );
    assert.equal(await report(sql, "pip"), "rejected");
    assert.equal((await sql("select * from jobs")).length, 0);
    for (const pet of ["moss", "clover"]) {
      await plan(sql, pet);
      const s = await one(sql, "select * from slots where id=$1", [slot(pet)]);
      await createJob(sql, s, at, at - 120000, []);
    }
    await sql("update jobs set state='refunded' where pet='moss'");
    await sql(
      "update jobs set state='served',served_ms=$1 where pet='clover'",
      [at],
    );
    assert.equal(await report(sql, "moss"), "rejected");
    assert.equal(await report(sql, "clover"), "rejected");
    await sql("insert into manual_proofs values($1,'keeper.mp4',$2)", [
      slot("clover"),
      at,
    ]);
    assert.equal(await report(sql, "clover"), "rejected");
    assert.equal(await report(sql, "clover", { seq: 11 }), "duplicate");
    assert.equal(
      (await sql("select * from ledger where kind='served'")).length,
      0,
    );
    assert.equal((await sql("select * from hopper_dispenses")).length, 0);
    const reasons = (await sql("select reason from offline_meal_reports")).map(
      (r) => r.reason,
    );
    for (const key of [
      "no_authorization",
      "wrong_binding",
      "outside_meal_window",
      "invalid_time",
      "invalid_event",
      "manual_meal",
      "already_refunded",
      "already_served",
    ])
      assert.ok(reasons.includes(key), key);
  });
});

test("automatic fallback reconciles without overwriting a refill, newer scale reading or insufficient stock", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await seed(sql, issued);
    for (const [pet, source, grams] of [
      ["pip", "refill", 880],
      ["clover", "scale", 722],
      ["moss", "estimate", 9],
    ] as const) {
      await plan(sql, pet);
      const s = await one(sql, "select * from slots where id=$1", [slot(pet)]);
      await createJob(sql, s, at, at - 120000, []);
      await sql(
        "update jobs set state='manual',cause='transport-timeout' where id=$1",
        [slot(pet)],
      );
      await sql(
        "insert into hoppers(pet,remaining_g,stock_source,stock_ms) values($1,$2,$3,$4)",
        [pet, grams, source, at + 45000],
      );
      assert.equal(await report(sql, pet), "served");
      assert.equal(await report(sql, pet, { seq: 11 }), "duplicate");
      const h = await one(sql, "select * from hoppers where pet=$1", [pet]);
      assert.equal(h.remaining_g, grams);
      assert.equal(h.stock_source, source);
      assert.equal(h.version, 0);
      const r = await one(
        sql,
        "select * from offline_meal_reports where command_id=$1",
        [slot(pet)],
      );
      assert.equal(r.stock, grams < 20 ? "insufficient" : "newer_stock");
    }
    assert.equal(
      (await sql("select * from jobs where state='served'")).length,
      3,
    );
    assert.equal((await sql("select * from hopper_dispenses")).length, 3);
    assert.equal(
      (await sql("select * from ledger where kind='served'")).length,
      3,
    );
    assert.deepEqual(await sql("select pet from hopper_refills"), [
      { pet: "moss" },
    ]);
  });
});
