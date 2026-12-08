import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { nonce, uuid, day, one } from "../services/api/base";
import { fleetSnapshot } from "../services/api/fleet-data";
import { seed } from "../services/api/welfare";
import {
  fleetKey,
  packFleet,
  verifyFleet,
  localFleet,
  refreshFleet,
  receiveFleet,
} from "../services/worker/fleet";
import { operations } from "../packages/contracts/operations";

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "gh-control-")),
    db = await database(),
    key = nonce();
  const staffKeys: Record<string, string> = {
    admin: nonce(),
    keeper: nonce(),
    vet: nonce(),
    operations: nonce(),
    finance: nonce(),
    support: nonce(),
  };
  const env = {
    now: Date.now,
    local: true,
    mediaBase: "",
    staffKeys,
    secret: nonce(),
    fleet: localFleet(".tools/py312/bin/python", root, key),
    mail: async () => {},
  };
  const app = await server(db, env, root);
  await app.listen(0, "127.0.0.1");
  env.mediaBase = (await app.getUrl()) + "/media";
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const auth: Record<string, Record<string, string>> = {};
  const call = async (
    role: string,
    op: keyof typeof operations,
    id = "",
    body?: Row,
    expected = 200,
  ) => {
    const spec = operations[op],
      r = await fetch((await app.getUrl()) + spec.path.replace("{id}", id), {
        method: spec.method,
        headers: { "content-type": "application/json", ...auth[role] },
        body: body ? JSON.stringify(body) : undefined,
      });
    const data = await r.json();
    assert.equal(r.status, expected, op + " " + JSON.stringify(data.error));
    if (op === "guest")
      auth.visitor = { authorization: "Bearer " + data.access_token };
    if (op === "staffLogin")
      auth[role] = {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      };
    if (op === "fleetDesk")
      assert.match(r.headers.get("cache-control")!, /no-store/);
    return data;
  };
  for (const [role, password] of Object.entries(staffKeys))
    await call(role, "staffLogin", "", { role, password });
  auth.unsafe = { cookie: auth.admin.cookie };
  const desk = async () => (await call("admin", "fleetDesk")).items as Row[];
  const find = async (id: string) => (await desk()).find((r) => r.id === id)!;
  return { call, find, desk, db, key, env, root };
}
test("scoped topology updates, camera revocation and overlapping maintenance keep veterinary holds intact", async (t) => {
  const { call, find, desk, db, env } = await setup(t);
  await call("guest", "fleetDesk", "", undefined, 401);
  for (const role of ["finance", "support"])
    await call(role, "fleetDesk", "", undefined, 403);
  const site = {
    entity: "site",
    id: "branch",
    name: "临时场地",
    revision: 0,
    region: "东区",
    timezone: "Asia/Shanghai",
  };
  await call("unsafe", "saveFleet", "", site, 403);
  await call("operations", "saveFleet", "", site, 403);
  await call(
    "admin",
    "saveFleet",
    "",
    { ...site, timezone: "Invalid/Zone" },
    422,
  );
  await call(
    "admin",
    "saveFleet",
    "",
    { ...site, ingest_key: "forbidden" },
    422,
  );
  await call("admin", "saveFleet", "", site);
  await call("admin", "saveFleet", "", site, 409);
  const region = {
    entity: "zone",
    id: "shore",
    site_id: "branch",
    name: "临时园区",
    species_group: "水岸",
    revision: 0,
  };
  await call("admin", "saveFleet", "", region);
  await call(
    "admin",
    "saveFleet",
    "",
    { ...region, revision: 1, site_id: "demo" },
    409,
  );
  const remove = (entity: string, id: string, status = 200) =>
    call("admin", "removeFleet", "", { entity, id, revision: 1 }, status);
  await remove("site", "branch", 409);
  await remove("habitat", "pond", 409);
  await remove("device", "pond-feeder", 409);
  await remove("zone", "shore");
  await remove("site", "branch");
  await call("admin", "saveFleet", "", site, 409);
  const device = {
    entity: "device",
    id: "test-sensor",
    name: "测试",
    revision: 0,
    gateway_id: "gw-pond",
    type: "sensor",
    capabilities: ["env.read"],
  };
  await call("admin", "saveFleet", "", device, 409);
  await call(
    "admin",
    "saveFleet",
    "",
    { ...device, capabilities: ["toy.play"] },
    422,
  );
  await call(
    "admin",
    "saveFleet",
    "",
    { ...device, gateway_id: "missing" },
    409,
  );
  const first = await call("", "playback", "pond");
  assert.deepEqual(
    first.cameras.map((r: Row) => r.camera),
    ["wide", "feeder"],
  );
  const stream = {
    entity: "stream",
    id: "pond-wide-view",
    revision: 1,
    device_id: "pond-camera",
    source: "wide",
    name: "全景",
    enabled: false,
    is_default: false,
  };
  await call("admin", "saveFleet", "", stream);
  assert.equal((await fetch(first.cameras[0].url)).status, 409);
  assert.deepEqual(
    (await call("", "playback", "pond")).cameras.map((r: Row) => r.camera),
    ["feeder"],
  );
  assert.equal((await find("pond-feeder-view")).is_default, true);
  await db.tx((sql) => seed(sql, Date.now()));
  assert.equal((await find("pond-wide-view")).enabled, false);
  const closeLast = {
    ...stream,
    id: "pond-feeder-view",
    source: "feeder",
    name: "特写",
    revision: 2,
  };
  await call("admin", "saveFleet", "", closeLast);
  assert.equal((await call("", "pet", "moss")).available, false);
  assert.equal((await call("", "playback", "pond")).online, false);
  assert.equal(
    (await call("", "meals", "moss", undefined, 410)).error.code,
    "COMPANION_COMMERCE_RETIRED",
  );
  await call("", "watchMeals", "moss", undefined, 401);
  await call("visitor", "guest", "", {});
  const awaiting = (await call("visitor", "watchMeals", "moss")).items.filter(
    (m: Row) => m.due_ms > Date.now(),
  );
  assert.ok(
    awaiting.length > 0 &&
      awaiting.every((m: Row) => !m.can_join && m.state === "paused"),
  );
  assert.equal(
    (await call("visitor", "joinMeal", awaiting[0].id, {}, 409)).error.code,
    "MEAL_OBSERVE_ONLY",
  );

  await call("admin", "saveFleet", "", {
    ...closeLast,
    revision: 3,
    enabled: true,
    is_default: true,
  });
  assert.equal((await call("", "pet", "moss")).available, true);
  const cleaning = await call("vet", "scheduleCare", "", {
    kind: "cleaning",
    pet: "moss",
    day: day(Date.now()),
  });
  await call("keeper", "startCare", cleaning.id, {});
  const hold = (
    enabled: boolean,
    revision: number,
    role = "operations",
    status = 200,
  ) => call(role, "fleetMaintenance", "pond", { enabled, revision }, status);
  await hold(true, 1, "keeper", 403);
  await hold(true, 1);
  await hold(false, 1, "operations", 409);
  assert.equal((await find("pond")).cleaning, true);
  await call("keeper", "finishCare", cleaning.id, { checked: true });
  assert.equal((await find("pond")).cleaning, false);
  assert.equal((await call("", "pet", "moss")).health, "maintenance");
  await call("vet", "health", "moss", { health: "resting" });
  await hold(false, 2);
  assert.equal((await call("", "pet", "moss")).health, "resting");
  assert.equal((await call("", "playback", "pond")).online, false);
  await call("vet", "health", "moss", { health: "active" });
  assert.equal((await call("", "playback", "pond")).online, true);
  const queued = await find("gw-pond");
  assert.ok(queued.version > queued.ack_version);
  await refreshFleet(db, env);
  const synced = await find("gw-pond");
  assert.equal(synced.ack_version, queued.version);
  assert.equal(synced.online, true);
  assert.equal((await desk()).filter((r) => r.entity === "gateway").length, 3);
  const publicData = JSON.stringify(await call("", "publicHome"));
  assert.doesNotMatch(
    publicData,
    /gw-pond|site_id|telemetry|readings|timezone|device_id/,
  );
  assert.ok(
    (await call("admin", "audit")).items.some(
      (r: Row) => r.action === "fleetMaintenance" && r.target === "pond",
    ),
  );
});

test("signed Python telemetry and probes verify scope, deduplicate, reject stale packets and leave no credentials on the desk", async (t) => {
  const { call, find, desk, db, key, env } = await setup(t);
  await refreshFleet(db, env);
  const probe = { capability: "env.read", request_id: uuid() };
  await call("keeper", "fleetProbe", "pond-sensor", probe, 403);
  await call("operations", "fleetProbe", "pond-feeder", probe, 409);
  await call(
    "admin",
    "fleetProbe",
    "pond-feeder",
    { ...probe, capability: "feed.dispense" },
    422,
  );
  const [a, b] = await Promise.all(
    [1, 2].map(() => call("operations", "fleetProbe", "pond-sensor", probe)),
  );
  assert.deepEqual(a, b);
  assert.equal(a.status, "ok");
  assert.equal(a.result.temperature_c, 25);
  assert.equal((await find("pond-sensor")).commands.length, 1);
  await call("operations", "fleetProbe", "orchard-sensor", probe, 409);
  const level = await call("admin", "fleetProbe", "pond-feeder", {
    capability: "hopper.level",
    request_id: uuid(),
  });
  assert.equal(level.result.level_percent, 100);
  assert.equal((await find("pond")).score, 100);
  const now = Date.now(),
    s = await db.tx((sql) => fleetSnapshot(sql, "gw-pond", now));
  const k = fleetKey(key, "demo", "gw-pond");
  const m = {
    topic: "gh/demo/gw-pond/pond-feeder/telemetry",
    version: s.config.version,
    seq: 1000,
    ts_ms: now + 1,
    online: true,
    readings: { capacity_g: 1000, remaining_g: 188 },
  };
  const packet = packFleet(m, k);
  assert.deepEqual(verifyFleet(packet, k, s, now + 2), m);
  for (const bad of [
    { ...packet, sig: "0".repeat(64) },
    packFleet(m, fleetKey(key, "demo", "gw-meadow")),
    packFleet({ ...m, topic: "gh/demo/gw-pond/meadow-feeder/telemetry" }, k),
    packFleet({ ...m, version: 2 }, k),
    packFleet({ ...m, readings: { ...m.readings, secret: "hidden" } }, k),
  ])
    assert.equal(verifyFleet(bad, k, s, now + 1), null);
  assert.equal(verifyFleet(packet, k, s, now + 70000), null);
  await db.tx(async (sql) => {
    await receiveFleet(
      sql,
      s,
      [
        m,
        m,
        { ...m, seq: 999, readings: { remaining_g: 10, capacity_g: 1000 } },
      ],
      now + 2,
      false,
    );
    const h = await one(sql, "select * from hoppers where pet='moss'");
    assert.equal(h.remaining_g, 188);
    assert.equal(h.stock_source, "scale");
    assert.equal(
      (await sql("select * from hopper_refills where pet='moss'")).length,
      1,
    );
    await sql(
      "update hoppers set remaining_g=750,stock_ms=$1,stock_source='refill' where pet='moss'",
      [now + 6],
    );
    await receiveFleet(
      sql,
      s,
      [{ ...m, seq: 1001, ts_ms: now + 5 }],
      now + 7,
      false,
    );
    assert.equal(
      (await one(sql, "select * from hoppers where pet='moss'")).remaining_g,
      750,
    );
    await sql("update pets set fault='offline' where id='moss'");
    await receiveFleet(
      sql,
      s,
      [{ ...m, seq: 1002, ts_ms: now + 7 }],
      now + 9,
      false,
    );
    assert.equal(
      (
        await one(sql, "select seq::int from fleet_offsets where topic=$1", [
          m.topic,
        ])
      ).seq,
      1001,
    );
  });
  await refreshFleet(db, env);
  const g = await find("gw-pond");
  assert.ok(!g.online && g.ack_version < g.version);
  const miss = await call("operations", "fleetProbe", "pond-sensor", {
    ...probe,
    request_id: uuid(),
  });
  assert.equal(miss.status, "timeout");
  await call("admin", "faults", "moss", { fault: "none" });
  await refreshFleet(db, env);
  assert.equal((await find("gw-pond")).online, true);
  assert.ok(
    !JSON.stringify([await desk(), await call("admin", "audit")]).includes(k),
  );
});
