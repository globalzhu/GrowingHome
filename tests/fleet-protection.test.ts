import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { nonce, uuid, day, type Runtime } from "../services/api/base";
import { fleetSnapshot, type FleetTransport } from "../services/api/fleet-data";
import {
  dispatchFleet,
  localFleet,
  refreshFleet,
  packFleet,
  verifyFleet,
  receiveFleet,
} from "../services/worker/fleet";
import { operations } from "../packages/contracts/operations";

async function fixture(t: test.TestContext, real = false) {
  const dir = await mkdtemp(join(tmpdir(), "gh-isolation-")),
    db = await database();
  let now = Date.parse("2026-12-08T17:57:00Z");
  const key = nonce(),
    faults = new Map<string, string>();
  const requests: Row[] = [];
  let seq = 0;
  const clock = () => (real ? Date.now() : now);
  const fleet: FleetTransport = async (s, cmd) => {
    const g = s.config,
      prefix = "gh/" + g.site_id + "/" + g.gateway_id + "/",
      fault = faults.get(g.gateway_id);
    requests.push({
      gateway: g.gateway_id,
      version: g.version,
      cmd: cmd?.capability,
      at: clock(),
    });
    if (fault === "offline") throw Error("partition");
    const data: Row[] = [];
    const emit = (suffix: string, extra: Row) => {
      const body = {
        topic: prefix + suffix,
        seq: ++seq,
        ts_ms: clock(),
        version: g.version,
        ...extra,
      };
      const m = verifyFleet(packFleet(body, key), key, s, clock());
      assert.ok(m, JSON.stringify(body));
      data.push(m);
    };
    if (fault === "silent") return [];
    emit("status", { online: true });
    const readings = {
      leak: fault === "leak",
      interlock: false,
      low_water: false,
      temperature_c: 24,
      humidity_percent: 54,
    };
    for (const d of g.devices) {
      if (d.type === "sensor" && fault === "no-sensor") continue;
      emit(d.id + "/telemetry", {
        online: true,
        readings:
          d.type === "sensor"
            ? readings
            : d.type === "camera"
              ? { stream_online: true }
              : d.type === "feeder"
                ? { remaining_g: 800, capacity_g: 1000 }
                : {},
      });
    }
    if (cmd && fault !== "no-ack")
      emit(cmd.topic.slice(prefix.length, -3) + "ack", {
        command_id: cmd.command_id,
        status: "ok",
        result: readings,
      });
    return data;
  };
  const staffKeys = {
    admin: nonce(),
    keeper: nonce(),
    operations: nonce(),
    finance: nonce(),
    vet: nonce(),
  };
  const env: Runtime = {
    local: true,
    now: clock,
    staffKeys,
    mediaBase: "",
    secret: nonce(),
    mail: async () => {},
    fleet: real ? localFleet(".tools/py312/bin/python", dir, key) : fleet,
  };
  const app = await server(db, env, dir);
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const auth = new Map<string, Row>();
  async function call(
    op: keyof typeof operations,
    id = "",
    body?: Row,
    status = 200,
    role = "admin",
  ) {
    const spec = operations[op];
    const r = await fetch(
      (await app.getUrl()) + spec.path.replace("{id}", id),
      {
        method: spec.method,
        headers: { "content-type": "application/json", ...auth.get(role) },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const result = await r.json();
    assert.equal(
      r.status,
      status,
      op + " " + JSON.stringify(result).slice(0, 300),
    );
    if (op === "staffLogin")
      auth.set(role, {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": result.csrf,
      });
    return result;
  }
  for (const [role, password] of Object.entries(staffKeys))
    await call("staffLogin", "", { role, password }, 200, role);
  const rows = (q: string, a: any[] = []) => db.tx((sql) => sql(q, a));
  const desk = () => call("fleetProtection");
  const find = async (id: string) =>
    (await desk()).items.find((g: Row) => g.id === id);
  const mapping = (g: string) => ({
    network: "net-" + g,
    power: "power-" + g,
    controller: "ctl-" + g,
    equipment: "equip-" + g,
    air: "air-" + g,
    water: g === "gw-orchard" ? "private-line" : "main-loop",
    revision: 0,
  });
  const mapAll = async () => {
    for (const g of (await desk()).items)
      await call("setFleetDependencies", g.id, mapping(g.id));
  };
  const tick = () => refreshFleet(db, env);
  const snapshot = (id: string) =>
    db.tx((sql) => fleetSnapshot(sql, id, clock()));
  return {
    call,
    tick,
    desk,
    db,
    env,
    find,
    mapAll,
    mapping,
    requests,
    rows,
    faults,
    snapshot,
    clock,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("an actual signed gateway acknowledges a stop; an offline neighbour cannot be silently recovered", async (t) => {
  const { call, find, mapAll, mapping, desk, rows, tick, snapshot } =
    await fixture(t, true);
  await call("fleetProtection", "", undefined, 403, "finance");
  await call(
    "setFleetDependencies",
    "gw-pond",
    mapping("gw-pond"),
    403,
    "keeper",
  );
  assert.ok((await desk()).items.every((g: Row) => !g.dependencies));
  await mapAll();
  await call("setFleetDependencies", "gw-pond", mapping("gw-pond"), 409);
  assert.deepEqual((await desk()).shared, [
    { kind: "water", ref: "main-loop", gateways: ["gw-meadow", "gw-pond"] },
  ]);
  await tick();
  await rows("update pets set fault='offline' where habitat='pond'");
  const action = {
    scope: "water",
    target: "main-loop",
    reason: "共享管线巡查",
    request_id: uuid(),
  };
  await call("stopFleetScope", "", action, 200, "keeper");
  await call("stopFleetScope", "", action, 200, "keeper");
  await call(
    "stopFleetScope",
    "",
    { ...action, target: "private-line" },
    409,
    "keeper",
  );
  const [incident] = (await desk()).incidents;
  assert.deepEqual(incident.open_zones, ["garden", "wetland"]);
  assert.deepEqual(incident.gateways, ["gw-meadow", "gw-pond"]);
  assert.equal((await desk()).incidents.length, 1);
  assert.equal((await find("gw-pond")).stop_ack, false);
  assert.equal((await snapshot("gw-pond")).config.maintenance, true);
  assert.equal((await snapshot("gw-pond")).plan.meals.length, 0);
  assert.ok((await snapshot("gw-orchard")).plan.meals.length > 0);
  assert.equal(
    (
      await rows(
        "select 1 from fleet_alerts a join fleet_duty_reminders d on d.alert_id=a.id where a.kind='protection_stop' and a.closed_ms is null",
      )
    ).length,
    2,
  );
  await call(
    "releaseFleetIncident",
    incident.id,
    { verified: true, zone_id: "garden" },
    409,
  );
  await call("takeFleetIncident", incident.id, {}, 200, "vet");
  await tick();
  assert.equal((await find("gw-meadow")).stop_ack, true);
  assert.equal((await find("gw-pond")).stop_ack, false);
  await call(
    "releaseFleetIncident",
    incident.id,
    { verified: true, zone_id: "wetland" },
    409,
  );
  await call(
    "releaseFleetIncident",
    incident.id,
    { verified: true, zone_id: "garden" },
    403,
    "keeper",
  );
  await call("releaseFleetIncident", incident.id, {
    verified: true,
    zone_id: "garden",
  });
  await call("releaseFleetIncident", incident.id, {
    verified: true,
    zone_id: "garden",
  });
  assert.equal((await find("gw-meadow")).stopped, false);
  assert.equal((await find("gw-pond")).stopped, true);
  assert.deepEqual((await desk()).incidents[0].open_zones, ["wetland"]);
  await rows("update pets set fault='none' where habitat='pond'");
  await call(
    "releaseFleetIncident",
    incident.id,
    { verified: true, zone_id: "wetland" },
    409,
  );
  await tick();
  assert.equal((await find("gw-pond")).stop_ack, true);
  await call("releaseFleetIncident", incident.id, {
    verified: true,
    zone_id: "wetland",
  });
  assert.ok((await desk()).incidents[0].closed_ms);
  assert.equal(
    (
      await rows(
        "select 1 from fleet_alerts where kind='protection_stop' and closed_ms is null",
      )
    ).length,
    0,
  );
  assert.equal(
    (await rows("select 1 from audit where action='fleet.zone_released'"))
      .length,
    2,
  );
});

test("one-zone expiry canary requires telemetry, a matching read receipt and observation before each expansion; rollback issues higher versions", async (t) => {
  const { call, mapAll, tick, advance, find, desk, snapshot, requests, rows } =
    await fixture(t);
  const start = { zone_id: "wetland", hours: 12, request_id: uuid() };
  await tick();
  await call("startFleetRollout", "", start, 409);
  await mapAll();
  await call("startFleetRollout", "", start, 403, "keeper");
  await call("startFleetRollout", "", { ...start, hours: 72 }, 422);
  await call(
    "startFleetRollout",
    "",
    { ...start, commands: ["feed.dispense"] },
    422,
  );
  await call("startFleetRollout", "", start);
  await call("startFleetRollout", "", start);
  await call("startFleetRollout", "", { ...start, request_id: uuid() }, 409);
  const [r] = (await desk()).rollouts;
  const hours = async (g: string) => {
    const s = await snapshot(g);
    return (s.config.expires_ms - s.config.issued_ms) / 3600000;
  };
  assert.equal(await hours("gw-pond"), 12);
  assert.equal(await hours("gw-meadow"), 48);
  assert.equal(await hours("gw-orchard"), 48);
  assert.deepEqual(r.zones, ["wetland"]);
  const advanceZone = () =>
    call("extendFleetRollout", r.id, { zone_id: "garden" });
  await call("extendFleetRollout", r.id, { zone_id: "garden" }, 409);
  await tick();
  assert.equal((await desk()).rollouts[0].state, "observing");
  assert.deepEqual(
    requests.filter((x) => x.cmd).map((x) => x.cmd),
    ["env.read"],
  );
  advance(29000);
  await tick();
  await call("extendFleetRollout", r.id, { zone_id: "garden" }, 409);
  advance(1000);
  await tick();
  assert.equal((await desk()).rollouts[0].state, "ready");
  await advanceZone();
  await advanceZone();
  assert.equal((await desk()).rollouts[0].state, "observing");
  assert.equal(await hours("gw-meadow"), 12);
  await tick();
  advance(30000);
  await tick();
  assert.equal((await desk()).rollouts[0].state, "completed");
  assert.equal(requests.filter((x) => x.cmd).length, 3);
  assert.ok(requests.every((x) => !x.cmd || x.cmd === "env.read"));
  const deployed = (await find("gw-pond")).version;
  await call("rollbackFleetRollout", r.id, {});
  await call("rollbackFleetRollout", r.id, {});
  assert.equal((await find("gw-pond")).version, deployed + 1);
  assert.equal(await hours("gw-meadow"), 48);
  assert.equal(await hours("gw-pond"), 48);
  assert.equal((await desk()).rollouts[0].state, "rolled_back");
  assert.equal(
    (await rows("select * from device_commands where status='ok'")).length,
    3,
  );
  assert.equal(
    (await rows("select 1 from audit where action='fleet.rollback'")).length,
    1,
  );
});

test("missing canary command receipt triggers rollback, isolates that gateway and never issues another probe", async (t) => {
  const { call, mapAll, tick, requests, find, desk, faults, rows } =
    await fixture(t);
  await mapAll();
  await tick();
  const before = await find("gw-meadow");
  await call("startFleetRollout", "", {
    zone_id: "wetland",
    hours: 24,
    request_id: uuid(),
  });
  faults.set("gw-pond", "no-ack");
  await tick();
  await tick();
  const d = await desk();
  assert.equal(d.rollouts[0].state, "rolled_back");
  assert.equal(d.rollouts[0].reason, "command_failed");
  assert.equal((await find("gw-pond")).offline_hours, 48);
  assert.equal((await find("gw-pond")).stopped, true);
  assert.equal((await find("gw-meadow")).version, before.version);
  assert.equal((await find("gw-meadow")).stopped, false);
  assert.equal(requests.filter((x) => x.cmd).length, 1);
  assert.equal(
    (await rows("select status from device_commands"))[0].status,
    "timeout",
  );
  await call(
    "extendFleetRollout",
    d.rollouts[0].id,
    { zone_id: "garden" },
    409,
  );
  assert.equal(
    (
      await rows(
        "select 1 from fleet_alerts where kind='protection_stop' and closed_ms is null",
      )
    ).length,
    1,
  );
});

test("stale snapshots, overlapping stops, a missed meal and a restarted worker cannot replay an interrupted action", async (t) => {
  const {
    call,
    mapAll,
    tick,
    desk,
    rows,
    db,
    env,
    advance,
    find,
    clock,
    requests,
    snapshot,
  } = await fixture(t);
  await mapAll();
  await tick();
  const old = await snapshot("gw-pond");
  const stop = async (scope: string, target: string) =>
    call("stopFleetScope", "", {
      scope,
      target,
      request_id: uuid(),
      reason: "现场急停",
    });
  await stop("gateway", "gw-pond");
  await stop("zone", "wetland");
  const active = (await desk()).incidents;
  await db.tx((sql) =>
    receiveFleet(
      sql,
      old,
      [
        {
          topic: old.config.topic.replace("/config", "/status"),
          online: true,
          version: old.config.version,
          ts_ms: clock(),
          seq: 99999,
        },
      ],
      clock(),
    ),
  );
  assert.equal((await find("gw-pond")).stop_ack, false);
  await tick();
  for (const i of active) await call("takeFleetIncident", i.id, {});
  await call("releaseFleetIncident", active[0].id, { verified: true });
  assert.equal((await find("gw-pond")).stopped, true);
  assert.equal((await snapshot("gw-pond")).config.maintenance, true);
  const slot = "moss-" + day(clock()) + "-meal";
  advance(181000);
  await tick();
  await call("releaseFleetIncident", active[1].id, { verified: true });
  assert.equal((await find("gw-pond")).stopped, false);
  await rows(
    "insert into jobs(id,pet,slot,state,due_ms,created_ms) values($1,'moss',$1,'scheduled',$2,$2)",
    [slot, clock()],
  );
  assert.deepEqual(
    await rows("select state,cause from jobs where id=$1", [slot]),
    [{ state: "manual", cause: "protection-stop" }],
  );
  assert.deepEqual(
    await rows("select result,reason from care_verifications where job=$1", [
      slot,
    ]),
    [{ result: null, reason: "protection-stop" }],
  );
  await call(
    "manualFeed",
    slot,
    { verified: true, video_base64: "A".repeat(64) },
    404,
    "keeper",
  );
  const other = "clover-" + day(clock()) + "-meal";
  await rows(
    "insert into jobs(id,pet,slot,state,due_ms,created_ms) values($1,'clover',$1,'dispatching',$2,$2)",
    [other, clock()],
  );
  await rows(
    "insert into device_commands(id,device_id,gateway_id,capability,source,source_id,version,created_ms,expires_ms,status) values($1,'meadow-feeder','gw-meadow','feed.dispense','job',$1,1,$2,$2::bigint+15000,'pending')",
    [other, clock()],
  );
  const [p] = await rows("select * from pets where id='clover'"),
    [s] = await rows("select * from slots where id=$1", [other]);
  for (const state of ["pending", "timeout"]) {
    await rows("update device_commands set status=$2 where id=$1", [
      other,
      state,
    ]);
    const attempted = await db.tx((sql) =>
      dispatchFleet(sql, env, { id: other }, p, s),
    );
    assert.equal(attempted.status, "uncertain");
  }
  await stop("gateway", "gw-meadow");
  assert.deepEqual(
    await rows("select result,reason from care_verifications where job=$1", [
      other,
    ]),
    [{ result: null, reason: "protection-stop" }],
  );
  await tick();
  const incident = (await desk()).incidents.find(
    (i: Row) => i.target === "gw-meadow",
  );
  await call("takeFleetIncident", incident.id, {});
  await call("releaseFleetIncident", incident.id, {
    verified: true,
    zone_id: "garden",
  });
  await call(
    "manualFeed",
    other,
    { verified: true, video_base64: "A".repeat(64) },
    404,
    "keeper",
  );
  assert.ok(!requests.some((x) => x.cmd === "feed.dispense"));
  assert.equal(
    (await rows("select 1 from ledger where kind='served'")).length,
    0,
  );
});

test("a restart cannot replace a missing observation interval with a single fresh heartbeat", async (t) => {
  const { mapAll, call, tick, advance, find, desk, rows, requests } =
    await fixture(t);
  await mapAll();
  await tick();
  await call("startFleetRollout", "", {
    zone_id: "wetland",
    hours: 24,
    request_id: uuid(),
  });
  await tick();
  const trial = (await desk()).rollouts[0];
  assert.ok(trial.confirmed_ms);
  // A crash interrupted the observation window. Recovering the transport is
  // not evidence for the lost interval or authorization to expand the trial.
  advance(31000);
  await tick();
  const state = await desk();
  assert.equal(state.rollouts[0].state, "rolled_back");
  assert.equal(state.rollouts[0].reason, "telemetry");
  assert.equal((await find("gw-pond")).stopped, true);
  assert.equal((await find("gw-meadow")).stopped, false);
  assert.equal((await find("gw-orchard")).stopped, false);
  assert.equal(requests.filter((r) => r.cmd).length, 1);
  await call("extendFleetRollout", trial.id, { zone_id: "garden" }, 409);
  assert.equal(
    (await rows("select 1 from fleet_rollout_targets where zone_id='garden'"))
      .length,
    0,
  );
});

test("a signed gateway heartbeat without a fresh sensor sample cannot release a hold; an independent maintenance hold survives recovery", async (t) => {
  const { mapAll, call, tick, find, desk, rows, faults, snapshot } =
    await fixture(t);
  await mapAll();
  await tick();
  const stop = {
    scope: "gateway",
    target: "gw-pond",
    reason: "确认控制器状态",
    request_id: uuid(),
  };
  await call("stopFleetScope", "", stop);
  const incident = (await desk()).incidents[0];
  await call("takeFleetIncident", incident.id, {});
  faults.set("gw-pond", "no-sensor");
  await tick();
  const waiting = await find("gw-pond");
  assert.ok(waiting.stop_ack && !waiting.sampled);
  const denied = await call(
    "releaseFleetIncident",
    incident.id,
    { verified: true },
    409,
  );
  assert.equal(denied.error.code, "FLEET_NOT_HEALTHY");
  const [habitat] = await rows("select revision from habitats where id='pond'");
  await call("fleetMaintenance", "pond", {
    enabled: true,
    revision: habitat.revision,
  });
  faults.clear();
  await tick();
  await call("releaseFleetIncident", incident.id, { verified: true });
  assert.ok(!(await find("gw-pond")).stopped);
  assert.equal((await snapshot("gw-pond")).config.maintenance, true);
  assert.equal((await snapshot("gw-pond")).plan.meals.length, 0);
});
