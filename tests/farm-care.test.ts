import assert from "node:assert/strict";
import test from "node:test";
import { garden } from "./companion-fixture";
import { assess, recordClimate } from "../services/api/farm-care";
import { day, DAY } from "../services/api/base";
import { Worker } from "../services/worker/worker";
import { dispatchNotifications } from "../services/api/notifications";
test("isolated telemetry produces traceable robust advice, never a command or dose change", async (t) => {
  const g = await garden(t),
    { staff, api, rows, db } = g;
  await staff("keeper");
  await staff("support");
  await api("support", "farmCareDesk", "", {}, 403);
  await api("a", "farmCareDesk", "", {}, 401);
  const gateway = (
    await rows("select gateway_id from devices where id='pond-sensor'")
  )[0].gateway_id;
  const sample = (at: number, value: number, leak = false) =>
    db.tx((sql) =>
      recordClimate(sql, "pond-sensor", gateway, at, {
        temperature_c: value,
        humidity_percent: 60,
        leak,
      }),
    );
  const read = async () =>
    (await api("keeper", "farmCareDesk")).items.find(
      (x: any) => x.pet === "moss",
    ).insights[0];
  assert.equal(await read(), undefined);
  await sample(g.now - 7 * 60000, 24);
  assert.equal((await read()).status, "stale");
  for (let i = 6; i > 0; i--) await sample(g.now - i * 60000, 24 + (i % 2));
  await sample(g.now, 32);
  await sample(g.now, 99);
  const advice = await read();
  assert.equal(advice.temperature_c, 32);
  assert.equal(advice.status, "deviation");
  assert.equal(advice.samples, 7);
  assert.equal(advice.device, "pond-sensor");
  g.advance(60000);
  await sample(g.now, 25, true);
  assert.equal((await read()).status, "interlock");
  assert.equal(
    assess(
      [
        {
          at_ms: g.now,
          device: "d",
          readings: { temperature_c: 22, humidity_percent: 50 },
        },
      ],
      g.now,
    ).status,
    "learning",
  );
  assert.equal((await rows("select 1 from device_commands")).length, 0);
  assert.equal((await rows("select 1 from jobs")).length, 0);
});
test("uncertain ACK quarantines manual feeding until review, leaves a trace and never creates an execution receipt", async (t) => {
  const g = await garden(t),
    { db, env, api, staff, rows } = g;
  await staff("keeper");
  await staff("vet");
  await staff("finance");
  const slot = "moss-" + day(g.now) + "-meal";
  await api("a", "joinMeal", slot);
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "uncertain", cause: "portion-mismatch" }),
    async () => {
      throw new Error("never");
    },
  );
  g.advance(180000);
  await worker.tick();
  const desk = await api("vet", "farmCareDesk"),
    m = desk.items
      .find((x: any) => x.pet === "moss")
      .meals.find((m: any) => m.slot === slot);
  assert.equal(m.review, "pending");
  assert.equal(m.verified, false);
  assert.equal(m.state, "manual");
  const proof = { result: "unresolved", evidence: "inspection-893" };
  await api(
    "keeper",
    "manualFeed",
    m.job,
    { verified: true, video_base64: "a".repeat(64) },
    404,
  );
  await api("finance", "farmResolve", m.job, proof, 403);
  await api(
    "vet",
    "farmEvidence",
    m.job,
    { outcome: "observed", evidence: "invalid" },
    409,
  );
  await api("vet", "farmResolve", m.job, proof);
  await api("vet", "farmResolve", m.job, proof);
  await api(
    "keeper",
    "farmResolve",
    m.job,
    { ...proof, result: "no_dispense" },
    409,
  );
  await worker.tick();
  assert.equal((await api("a", "joinMeal", slot)).state, "unknown");
  assert.equal((await rows("select 1 from receipts")).length, 0);
  const audit = await rows("select * from audit where action='farmResolve'");
  assert.ok(audit.length);
  assert.doesNotMatch(JSON.stringify(audit), /inspection-893/);
  const other = (await rows("select id from jobs where pet='pip'"))[0].id;
  await api("keeper", "farmResolve", other, {
    ...proof,
    result: "no_dispense",
  });
  assert.equal(
    (await rows("select state from jobs where id=$1", [other]))[0].state,
    "manual",
  );
  assert.equal(
    (await rows("select 1 from ledger where kind='served'")).length,
    0,
  );
});
test("witnesses never infer eating from a successful dispatch and observations require a single verified portion", async (t) => {
  const g = await garden(t),
    { api, db, env, staff, rows } = g;
  await staff("keeper");
  const slot = "pip-" + day(g.now) + "-meal";
  await api("visitor", "joinMeal", slot);
  g.advance(180000);
  await new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
  ).tick();
  const after = () => api("visitor", "joinMeal", slot);
  assert.equal((await after()).state, "executed");
  const job = (await rows("select id from jobs where slot=$1", [slot]))[0].id;
  const proof = { outcome: "observed", evidence: "field-note-275" };
  await api("visitor", "farmEvidence", job, proof, 401);
  await api("keeper", "farmEvidence", job, proof);
  await api("keeper", "farmEvidence", job, proof);
  await api(
    "keeper",
    "farmEvidence",
    job,
    { ...proof, outcome: "unknown" },
    409,
  );
  assert.equal((await after()).state, "observed");
  assert.doesNotMatch(JSON.stringify(await after()), /field-note/);
  assert.equal(
    (await rows("select source from receipt_provenance where job=$1", [job]))[0]
      .source,
    "simulator",
  );
});
test("keeper presence has a short delivery window, deduplicates and respects revoked follows", async (t) => {
  const g = await garden(t),
    { api, staff, db, rows } = g;
  await staff("keeper");
  for (const who of ["a", "b"])
    await api(who, "adopt", "pip", { agreement: true });
  for (let i = 0; i < 2; i++)
    await api("keeper", "farmPresence", "pip", { confirmed: true });
  assert.equal(
    (await rows("select 1 from notices where kind='resident.appeared'")).length,
    2,
  );
  await api("b", "unadopt", "pip", {});
  await db.tx((sql) => dispatchNotifications(sql, g.now));
  const results = await rows(
    "select n.user_id,d.state,d.reason from notices n join notification_deliveries d on d.notice_id=n.id where n.kind='resident.appeared' and d.channel='push' order by n.user_id",
  );
  assert.equal(results[0].state, "simulated");
  assert.equal(results[1].reason, "expired");
  await rows("update pets set health='resting' where id='pip'");
  await api("keeper", "farmPresence", "pip", { confirmed: true }, 409);
});
test("turning off witnessing preserves care offline, while active gateway grants preclude switching to manual or refeeding", async (t) => {
  const { fleetSnapshot } = await import("../services/api/fleet-data");
  const { rememberOfflinePlan } = await import("../services/api/offline-meal");
  const g = await garden(t),
    { staff, api, rows, db } = g;
  await staff("vet");
  await staff("keeper");
  const slot = "pip-" + day(g.now + DAY) + "-meal";
  await rows(
    "update pets set policy=policy||'{\"allow_meal\":false}'::jsonb where id='pip'",
  );
  await api("visitor", "joinMeal", slot, {}, 409);
  const snapshot = await db.tx((sql) =>
    fleetSnapshot(sql, "gw-orchard", g.now),
  );
  assert.ok(snapshot.plan.meals.some((m: any) => m.id === slot));
  await db.tx((sql) => rememberOfflinePlan(sql, snapshot.plan));
  const blocked = await api(
    "vet",
    "planMeal",
    slot,
    { preparation: "wet" },
    409,
  );
  assert.equal(blocked.error.code, "PREPARATION_LOCKED");
  assert.equal(
    (await rows("select * from meal_preparations where slot=$1", [slot]))
      .length,
    0,
  );
  await rows("update pets set health='resting' where id='pip'");
  assert.deepEqual(
    (await db.tx((sql) => fleetSnapshot(sql, "gw-orchard", g.now))).plan.meals,
    [],
  );
});

test("a missing first ACK quarantines the job immediately, without another command, inventory debit or receipt", async (t) => {
  const g = await garden(t),
    calls: string[] = [];
  const slot = "pip-" + day(g.now) + "-meal";
  await g.api("visitor", "joinMeal", slot);
  const worker = new Worker(
    g.db,
    g.env,
    async (j) => {
      calls.push(j.id);
      throw Error("lost response");
    },
    async () => {
      throw Error("no media");
    },
  );
  g.advance(180000);
  await worker.tick();
  g.advance(9000);
  await worker.tick();
  await worker.tick();
  assert.equal(calls.filter((id) => id === slot).length, 1);
  const [job] = await g.rows(
    "select j.state,j.attempts,v.reason,v.result from jobs j join care_verifications v on v.job=j.id where j.slot=$1",
    [slot],
  );
  assert.deepEqual(job, {
    state: "manual",
    attempts: 1,
    reason: "transport-timeout",
    result: null,
  });
  assert.equal(
    (
      await g.rows(
        "select 1 from hopper_dispenses union all select 1 from receipts union all select 1 from ledger where kind='served'",
      )
    ).length,
    0,
  );
  assert.equal((await g.api("visitor", "joinMeal", slot)).state, "unknown");
});

test("planned departure waits for a signed online acknowledgement of the superseding maintenance schedule", async (t) => {
  const { fleetSnapshot } = await import("../services/api/fleet-data");
  const { receiveFleet, fleetKey, packFleet, verifyFleet } =
    await import("../services/worker/fleet");
  const g = await garden(t);
  await g.staff("admin");
  const send = (seq: number, online: boolean) =>
    g.db.tx(async (sql) => {
      const snapshot = await fleetSnapshot(sql, "gw-orchard", g.now);
      const key = fleetKey("test", "demo", "gw-orchard");
      const msg = verifyFleet(
        packFleet(
          {
            topic: "gh/demo/gw-orchard/status",
            version: snapshot.config.version,
            seq,
            ts_ms: g.now,
            online,
          },
          key,
        ),
        key,
        snapshot,
        g.now,
      );
      assert.ok(msg);
      await receiveFleet(sql, snapshot, [msg], g.now);
    });
  await send(1, true);
  const retire = (status: number) =>
    g.api(
      "admin",
      "departResident",
      "pip",
      { reason: "retired", confirm_name: "Pip", tribute: "Best wishes." },
      status,
    );
  assert.equal((await retire(409)).error.code, "OFFLINE_PLAN_ACTIVE");
  await g.api("admin", "fleetMaintenance", "orchard", {
    enabled: true,
    revision: 1,
  });
  g.advance(1000);
  await send(2, false);
  assert.equal((await retire(409)).error.code, "OFFLINE_PLAN_ACTIVE");
  assert.ok(
    (await g.api("admin", "farmCareDesk")).pending.some(
      (i: any) => i.pet === "pip",
    ),
  );
  g.advance(1000);
  await send(3, true);
  assert.equal(
    (await g.api("admin", "farmCareDesk")).pending.some(
      (i: any) => i.pet === "pip",
    ),
    false,
  );
  await retire(200);
});
