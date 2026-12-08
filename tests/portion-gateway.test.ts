import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { day, one, nonce, type Runtime } from "../services/api/base";
import { database, type SQL, type Row } from "../services/api/db";
import { fleetSnapshot, type FleetSnapshot } from "../services/api/fleet-data";
import { canDispense, recordDispense } from "../services/api/hopper";
import {
  reconcileOfflineMeal,
  rememberOfflinePlan,
} from "../services/api/offline-meal";
import { createJob } from "../services/api/orders";
import { seed, seedSlots } from "../services/api/welfare";
import {
  dispatchFleet,
  packFleet,
  receiveFleet,
  verifyFleet,
} from "../services/worker/fleet";
import { child } from "../services/worker/gateway";
import { Worker } from "../services/worker/worker";

const base = Date.parse("2026-12-01T18:00:00Z"),
  issued = base - 30000,
  at = base + 3 * 60000;
const py = ".tools/py312/bin/python",
  key = nonce(),
  gateway = "gw-pond",
  device = "pond-feeder";
const prefix = "gh/demo/gw-pond/pond-feeder/";
async function data(sql: SQL) {
  await seed(sql, issued);
  await sql("update slots set retired=true where pet='moss'");
  await sql(
    "insert into feed_products values ('daily','Daily','turtle','meal',100,true,1),('treat','Treat','turtle','snack',50,true,1)",
  );
  await sql(
    "insert into feed_grants values ('moss','daily',true,1),('moss','treat',true,1)",
  );
  const meals = [37, 63, 75, 200].map((grams, i) => ({
    time: ["18:00", "18:01", "18:02", "18:15"][i],
    grams,
    product_id: "daily",
    capacity: 3,
    preparation: i === 2 ? "wet" : "automatic",
  }));
  await sql(
    "insert into meal_templates values ('daily-plan','Daily','turtle',$1,$2)",
    [
      JSON.stringify(meals),
      JSON.stringify([{ product_id: "treat", grams: 13 }]),
    ],
  );
  await sql(
    "insert into meal_bindings values('alice','moss','daily-plan',$1)",
    [day(base)],
  );
  await seedSlots(sql, issued, "moss");
  return fleetSnapshot(sql, gateway, issued);
}
function journal(root: string) {
  const env = {
    ...process.env,
    GH_SITE_ID: "demo",
    GH_GATEWAY_ID: gateway,
    GH_GATEWAY_KEY: key,
    GH_GATEWAY_JOURNAL: join(root, "fleet.sqlite"),
  };
  // Run the real signed simulator and its persistent SQLite journal with a
  // fixed clock so the test is also valid during a UTC midnight rollover.
  return {
    async run(s: FleetSnapshot, now: number, cmd?: Row) {
      const { config, plan, ...sensors } = s;
      const request = {
        ...sensors,
        config: packFleet(config, key),
        plan: packFleet(plan, key),
        ...(cmd ? { command: packFleet(cmd, key) } : {}),
      };
      const raw = await child(
        py,
        [
          "-c",
          "import os,sys,json;sys.path.insert(0,'edge/gateway');from fleet import process;print(json.dumps(process(json.load(sys.stdin),os.environ['GH_GATEWAY_KEY'],os.environ['GH_GATEWAY_JOURNAL'],os.environ['GH_SITE_ID'],os.environ['GH_GATEWAY_ID'],int(sys.argv[1]))))",
          String(now),
        ],
        JSON.stringify(request),
        env,
        5000,
      );
      const messages: Row[] = JSON.parse(raw).messages;
      assert.ok(messages.length);
      return messages.map((packet) => {
        const verified = verifyFleet(packet, key, s, now);
        assert.ok(verified);
        return verified;
      });
    },
    async offline(now: number) {
      return JSON.parse(
        await child(
          py,
          ["edge/gateway/offline.py"],
          JSON.stringify({ now_ms: now, fault: "none" }),
          env,
          5000,
        ),
      ).results;
    },
  };
}
test("signed multi-meal cache reconciles each dose once through a grant change without serving the keeper's meal", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gh-portion-")),
    db = await database(),
    sim = journal(root);
  t.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const s = await db.tx(data),
    today = s.plan.meals.filter((m) => m.day === day(base));
  assert.deepEqual(
    today.map((m) => m.grams),
    [37, 63, 75, 200],
  );
  const first = await sim.run(s, issued);
  await db.tx((sql) => receiveFleet(sql, s, first, issued));
  const expected = today.slice(0, 2).map((m) => ({
    command_id: m.id,
    status: "served",
    units: 1,
    grams: m.grams,
  }));
  for (const run of await Promise.all([sim.offline(at), sim.offline(at)]))
    assert.deepEqual(run, expected);
  const newer = await db.tx(async (sql) => {
    await sql("update feed_grants set allowed=false where product_id='daily'");
    await sql("update gateways set version=version+1 where id='gw-pond'");
    return fleetSnapshot(sql, gateway, at + 1);
  });
  assert.deepEqual(newer.plan.meals, []);
  for (const now of [at + 1, at + 2]) {
    const batch = await sim.run(newer, now);
    assert.deepEqual(
      batch.filter((m) => m.kind === "offline_meal").map((m) => m.grams),
      [37, 63],
    );
    await db.tx((sql) => receiveFleet(sql, newer, batch, now));
  }
  assert.deepEqual(await sim.offline(base + 16 * 60000), []);
  await db.tx(async (sql) => {
    assert.deepEqual(
      await sql("select grams from hopper_dispenses order by job"),
      [{ grams: 37 }, { grams: 63 }],
    );
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='moss'"))
        .remaining_g,
      900,
    );
    assert.deepEqual(
      await sql("select units from ledger where kind='served'"),
      [{ units: 1 }, { units: 1 }],
    );
    assert.deepEqual(
      (await sql("select result from device_commands order by id")).map(
        (c) => c.result,
      ),
      [
        { units: 1, grams: 37, offline: true },
        { units: 1, grams: 63, offline: true },
      ],
    );
    assert.equal((await sql("select * from jobs")).length, 2);
    const revoked = today[3]!;
    assert.equal(
      await reconcileOfflineMeal(
        sql,
        device,
        {
          topic: prefix + "event",
          seq: 50,
          version: newer.config.version,
          ts_ms: revoked.due_ms,
          served_ms: revoked.due_ms,
          kind: "offline_meal",
          command_id: revoked.id,
          grams: 200,
          units: 1,
        },
        revoked.due_ms,
      ),
      "rejected",
    );
    assert.equal(
      (
        await one(
          sql,
          "select reason from offline_meal_reports where command_id=$1",
          [revoked.id],
        )
      ).reason,
      "no_authorization",
    );
  });
});

test("the acknowledged dose is immutable and forged, missing, retired or ungranted portions do not settle", async (t) => {
  const db = await database();
  t.after(() => db.close());
  const s = await db.tx(data),
    m = s.plan.meals[0]!,
    other = s.plan.meals[1]!;
  const packet = {
    topic: prefix + "event",
    seq: 1,
    version: s.config.version,
    ts_ms: at,
    served_ms: at,
    kind: "offline_meal",
    command_id: m.id,
    units: 1,
    grams: m.grams,
  };
  await db.tx(async (sql) => {
    await rememberOfflinePlan(sql, {
      ...s.plan,
      meals: [
        { ...m, grams: 38 },
        { ...other, grams: undefined },
      ],
    });
    assert.deepEqual(await sql("select * from offline_meal_plans"), []);
    await rememberOfflinePlan(sql, s.plan);
    for (const grams of [undefined, 38, 201, true, 0])
      assert.notEqual(
        await reconcileOfflineMeal(sql, device, { ...packet, grams }, at),
        "served",
      );
    await sql("update slots set grams=38 where id=$1", [m.id]);
    assert.equal(
      await reconcileOfflineMeal(sql, device, { ...packet, grams: 38 }, at),
      "rejected",
    );
    await sql("update slots set grams=37 where id=$1", [m.id]);
    await sql("update slots set retired=true where id=$1", [other.id]);
    assert.equal(
      await reconcileOfflineMeal(
        sql,
        device,
        { ...packet, command_id: other.id, grams: other.grams },
        at,
      ),
      "rejected",
    );
    assert.deepEqual(await sql("select * from jobs"), []);
  });
  const results = await Promise.all(
    [1, 2, 3].map((seq) =>
      db.tx((sql) => reconcileOfflineMeal(sql, device, { ...packet, seq }, at)),
    ),
  );
  assert.deepEqual(results.sort(), ["duplicate", "duplicate", "served"]);
  await db.tx(async (sql) => {
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='moss'"))
        .remaining_g,
      963,
    );
    assert.equal(
      (await one(sql, "select grams from hopper_dispenses")).grams,
      37,
    );
  });
});

test("only scheduled meals reach the signed gateway and ambiguous ACKs are quarantined", async (t) => {
  const db = await database(),
    root = await mkdtemp(join(tmpdir(), "gh-portion-live-")),
    sim = journal(root);
  t.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const env: Runtime = {
    now: () => at,
    secret: nonce(),
    mail: async () => {},
    staffKeys: {},
    mediaBase: "",
    local: true,
    fleet: async (s, cmd) => sim.run(s, at, cmd),
  };
  await db.tx(async (sql) => {
    await data(sql);
    const pet = await one(sql, "select * from pets where id='moss'");
    const rows = await sql(
      "select * from slots where pet='moss' and day=$1 and not retired and due_ms<=$2 order by due_ms",
      [day(base), base + 60000],
    );
    assert.deepEqual(
      rows.map((s) => s.grams),
      [37, 63],
    );
    for (const s of rows) {
      const id = await createJob(sql, s, at, at, []),
        job = { id };
      assert.equal(await canDispense(sql, id, at), true);
      assert.equal(
        (await dispatchFleet(sql, env, job, pet, { ...s, grams: s.grams + 1 }))
          .status,
        "retry",
      );
      if (s.grams === 63) {
        const bad = {
          ...env,
          fleet: async (snap: FleetSnapshot, cmd?: Row) => {
            assert.equal(cmd!.params.grams, 63);
            return [
              {
                topic: prefix + "ack",
                command_id: id,
                seq: 200,
                version: snap.config.version,
                ts_ms: at,
                status: "served",
                result: { units: 1, grams: 62 },
              },
            ];
          },
        };
        const ack = await dispatchFleet(sql, bad, job, pet, s);
        assert.equal(ack.status, "uncertain");
        assert.equal(ack.cause, "portion-mismatch");
        assert.equal(
          (await dispatchFleet(sql, env, job, pet, s)).status,
          "uncertain",
        );
        continue;
      }
      const ack = await dispatchFleet(sql, env, job, pet, s);
      assert.equal(ack.status, "served");
      assert.equal(ack.grams, s.grams);
      assert.deepEqual(await dispatchFleet(sql, env, job, pet, s), ack);
      await sql("update jobs set state='served' where id=$1", [id]);
      await sql("insert into ledger values($1,$1,'served',1,$2)", [id, at]);
      await recordDispense(sql, id, at);
      await recordDispense(sql, id, at);
    }
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='moss'"))
        .remaining_g,
      963,
    );
    assert.deepEqual(
      await sql("select grams from hopper_dispenses order by grams"),
      [{ grams: 37 }],
    );
  });
});

test("one reconnect settles both already queued meals before the worker can reprocess its stale batch", async (t) => {
  const db = await database(),
    root = await mkdtemp(join(tmpdir(), "gh-portions-batch-")),
    sim = journal(root);
  t.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const s = await db.tx(async (sql) => {
    await data(sql);
    await sql("update slots set retired=true where pet<>'moss'");
    await sql(
      "insert into hoppers(pet,remaining_g) values('moss',100) on conflict(pet) do update set remaining_g=100",
    );
    return fleetSnapshot(sql, gateway, issued);
  });
  const first = await sim.run(s, issued);
  await db.tx((sql) => receiveFleet(sql, s, first, issued));
  assert.equal((await sim.offline(at)).length, 2);
  const sent: string[] = [];
  const env: Runtime = {
    now: () => at + 1,
    secret: nonce(),
    mail: async () => {},
    staffKeys: {},
    mediaBase: "",
    local: true,
    fleet: async (s, cmd) => {
      if (cmd) sent.push(cmd.command_id);
      return sim.run(s, at + 1, cmd);
    },
  };
  const worker = new Worker(
    db,
    env,
    async () => {
      throw Error("unexpected legacy transport");
    },
    async () => ({ kind: "video", media: { landscape: "sim.mp4" } }),
  );
  await worker.tick();
  await worker.tick();
  assert.deepEqual(sent, [s.plan.meals[0]!.id]);
  await db.tx(async (sql) => {
    assert.deepEqual(
      await sql(
        "select j.state,j.cause from jobs j join slots s on s.id=j.slot where j.pet='moss' and s.grams in (37,63) order by j.id",
      ),
      Array(2).fill({ state: "served", cause: "offline-meal" }),
    );
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='moss'"))
        .remaining_g,
      0,
    );
    assert.equal((await sql("select * from hopper_dispenses")).length, 2);
    assert.equal((await sql("select * from receipts")).length, 2);
  });
});

test("late multi-meal evidence keeps a low bin nonnegative, preserves later measurements and never repeats deductions", async (t) => {
  const db = await database();
  t.after(() => db.close());
  const s = await db.tx(async (sql) => {
    const s = await data(sql);
    await rememberOfflinePlan(sql, s.plan);
    await sql(
      "insert into hoppers(pet,remaining_g) values('moss',50) on conflict(pet) do update set remaining_g=50",
    );
    return s;
  });
  const events = s.plan.meals
    .filter((m) => m.day === day(base) && m.preparation === "automatic")
    .map((m, i) => ({
      topic: prefix + "event",
      seq: i + 1,
      version: s.config.version,
      ts_ms: base + 20 * 60000,
      served_ms: m.due_ms + 1000,
      kind: "offline_meal",
      command_id: m.id,
      units: 1,
      grams: m.grams,
    }));
  await db.tx(async (sql) => {
    for (const m of events.slice(0, 2)) {
      assert.equal(
        await reconcileOfflineMeal(sql, device, m, m.ts_ms),
        "served",
      );
      assert.equal(
        await reconcileOfflineMeal(
          sql,
          device,
          { ...m, seq: m.seq + 10 },
          m.ts_ms,
        ),
        "duplicate",
      );
    }
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='moss'"))
        .remaining_g,
      13,
    );
    assert.equal(
      (
        await sql(
          "select * from hopper_refills where pet='moss' and completed_ms is null",
        )
      ).length,
      1,
    );
    await sql(
      "update hoppers set remaining_g=9,stock_source='scale',stock_ms=$1 where pet='moss'",
      [base + 18 * 60000],
    );
    const m = events[2]!;
    assert.equal(await reconcileOfflineMeal(sql, device, m, m.ts_ms), "served");
    assert.equal(
      await reconcileOfflineMeal(sql, device, { ...m, seq: 20 }, m.ts_ms),
      "duplicate",
    );
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='moss'"))
        .remaining_g,
      9,
    );
    assert.deepEqual(
      (
        await sql(
          "select stock from offline_meal_reports where reason='served' order by served_ms",
        )
      ).map((x) => x.stock),
      ["applied", "insufficient", "newer_stock"],
    );
    assert.deepEqual(
      (await sql("select grams from hopper_dispenses order by job")).map(
        (x) => x.grams,
      ),
      [37, 63, 200],
    );
    assert.deepEqual(
      (await sql("select units from ledger where kind='served'")).map(
        (x) => x.units,
      ),
      [1, 1, 1],
    );
  });
});
