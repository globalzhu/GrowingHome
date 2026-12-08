import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { database, type SQL, type Row } from "../services/api/db";
import { type Context, uuid, day, one } from "../services/api/base";
import { seed, seedSlots } from "../services/api/welfare";
import { aquaticCare, assertAquaticChange } from "../services/api/aquatic-care";
import { fleetSnapshot } from "../services/api/fleet-data";
import { fleetProtection } from "../services/api/fleet-protection";
import { rememberOfflinePlan } from "../services/api/offline-meal";
import { child } from "../services/worker/gateway";
import { packFleet, receiveFleet, verifyFleet } from "../services/worker/fleet";
import { routes, type Op } from "../packages/contracts/registry";
const now = Date.parse("2027-02-01T15:59:00Z"),
  due = now + 60000;
const tank = "calibration",
  slot = "moss-" + day(now) + "-meal-1600";
function ctx(sql: SQL, body: Row = {}, actor = "vet", id = tank) {
  return {
    sql,
    body,
    staff: { actor },
    now,
    params: { id },
    env: { local: true },
  } as unknown as Context;
}
async function act(sql: SQL, op: Op, body: Row = {}, actor = "vet") {
  return (await aquaticCare(op, ctx(sql, body, actor))) as Row;
}
async function scene(sql: SQL, kind = "turtle") {
  await seed(sql, now);
  await sql("update pets set species=$1 where id='moss'", [kind]);
  await sql(
    "insert into fleet_dependencies(gateway_id,power,water,network,controller,equipment,revision,air) values('gw-pond','p1','w1','n1','c1','e1',1,'air-common')",
  );
  await sql(
    "insert into aquatic_tanks values($1,'simulation','Fixture',$2,'pond','fixture','juvenile',4,1)",
    [tank, kind],
  );
  await sql(
    "insert into slots(id,pet,kind,due_ms,day,capacity,grams) values('bare','moss','meal',$1,$2,1,1)",
    [due + 60000, day(now)],
  );
  await sql(
    "insert into feed_products(id,name,species,kind,listed) values('ration','Fixture',$1,'meal',true)",
    [kind],
  );
  await sql(
    "insert into feed_grants(pet,product_id,allowed) values('moss','ration',true)",
  );
  await sql("insert into meal_templates values('diet','Fixture',$1,$2,'[]')", [
    kind,
    JSON.stringify([
      { time: "16:00", grams: 7, product_id: "ration", capacity: 1 },
    ]),
  ]);
  await sql("insert into meal_bindings values('binding','moss','diet',$1)", [
    day(now),
  ]);
  await sql(
    "insert into slots(id,pet,kind,due_ms,day,capacity,grams,product_id,plan_id) values($1,'moss','meal',$2,$3,1,7,'ration','binding')",
    [slot, due, day(now)],
  );
  const desk = async () => (await act(sql, "aquaticCareDesk")).items[0];
  const record = {
    kind,
    revision: 1,
    request_id: uuid(),
    source: "sample A",
    observed_ms: now,
    water_level: "ok",
    leak: "clear",
    sensor_fault: false,
    water_a_c: 23.5,
    water_b_c: 23.6,
    ...(kind === "fish"
      ? { flow: "verified", ammonia_mg_l: 0, nitrite_mg_l: 0 }
      : { air_c: 24, basking_ir_c: 25, uv_index: 1 }),
  };
  const a = await desk();
  const approve = {
    kind,
    revision: 1,
    request_id: uuid(),
    stage: a.stage,
    species: a.species,
    quantity: 4,
    device_id: a.device_id,
    device_revision: a.device_revision,
    gateway_version: a.gateway_version,
    calibration: "fixture calibration",
    calibrated: true,
    ...(kind === "fish"
      ? { amount_mg: 17, time: "16:00" }
      : { binding_id: "binding" }),
  };
  const snap = () => fleetSnapshot(sql, "gw-pond", now);
  const ok = async () =>
    (
      await sql(
        "select s.id from slots s join feeding_slot_access a on a.id=s.id where s.pet='moss' and (a.can_reserve or a.can_dispatch) order by s.id",
      )
    ).map((x) => x.id);
  return { desk, record, approve, ok, snap };
}
test("fish remain manual at exact mg; raw, templated, legacy and stale reinstalled integer grams all fail", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const { desk, record, approve, ok, snap } = await scene(sql, "fish");
    assert.equal((await desk()).status, "inspect");
    await assert.rejects(act(sql, "approveAquaticCare", approve), {
      code: "AQUATIC_NOT_READY",
    });
    await act(sql, "recordAquaticObservation", record, "keeper");
    await assert.rejects(act(sql, "approveAquaticCare", approve, "keeper"), {
      code: "FORBIDDEN",
    });
    await act(sql, "approveAquaticCare", approve);
    await act(sql, "approveAquaticCare", approve);
    assert.equal((await desk()).status, "manual");
    assert.equal((await desk()).menu[0].amount_mg, 17);
    await seedSlots(sql, now);
    assert.deepEqual(await ok(), []);
    const snapshot = await snap();
    assert.deepEqual(snapshot.plan.meals, []);
    assert.deepEqual(snapshot.config.aquatic, { kind: "fish" });
    await rememberOfflinePlan(sql, {
      ...snapshot.plan,
      meals: [
        {
          id: slot,
          day: day(now),
          pet: "moss",
          due_ms: due,
          device_id: "pond-feeder",
          grams: 7,
          preparation: "automatic",
        },
      ],
    });
    assert.deepEqual(await sql("select * from offline_meal_plans"), []);
    await sql(
      "update aquatic_tanks set revision=revision+1,quantity=3 where id=$1",
      [tank],
    );
    assert.equal((await desk()).authorization_id, null);
    assert.ok((await snap()).config.version > snapshot.config.version);
    await assert.rejects(
      act(sql, "approveAquaticCare", { ...approve, request_id: uuid() }),
      { code: "AQUATIC_CHANGED" },
    );
    await sql("update aquatic_tanks set revision=3,quantity=0");
    assert.equal((await desk()).status, "empty");
    assert.deepEqual(await ok(), []);
    assert.equal(
      routes.approveAquaticCare.body.safeParse(approve).success,
      true,
    );
    for (const extra of [
      { grams: 1 },
      { amount_mg: 0.25 },
      { binding_id: "binding" },
      { calibrated: false },
    ])
      assert.equal(
        routes.approveAquaticCare.body.safeParse({ ...approve, ...extra })
          .success,
        false,
      );
  });
});

test("turtle plan requires a calibrated binding, a witnessed stop before a move, and fresh approval after release", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const { desk, record, approve, ok, snap } = await scene(sql);
    assert.deepEqual(await ok(), []);
    await act(sql, "recordAquaticObservation", record);
    for (const patch of [
      { stage: "adult" },
      { species: "other" },
      { device_revision: 2 },
      { quantity: 3 },
      { gateway_version: 100 },
    ])
      await assert.rejects(
        act(sql, "approveAquaticCare", { ...approve, ...patch }),
        { code: "AQUATIC_CHANGED" },
      );
    await act(sql, "approveAquaticCare", approve);
    assert.deepEqual(await ok(), [slot]);
    const snapshot = await snap();
    assert.deepEqual(
      snapshot.plan.meals.map((x) => x.grams),
      [7],
    );
    await rememberOfflinePlan(sql, snapshot.plan);
    await assert.rejects(assertAquaticChange(sql, ["pond"], now), {
      code: "AQUATIC_STOP_REQUIRED",
    });
    await sql(
      "insert into fleet_incidents(id,scope,target,reason,opened_ms,opened_by) values('test','gateway','gw-pond','test',$1,'keeper')",
      [now],
    );
    await sql(
      "insert into fleet_incident_targets(incident,gateway_id,habitat_id,zone_id) values('test','gw-pond','pond','wetland')",
    );
    await sql(
      "update gateways set online=false,ack_version=version,stop_ack_version=version,last_seen_ms=$1 where id='gw-pond'",
      [now],
    );
    await assert.rejects(assertAquaticChange(sql, ["pond"], now), {
      code: "AQUATIC_STOP_REQUIRED",
    });
    await sql("update gateways set online=true where id='gw-pond'");
    await assertAquaticChange(sql, ["pond"], now);
    await sql("update aquatic_tanks set revision=2,habitat_id=null");
    assert.deepEqual(await ok(), []);
    assert.ok((await snap()).config.version > snapshot.config.version);
    assert.equal((await desk()).authorization_id, null);
    assert.equal(
      (await one(sql, "select reason from aquatic_authorizations")).reason,
      "tank-changed",
    );
    await sql("update fleet_incidents set closed_ms=$1", [now]);
    assert.deepEqual((await snap()).plan.meals, []);
  });
});

test("uncertain readings and a feeder change revoke independently; a shared air fault stops just its actual dependency group", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const { desk, record, approve, ok } = await scene(sql);
    await act(sql, "recordAquaticObservation", record);
    await act(sql, "approveAquaticCare", approve);
    assert.deepEqual(await ok(), [slot]);
    await act(sql, "recordAquaticObservation", {
      ...record,
      request_id: uuid(),
      sensor_fault: true,
    });
    assert.deepEqual(await ok(), []);
    assert.equal((await desk()).status, "inspect");
    assert.equal((await desk()).previous.reason, "unsafe-observation");
    await sql(
      "insert into fleet_dependencies(gateway_id,power,water,network,controller,equipment,revision,air) values('gw-meadow','p2','w2','n2','c2','e2',1,'air-common')",
    );
    const report = await fleetProtection("fleetProtection", ctx(sql));
    assert.deepEqual((report as Row).shared, [
      { kind: "air", ref: "air-common", gateways: ["gw-meadow", "gw-pond"] },
    ]);
    await fleetProtection(
      "stopFleetScope",
      ctx(
        sql,
        {
          request_id: uuid(),
          reason: "air supply",
          scope: "air",
          target: "air-common",
        },
        "keeper",
      ),
    );
    assert.deepEqual(
      (
        await sql("select gateway_id from fleet_blocked order by gateway_id")
      ).map((x) => x.gateway_id),
      ["gw-meadow", "gw-pond"],
    );
  });
});

test("an inventoried feeder must be accepted, in date and still the same calibrated asset", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const { record, approve, ok, desk, snap } = await scene(sql);
    await act(sql, "recordAquaticObservation", record);
    const base = {
      device_id: "pond-feeder",
      gateway_id: "gw-pond",
      tank_id: tank,
      state: "accepted",
      reference: "fixture",
      calibration_due: "2027-02-02",
    };
    await sql("insert into equipment_plans values('fixture',1,'{}')");
    await sql("insert into equipment_assets values('fixture','fixture',$1)", [
      JSON.stringify(base),
    ]);
    const change = (patch: Row) =>
      sql("update equipment_assets set data=$1 where id='fixture'", [
        JSON.stringify({ ...base, ...patch }),
      ]);
    for (const patch of [
      { state: "disabled" },
      { state: "installed" },
      { state: "maintenance" },
      { state: "retired" },
      { gateway_id: "other" },
      { tank_id: "other" },
      { calibration_due: null },
      { calibration_due: "2027-02-01" },
      { maintenance_due: "2027-01-31" },
    ]) {
      await change(patch);
      assert.equal((await desk()).status, "equipment");
      await assert.rejects(act(sql, "approveAquaticCare", approve), {
        code: "AQUATIC_EQUIPMENT_REQUIRED",
      });
    }
    await change({});
    await act(sql, "approveAquaticCare", approve);
    assert.deepEqual(await ok(), [slot]);
    const snapshot = await snap();
    assert.equal(
      (snapshot.config.aquatic as Row).valid_until_ms,
      Date.parse("2027-02-02T00:00Z"),
    );
    await sql(
      "insert into slots(id,pet,kind,due_ms,day,capacity,grams,product_id,plan_id) values('moss-2027-02-02-meal-1600','moss','meal',$1,'2027-02-02',1,7,'ration','binding')",
      [due + 86400000],
    );
    assert.deepEqual(await ok(), [slot]);
    await change({ reference: "replaced calibration" });
    assert.deepEqual(await ok(), []);
    assert.deepEqual((await snap()).plan.meals, []);
  });
});

test("device revision rejects unsafe replacement, then invalidates the approved plan after acknowledged deactivation", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const { record, approve, ok, desk, snap } = await scene(sql);
    await act(sql, "recordAquaticObservation", record);
    await act(sql, "approveAquaticCare", approve);
    const prior = await snap();
    await sql("savepoint unsafe_device");
    await assert.rejects(
      sql("update devices set revision=2 where id='pond-feeder'"),
      /AQUATIC_STOP_REQUIRED/,
    );
    await sql("rollback to savepoint unsafe_device");
    await act(
      sql,
      "revokeAquaticCare",
      { authorization_id: approve.request_id, reason: "fixture stop" },
      "keeper",
    );
    await assert.rejects(assertAquaticChange(sql, ["pond"], now), {
      code: "AQUATIC_STOP_REQUIRED",
    });
    await sql(
      "update gateways set online=true,ack_version=version,last_seen_ms=$1 where id='gw-pond'",
      [now],
    );
    await assertAquaticChange(sql, ["pond"], now);
    await sql("update devices set revision=2 where id='pond-feeder'");
    assert.deepEqual(await ok(), []);
    assert.ok((await snap()).config.version > prior.config.version);
    assert.equal((await desk()).device_revision, 2);
    await assert.rejects(
      act(sql, "approveAquaticCare", { ...approve, request_id: uuid() }),
      { code: "AQUATIC_CHANGED" },
    );
    await act(sql, "approveAquaticCare", approve);
    assert.equal((await desk()).authorization_id, null);
  });
});

test("a signed turtle schedule survives a simulator restart, reconciles once, then rejects the stale version", async (t) => {
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "gh-aquatic-")),
    key = uuid();
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const python = ".tools/py312/bin/python",
    env = {
      ...process.env,
      GH_GATEWAY_KEY: key,
      GH_GATEWAY_JOURNAL: join(dir, "journal.sqlite"),
      GH_SITE_ID: "demo",
      GH_GATEWAY_ID: "gw-pond",
    };
  const send = async (
    snapshot: Awaited<ReturnType<typeof fleetSnapshot>>,
    at: number,
  ) => {
    const { config, plan, ...rest } = snapshot;
    const raw = await child(
      python,
      [
        "-B",
        "-c",
        "import sys,json,os;sys.path.insert(0,'edge/gateway');from fleet import process;print(json.dumps(process(json.load(sys.stdin),os.environ['GH_GATEWAY_KEY'],os.environ['GH_GATEWAY_JOURNAL'],'demo','gw-pond',int(sys.argv[1]))))",
        String(at),
      ],
      JSON.stringify({
        ...rest,
        config: packFleet(config, key),
        plan: packFleet(plan, key),
      }),
      env,
      6000,
    );
    return JSON.parse(raw).messages.map((packet: Row) => {
      const result = verifyFleet(packet, key, snapshot, at);
      assert.ok(result);
      return result;
    });
  };
  const offline = async (at: number) =>
    JSON.parse(
      await child(
        python,
        ["-B", "edge/gateway/offline.py"],
        JSON.stringify({ now_ms: at, fault: "none" }),
        env,
        6000,
      ),
    ).results;
  await db.tx(async (sql) => {
    const { record, approve, snap } = await scene(sql);
    await act(sql, "recordAquaticObservation", record);
    await act(sql, "approveAquaticCare", approve);
    const initial = await snap(),
      messages = await send(initial, now);
    assert.ok(messages.length);
    await receiveFleet(sql, initial, messages, now);
    assert.equal(
      (
        await one(
          sql,
          "select aquatic_authorization from offline_meal_plans where slot=$1",
          [slot],
        )
      ).aquatic_authorization,
      approve.request_id,
    );
    const served = [{ command_id: slot, status: "served", units: 1, grams: 7 }];
    assert.deepEqual(await offline(due), served);
    assert.deepEqual(await offline(due + 100), served);
    for (const at of [due + 1000, due + 2000]) {
      const replay = await fleetSnapshot(sql, "gw-pond", at);
      await receiveFleet(sql, replay, await send(replay, at), at);
    }
    assert.deepEqual(
      await sql("select grams from hopper_dispenses where job=$1", [slot]),
      [{ grams: 7 }],
    );
    assert.deepEqual(
      await sql("select units from ledger where job=$1 and kind='served'", [
        slot,
      ]),
      [{ units: 1 }],
    );
    await aquaticCare("revokeAquaticCare", {
      ...ctx(sql, {
        authorization_id: approve.request_id,
        reason: "withdraw fixture",
      }),
      now: due + 2500,
    });
    const stopped = await fleetSnapshot(sql, "gw-pond", due + 3000);
    assert.ok((await send(stopped, due + 3000)).length);
    assert.deepEqual(await send(initial, due + 4000), []);
    assert.deepEqual(await offline(due + 5000), []);
  });
});
