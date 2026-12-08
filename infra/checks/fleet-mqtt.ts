import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { nonce, uuid, one, day } from "../../services/api/base";
import { database } from "../../services/api/db";
import { seed } from "../../services/api/welfare";
import { fleetKey, probe, refreshFleet } from "../../services/worker/fleet";
import { mqttFleet } from "../../services/worker/mqtt-fleet";
import { Worker } from "../../services/worker/worker";
import { startBroker } from "./fleet-broker";

const root = await mkdtemp(join(tmpdir(), "gh-mqtt-")),
  db = await database(),
  secret = nonce();
let tlsDir = root;
const ids = ["gw-pond", "gw-meadow", "gw-orchard"];
const peers = new Map<string, ChildProcess>();
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let cloud: Awaited<ReturnType<typeof mqttFleet>> | undefined;
async function start(gateway: string) {
  const connection = nonce();
  cloud!.register(gateway, "demo", connection);
  const edge = spawn(
    ".tools/py312/bin/python",
    ["edge/gateway/mqtt_bridge.py"],
    {
      env: {
        ...process.env,
        GH_MQTT_PORT: String(broker!.port),
        GH_MQTT_CA: join(tlsDir, "ca.crt"),
        GH_MQTT_CERT: join(tlsDir, "edge-" + gateway + ".crt"),
        GH_MQTT_KEY: join(tlsDir, "edge-" + gateway + ".key"),
        GH_SITE_ID: "demo",
        GH_GATEWAY_ID: gateway,
        GH_GATEWAY_JOURNAL: join(root, "fleet-" + gateway + ".sqlite"),
        GH_GATEWAY_KEY: fleetKey(secret, "demo", gateway),
        GH_CONNECTION_ID: connection,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  peers.set(gateway, edge);
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(
      () => fail(Error("No subscription acknowledgement for " + gateway)),
      10000,
    );
    edge.stdout.on("data", (d) => {
      if (d.toString().trim() === "READY") {
        clearTimeout(timer);
        ok();
      }
    });
    edge.on("error", fail);
    edge.once("exit", (code) => {
      clearTimeout(timer);
      fail(Error("Gateway exited before initial subscription (" + code + ")"));
    });
  });
}
async function stop(gateway: string, signal: NodeJS.Signals) {
  const p = peers.get(gateway);
  if (!p) return;
  peers.delete(gateway);
  if (p.exitCode !== null || p.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => p.kill("SIGKILL"), 3000);
    p.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    p.kill(signal);
  });
}
try {
  await db.tx(async (sql) => {
    const now = Date.now();
    await seed(sql, now);
    // Keep the three regular dinner slots outside the live execution window
    // at any time this rehearsal runs. Add one due slot before disconnecting.
    const date = day(now);
    await sql("update slots set due_ms=$1 where day=$2 and kind='meal'", [
      Date.parse(
        date +
          "T" +
          (new Date(now).getUTCHours() < 12 ? "18" : "06") +
          ":00:00Z",
      ),
      date,
    ]);
  });
  broker = await startBroker(
    root,
    Object.fromEntries(ids.map((id) => [id, "demo"])),
  );
  cloud = await mqttFleet(db, broker.port, root, secret);
  await Promise.all(ids.map(start));
  const env = {
    now: Date.now,
    fleet: cloud.transport,
    local: true,
    mediaBase: "",
    secret: nonce(),
    staffKeys: {},
    mail: async () => {},
  };
  await refreshFleet(db, env);
  const active = () =>
    db.tx((sql) =>
      sql("select * from gateways where online and version=ack_version"),
    );
  assert.equal((await active()).length, 3);
  assert.equal(
    (await db.tx((sql) => sql("select * from devices where online"))).length,
    11,
  );
  const request_id = uuid();
  const read = () =>
    db.tx((sql) =>
      probe({
        sql,
        env,
        now: Date.now(),
        params: { id: "pond-sensor" },
        body: { request_id, capability: "env.read" },
        headers: {},
        query: {},
        ip: "test",
        raw: "",
      }),
    );
  const first = await read();
  assert.equal(first.status, "ok");
  assert.equal(first.result.temperature_c, 25);
  assert.deepEqual(await read(), first);
  const job = await db.tx(async (sql) => {
    const now = Date.now();
    const slot = await one(
      sql,
      "update slots set due_ms=$1 where id=$2 returning *",
      [now, "pip-" + day(now) + "-meal"],
    );
    for (const id of ["viewer-a", "viewer-b"]) {
      await sql(
        "insert into users(id,nickname,adult,guest,created_ms) values($1,$1,true,false,$2)",
        [id, now - 3000],
      );
      await sql(
        "insert into meal_witnesses(slot,user_id,joined_ms) values($1,$2,$3)",
        [slot.id, id, now - 1000],
      );
    }
    return slot.id as string;
  });
  const worker = new Worker(
    db,
    env,
    async () => {
      throw Error("Legacy adapter invoked");
    },
    async () => ({ kind: "video", media: { landscape: "fixture.mp4" } }),
  );
  await worker.tick();
  const task = await db.tx((sql) =>
    one(sql, "select status,result from device_commands where id=$1", [job]),
  );
  assert.equal(task.status, "served");
  assert.equal(task.result.units, 1);
  await db.tx(async (sql) => {
    assert.equal(
      (await one(sql, "select state from jobs where id=$1", [job])).state,
      "served",
    );
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='pip'"))
        .remaining_g,
      980,
    );
    assert.equal(
      (await sql("select 1 from notices where kind='receipt.ready'")).length,
      2,
    );
    assert.equal((await sql("select 1 from orders")).length, 0);
    assert.equal(
      (await sql("select 1 from care_telemetry where pet='pip'")).length > 0,
      true,
    );
  });
  const at = Date.now();
  await stop("gw-pond", "SIGKILL");
  const open = () =>
    db.tx((sql) =>
      sql(
        "select id from fleet_alerts where habitat_id='pond' and kind='gateway_offline' and closed_ms is null",
      ),
    );
  while (Date.now() - at < 8000 && !(await open()).length) await sleep(60);
  assert.equal((await open()).length, 1, "No signed last will");
  assert.equal((await active()).length, 2);
  const ms = Date.now() - at;
  await start("gw-pond");
  await refreshFleet(db, env);
  assert.equal((await active()).length, 3);
  assert.equal((await open()).length, 0);
  await db.tx(async (sql) => {
    assert.equal((await sql("select * from fleet_duty_reminders")).length, 1);
    assert.equal(
      (
        await sql("select id from device_commands where source_id=$1", [
          request_id,
        ])
      ).length,
      1,
    );
  });
  console.log(
    "Loopback MQTT mTLS: 3 authenticated Python peers, 11 device readings, idempotent read, one planned meal, two witnesses, one 20 g debit, no orders. Signed last will to alert in " +
      ms +
      " ms, one simulated page and successful recovery.",
  );
  const due = Date.now() + 3600;
  const dinner = "clover-" + day(due) + "-meal";
  await db.tx((sql) =>
    sql("update slots set due_ms=$1 where id=$2", [due, dinner]),
  );
  await refreshFleet(db, env);
  assert.ok(Date.now() < due, "The broker must go offline before the meal");
  await cloud.close();
  await broker.close();
  cloud = undefined;
  broker = undefined;
  // The Python process must serve from its persisted schedule with neither
  // a broker nor an active cloud worker. Restart it before reading the report.
  await sleep(Math.max(0, due + 2500 - Date.now()));
  assert.equal(
    (await db.tx((sql) => sql("select 1 from jobs where id=$1", [dinner])))
      .length,
    0,
  );
  await Promise.all(ids.map((id) => stop(id, "SIGTERM")));
  tlsDir = join(root, "restored");
  broker = await startBroker(
    tlsDir,
    Object.fromEntries(ids.map((id) => [id, "demo"])),
  );
  cloud = await mqttFleet(db, broker.port, tlsDir, secret);
  env.fleet = cloud.transport;
  await Promise.all(ids.map(start));
  await refreshFleet(db, env);
  await refreshFleet(db, env);
  await worker.tick();
  await db.tx(async (sql) => {
    const served = await one(sql, "select * from jobs where id=$1", [dinner]);
    assert.equal(served.cause, "offline-meal");
    assert.ok(
      Number(served.served_ms) >= due && Number(served.served_ms) < due + 2500,
    );
    assert.equal(
      (await one(sql, "select remaining_g from hoppers where pet='clover'"))
        .remaining_g,
      980,
    );
    assert.equal(
      (
        await sql("select 1 from ledger where job=$1 and kind='served'", [
          dinner,
        ])
      ).length,
      1,
    );
    assert.equal(
      (await sql("select 1 from receipts where job=$1", [dinner])).length,
      1,
    );
  });
  console.log(
    "Broker down at mealtime: independent Python schedule executed. After broker and gateway restart, two deliveries produced one ledger entry, one 20 g debit and one receipt.",
  );
} finally {
  await Promise.all([...peers.keys()].map((id) => stop(id, "SIGTERM")));
  await cloud?.close();
  await broker?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
