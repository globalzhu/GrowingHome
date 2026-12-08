import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { day, one } from "../services/api/base";
import { database, type SQL, type Row } from "../services/api/db";
import { seed, decision } from "../services/api/welfare";
import { fleetSnapshot, type FleetSnapshot } from "../services/api/fleet-data";
import {
  environmentLocked,
  environmentLocks,
} from "../services/api/environment-lock";
import { rememberOfflinePlan } from "../services/api/offline-meal";
import { createJob } from "../services/api/orders";
import {
  dispatchFleet,
  fleetKey,
  packFleet,
  verifyFleet,
  receiveFleet,
} from "../services/worker/fleet";
import { Worker } from "../services/worker/worker";
import { garden } from "./companion-fixture";

const at = Date.parse("2026-12-10T17:57:00Z");
const snapshot = (sql: SQL, now: number) => fleetSnapshot(sql, "gw-pond", now);
const key = fleetKey("local-test-key", "demo", "gw-pond");
const safe = {
  temperature_c: 24,
  humidity_percent: 50,
  low_water: false,
  interlock: false,
  leak: false,
};
function sample(
  seq: number,
  flags: Row = {},
  sensor = "pond-sensor",
  online = true,
) {
  return {
    path: sensor + "/telemetry",
    seq,
    online,
    readings: { ...safe, ...flags },
  };
}
function event(seq: number, kind: string, active = true) {
  return { path: "pond-sensor/event", seq, kind, active };
}
function packet(
  s: FleetSnapshot,
  now: number,
  { path, ...m }: Row,
  secret = key,
) {
  return packFleet(
    {
      topic: "gh/demo/gw-pond/" + path,
      ts_ms: now,
      version: s.config.version,
      ...m,
    },
    secret,
  );
}
async function receive(
  sql: SQL,
  s: FleetSnapshot,
  now: number,
  ...frames: Row[]
) {
  const batch = frames.map((f) => {
    const m = verifyFleet(packet(s, now, f), key, s, now);
    assert.ok(m);
    return m;
  });
  await receiveFleet(sql, s, batch, now);
}

test("only a newer complete signed sample from each affected sensor unlocks the room, across restarts", async (t) => {
  const path = await mkdtemp(join(tmpdir(), "gh-environment-"));
  let db = await database(path);
  t.after(async () => {
    await db.close();
    await rm(path, { recursive: true, force: true });
  });
  let initial = 0;
  await db.tx(async (sql) => {
    await seed(sql, at);
    await sql(
      "insert into devices(id,name,habitat_id,gateway_id,type,capabilities) values('second-sensor','Additional','pond','gw-pond','sensor','[\"env.read\"]')",
    );
    const s = await snapshot(sql, at);
    initial = s.config.version;
    assert.equal(
      verifyFleet(
        packet(s, at, sample(1, { leak: true }), "wrong-key"),
        key,
        s,
        at,
      ),
      null,
    );
    assert.equal(
      verifyFleet(
        packet(s, at, sample(1, { leak: true }, "orchard-sensor")),
        key,
        s,
        at,
      ),
      null,
    );
    assert.equal(
      verifyFleet(
        packet(s, at, sample(1, { leak: true }, "pond-feeder")),
        key,
        s,
        at,
      ),
      null,
    );
    assert.equal(await environmentLocked(sql, "pond"), false);
    await receive(
      sql,
      s,
      at,
      event(1, "interlock"),
      event(2, "leak"),
      sample(1),
      sample(1, { low_water: true }, "second-sensor"),
    );
    assert.equal(await environmentLocked(sql, "orchard"), false);
    assert.equal((await snapshot(sql, at)).config.version, initial + 1);
    assert.deepEqual(await environmentLocks(sql, "pond"), [
      {
        device_id: "pond-sensor",
        gateway_id: "gw-pond",
        habitat_id: "pond",
        at_ms: at,
        leak: true,
        low_water: false,
        interlock: true,
      },
      {
        device_id: "second-sensor",
        gateway_id: "gw-pond",
        habitat_id: "pond",
        at_ms: at,
        leak: false,
        low_water: true,
        interlock: false,
      },
    ]);
    await receive(sql, s, at + 1, sample(2)); // ack for a superseded configuration
    assert.equal((await environmentLocks(sql, "pond")).length, 2);
    // Old installations only have the accepted telemetry in the device cache.
    await sql(
      "update devices set last_seen_ms=$1,readings=$2 where id='orchard-sensor'",
      [at, JSON.stringify({ ...safe, leak: true })],
    );
  });
  await db.close();
  db = await database(path);
  await db.tx(async (sql) => {
    const hold = await snapshot(sql, at);
    assert.equal(await environmentLocked(sql, "orchard"), true);
    assert.equal(
      (await fleetSnapshot(sql, "gw-orchard", at)).config.version,
      2,
    );
    assert.equal(hold.config.version, initial + 1);
    assert.equal(hold.config.maintenance, true);
    assert.deepEqual(hold.plan.meals, []);
    await receive(
      sql,
      hold,
      at + 2,
      { path: "status", seq: 1, online: false },
      sample(2, {}, "pond-sensor", false),
      event(3, "interlock", false),
    );
    assert.equal((await environmentLocks(sql, "pond")).length, 2);
    await receive(sql, hold, at + 3, sample(2), sample(2, {}, "second-sensor")); // first seq replayed
    assert.deepEqual(
      (await environmentLocks(sql, "pond")).map((x) => x.device_id),
      ["pond-sensor"],
    );
    await receive(sql, hold, at + 4, event(4, "low_water"));
    await receive(sql, hold, at + 5, { ...sample(3), ts_ms: at + 3 }); // delayed across topics
    assert.equal((await environmentLocks(sql, "pond"))[0].low_water, true);
    assert.equal((await snapshot(sql, at + 5)).config.version, initial + 1);
    await receive(sql, hold, at + 6, sample(4));
    const open = await snapshot(sql, at + 6);
    assert.equal(open.config.maintenance, false);
    assert.equal(open.config.version, initial + 2);
    assert.ok(open.plan.meals.length);
    await receive(sql, open, at + 7, sample(5));
    assert.equal((await snapshot(sql, at + 7)).config.version, initial + 2);
  });
});

test("an alarm vetoes reservation, offline grants, direct and worker dispatch, and a keeper's manual proof", async (t) => {
  const g = await garden(t);
  const id = "moss-" + day(g.now) + "-meal";
  await g.staff("keeper");
  let attempts = 0;
  await g.db.tx(async (sql) => {
    const first = await snapshot(sql, g.now);
    await receive(sql, first, g.now, event(1, "low_water"));
    const locked = await snapshot(sql, g.now);
    await rememberOfflinePlan(sql, {
      ...first.plan,
      version: locked.config.version,
    });
    assert.deepEqual(await sql("select * from offline_meal_plans"), []);
    const p = await one(sql, "select * from pets where id='moss'");
    const s = await one(sql, "select * from slots where id=$1", [id]);
    const job = await createJob(sql, s, Number(s.due_ms), g.now, []);
    for (const phase of ["dispatch", "reserve"] as const)
      assert.equal(
        await decision(sql, p, s, g.now, "test", phase),
        "ENVIRONMENT_UNSAFE",
      );
    const ack = await dispatchFleet(
      sql,
      {
        ...g.env,
        fleet: async () => {
          attempts++;
          return [];
        },
      },
      { id: job },
      p,
      s,
    );
    assert.equal(ack.cause, "ENVIRONMENT_UNSAFE");
  });
  await g.api("a", "joinMeal", id, {}, 409);
  g.advance(180000);
  const worker = new Worker(
    g.db,
    g.env,
    async (_j, p) => {
      if (p.id === "moss") attempts++;
      return { status: "served", units: 1 };
    },
    async () => ({ kind: "video", media: { landscape: "local.mp4" } }),
  );
  await worker.tick();
  assert.equal(attempts, 0);
  await g.rows("update jobs set state='manual' where id=$1", [id]);
  await g.rows("update pets set fault='offline' where id='moss'");
  g.env.evidence = async () => {
    attempts++;
    return "local.mp4";
  };
  const manual = await g.api(
    "keeper",
    "manualFeed",
    id,
    { verified: true, video_base64: "a".repeat(64) },
    409,
  );
  assert.equal(manual.error.code, "ENVIRONMENT_UNSAFE");
  assert.equal(attempts, 0);
  for (const table of ["manual_proofs", "hopper_dispenses", "ledger"])
    assert.deepEqual(
      await g.rows(
        "select * from " +
          table +
          " where job=$1" +
          (table === "ledger" ? " and kind='served'" : ""),
        [id],
      ),
      [],
    );
  await g.rows(
    "update pets set fault='none',policy=policy||'{\"allow_meal\":false}'::jsonb where id='moss'",
  );
  await g.db.tx(async (sql) => {
    await receive(sql, await snapshot(sql, g.now), g.now, sample(1));
    assert.equal(await environmentLocked(sql, "pond"), false);
    assert.ok(
      (await snapshot(sql, g.now)).plan.meals.length,
      "private daily care continues with witnessing disabled",
    );
  });
  await g.api("keeper", "manualFeed", id, {
    verified: true,
    video_base64: "a".repeat(64),
  });
  assert.equal(attempts, 1);
});

test("the signed pre-departure serving is reconciled once without reviving a retired order or dispatching again", async (t) => {
  const g = await garden(t);
  const id = "moss-" + day(g.now) + "-meal";
  const due = g.now + 180000;
  await g.db.tx(async (sql) => {
    const s = await snapshot(sql, g.now);
    await receive(sql, s, g.now, { path: "status", seq: 1, online: true });
    const slot = await one(sql, "select * from slots where id=$1", [id]);
    await createJob(sql, slot, due, g.now, []);
    await sql(
      "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values('old','a',$1,'old','refunded',150,$2,$2)",
      [id, g.now],
    );
    await sql("insert into job_orders values($1,'old')", [id]);
  });
  g.advance(190000);
  const departed = g.now;
  await g.staff("admin");
  const exit = { confirm_name: "Moss", tribute: "Thank you." };
  const planned = await g.api(
    "admin",
    "departResident",
    "moss",
    { ...exit, reason: "retired" },
    409,
  );
  assert.equal(planned.error.code, "OFFLINE_PLAN_ACTIVE");
  await g.api("admin", "departResident", "moss", { ...exit, reason: "died" });
  g.advance(60000);
  await g.db.tx(async (sql) => {
    const s = await snapshot(sql, g.now);
    const report = (seq: number, served_ms: number) => ({
      path: "pond-feeder/event",
      seq,
      kind: "offline_meal",
      served_ms,
      command_id: id,
      units: 1,
    });
    await receive(
      sql,
      s,
      g.now,
      { path: "status", seq: 2, online: true },
      report(1, departed),
    );
    assert.equal(
      (await one(sql, "select reason from offline_meal_reports")).reason,
      "resident_departed",
    );
    assert.equal(
      (await one(sql, "select state from jobs where id=$1", [id])).state,
      "refunded",
    );
    await receive(sql, s, g.now, report(2, due + 1000), report(3, due + 1000));
    const job = await one(sql, "select * from jobs where id=$1", [id]);
    assert.equal(job.state, "served");
    assert.equal(Number(job.served_ms), due + 1000);
    assert.equal(
      (await one(sql, "select state from orders where id='old'")).state,
      "refunded",
    );
    for (const q of [
      "select * from hopper_dispenses",
      "select * from ledger where kind='served'",
      "select * from offline_meal_reports where reason='served'",
      "select * from device_commands where status='served'",
    ])
      assert.equal((await sql(q)).length, 1);
    for (const table of ["payment_events", "bond_events", "refund_requests"])
      assert.deepEqual(await sql("select * from " + table), []);
  });
  let dispatches = 0;
  const worker = new Worker(
    g.db,
    g.env,
    async (_j, p) => {
      if (p.id === "moss") dispatches++;
      return { status: "served", units: 1 };
    },
    async () => ({ kind: "video", media: { landscape: "local.mp4" } }),
  );
  await worker.tick();
  await worker.tick();
  assert.equal(dispatches, 0);
  assert.equal(
    (await g.rows("select * from hopper_dispenses where job=$1", [id])).length,
    1,
  );
  assert.deepEqual(
    await g.rows("select * from bond_events where pet='moss'"),
    [],
  );
});
