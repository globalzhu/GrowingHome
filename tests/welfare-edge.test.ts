import { historicalMeal } from "./historical-meal";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { operations } from "../packages/contracts/operations";
import { DAY, day, nonce, one, sha } from "../services/api/base";
import { database, type Row } from "../services/api/db";
import { fleetSnapshot } from "../services/api/fleet-data";
import { rememberOfflinePlan } from "../services/api/offline-meal";
import { createJob } from "../services/api/orders";
import { server } from "../services/api/server";
import { child } from "../services/worker/gateway";
import { fleetKey, localFleet, receiveFleet } from "../services/worker/fleet";
import { Worker } from "../services/worker/worker";

const python = ".tools/py312/bin/python";
const noon = Date.parse("2026-12-03T12:00:00Z");
async function setup(t: test.TestContext, start = noon) {
  const db = await database(),
    root = await mkdtemp(join(tmpdir(), "gh-welfare-edge-")),
    key = nonce();
  const fleet = localFleet(python, root, key);
  const clock = { ms: start };
  const staffKeys = { admin: nonce(), vet: nonce(), keeper: nonce() };
  const env = {
    now: () => clock.ms,
    local: true,
    secret: nonce(),
    staffKeys,
    mail: async () => {},
    mediaBase: "",
    rtc: { origin: "http://127.0.0.1:1", key: nonce() },
    fleet,
    evidence: async (id: string) => id + "-proof.mp4",
  };
  const app = await server(db, env, root);
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  env.mediaBase = url + "/media";
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(root, { force: true, recursive: true });
  });
  const sessions: Record<string, Record<string, string>> = {};
  async function call(
    role: string,
    op: keyof typeof operations,
    id = "",
    body?: Row,
    status = 200,
  ) {
    const route = operations[op];
    const r = await fetch(
      url + route.path.replace("{id}", encodeURIComponent(id)),
      {
        method: route.method,
        headers: {
          "content-type": "application/json",
          ...sessions[role],
          ...(["createOrder", "pay"].includes(op)
            ? { "idempotency-key": nonce() }
            : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    const result = await r.json();
    assert.equal(r.status, status, op + " " + JSON.stringify(result.error));
    if (op === "staffLogin")
      sessions[role] = {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": result.csrf,
      };
    return result;
  }
  for (const [role, password] of Object.entries(staffKeys))
    await call(role, "staffLogin", "", { role, password });
  async function member(id: string) {
    await db.tx(async (sql) => {
      await sql(
        "insert into users(id,nickname,guest,adult,created_ms) values($1,$1,false,true,$2)",
        [id, clock.ms],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), clock.ms + DAY],
      );
    });
    sessions[id] = { authorization: "Bearer " + id };
  }
  async function residence(id: string, health: string) {
    const row = (await call("vet", "welfareDesk")).items.find(
      (p: Row) => p.id === id,
    );
    return call("vet", "setResidence", id, {
      version: row.version,
      health,
      public_note: "",
      return_ms: health === "away" ? clock.ms + 3600000 : null,
    });
  }
  return { db, root, key, clock, env, call, url, member, residence };
}

test("signed simulator revokes quiet, maintenance, rest and away schedules, rejects replay, then reinstalls the regular meal", async (t) => {
  // The real subprocess timestamps its signed replies with the host clock.
  // Exercise tomorrow's UTC meal using offline.py's isolated simulation clock.
  const { db, env, clock, call, key, root, residence } = await setup(
    t,
    Date.now() - 20000,
  );
  const tomorrow = day(clock.ms + DAY),
    due = Date.parse(tomorrow + "T18:00:00Z");
  const slot = "moss-" + tomorrow + "-meal",
    gateway = "gw-pond";
  async function offline() {
    const raw = await child(
      python,
      ["edge/gateway/offline.py"],
      JSON.stringify({ fault: "none", now_ms: due + 500 }),
      {
        ...process.env,
        GH_SITE_ID: "demo",
        GH_GATEWAY_ID: gateway,
        GH_GATEWAY_KEY: fleetKey(key, "demo", gateway),
        GH_GATEWAY_JOURNAL: join(root, "fleet-" + gateway + ".sqlite"),
      },
      6000,
    );
    return JSON.parse(raw).results;
  }
  const snapshot = () =>
    db.tx((sql) => fleetSnapshot(sql, gateway, ++clock.ms));
  const versions = () =>
    db.tx((sql) =>
      one(sql, "select version,ack_version from gateways where id=$1", [
        gateway,
      ]),
    );
  async function update(allowed: boolean, maintenance = false) {
    const next = await snapshot();
    assert.equal(next.config.maintenance, maintenance);
    assert.equal(
      next.plan.meals.some(
        (s) => s.id === slot && s.preparation === "automatic",
      ),
      allowed,
    );
    if (!allowed) assert.deepEqual(next.plan.meals, []);
    const before = await versions();
    assert.ok(before.version > before.ack_version);
    const messages = await env.fleet(next);
    assert.ok(messages.some((m) => m.topic.endsWith("/status") && m.online));
    await db.tx((sql) => receiveFleet(sql, next, messages, Date.now()));
    assert.deepEqual(await versions(), {
      version: next.config.version,
      ack_version: next.config.version,
    });
    return { next, messages };
  }
  const quiet = async (quiet_start: number, quiet_end: number) => {
    const p = (await call("vet", "welfareDesk")).items.find(
      (r: Row) => r.id === "moss",
    );
    await call("vet", "saveWelfare", "moss", {
      version: p.version,
      policy: { ...p.policy, quiet_start, quiet_end },
    });
  };
  const original = await update(true);
  const direct = async (s: typeof original.next, version: number) => {
    const batch = await env.fleet(s, {
      topic: "gh/demo/gw-pond/pond-feeder/cmd",
      command_id: slot,
      version,
      capability: "feed.dispense",
      params: { units: 1 },
      expires_at: Date.now() + 15000,
    });
    const ack = batch.find((m) => m.command_id === slot);
    assert.equal(ack?.status, "rejected");
    return ack?.result.cause;
  };
  await quiet(18, 7);
  // Replies already in flight cannot confirm a newer plan.
  await db.tx((sql) =>
    receiveFleet(sql, original.next, original.messages, Date.now()),
  );
  assert.equal((await versions()).ack_version, original.next.config.version);
  const quietPlan = await update(false);
  assert.deepEqual(await env.fleet(original.next), []);
  assert.equal(
    await direct(quietPlan.next, original.next.config.version),
    "version",
  );
  assert.deepEqual(await offline(), []);
  await quiet(17, 18); // quiet end is exclusive
  await update(true);
  await quiet(17, 19);
  await update(false);
  assert.deepEqual(await offline(), []);
  await quiet(0, 0);
  const restored = await update(true);
  await call("admin", "fleetMaintenance", "pond", {
    enabled: true,
    revision: 1,
  });
  const maintenance = await update(false, true);
  assert.equal(
    await direct(maintenance.next, maintenance.next.config.version),
    "local-safety",
  );
  assert.deepEqual(await env.fleet(restored.next), []);
  assert.deepEqual(await offline(), []);
  await residence("moss", "resting");
  await update(false, true);
  await call("admin", "fleetMaintenance", "pond", {
    enabled: false,
    revision: 2,
  });
  await update(false, true);
  assert.deepEqual(await offline(), []);
  await residence("moss", "active");
  const back = await update(true);
  await residence("moss", "away");
  await update(false, true);
  assert.deepEqual(await env.fleet(back.next), []);
  assert.deepEqual(await offline(), []);
  await residence("moss", "active");
  await update(true);
  assert.deepEqual(await offline(), [
    { command_id: slot, status: "served", units: 1 },
  ]);
});

test("away and emergency stop invalidate live media, queue, seat grant, voice and the original visit even after a fast return", async (t) => {
  const { call, db, member, clock, url, residence } = await setup(t);
  for (const state of ["away", "stop"]) {
    const viewer = "viewer-" + state,
      waiting = "waiting-" + state;
    await member(viewer);
    await member(waiting);
    const playback = await call("", "playback", "orchard");
    assert.ok(playback.online);
    const playlist = playback.cameras[0].url;
    const live = await fetch(playlist);
    assert.equal(live.status, 200);
    const segment = (await live.text())
      .split("\n")
      .find((line) => line.startsWith("http"));
    assert.ok(segment);
    const seat = await call(viewer, "queue", "orchard", {});
    assert.equal(seat.state, "active");
    assert.ok(seat.camera_grant);
    const probe = () =>
      fetch(url + "/play/rtc", {
        method: "POST",
        headers: { authorization: "Bearer " + seat.camera_grant },
      });
    // No SDP is sent. A valid grant reaches the input type check (415).
    assert.equal((await probe()).status, 415);
    assert.equal((await call(waiting, "queue", "orchard", {})).state, "queued");
    const { ticket } = await call(viewer, "visitStart", "pip", {});
    await db.tx((sql) =>
      sql(
        "insert into voice_notes(id,user_id,day,pet,created_ms,language,duration_ms,state,pcm,transcript) values($1,$1,$2,'pip',$3,'en',100,'approved','AAA=','test')",
        [viewer, day(clock.ms), clock.ms],
      ),
    );
    clock.ms += 3000;
    if (state === "away") await residence("pip", "away");
    else await call("keeper", "stop", "pip", {});
    const hidden = await call("", "playback", "orchard");
    assert.equal(hidden.online, false);
    assert.deepEqual(hidden.cameras, []);
    for (const resource of [playlist, segment])
      assert.equal((await fetch(resource)).status, 409);
    assert.equal((await probe()).status, 403);
    for (const user of [viewer, waiting]) {
      const q = await call(user, "queueState", "orchard");
      assert.equal(q.state, "ended");
      assert.equal(
        q.end_reason,
        state === "away" ? "PET_UNAVAILABLE" : "EMERGENCY_STOP",
      );
      assert.equal(q.camera_grant, null);
      assert.equal(q.available, false);
    }
    await call(
      viewer,
      "command",
      seat.id,
      { mode: "left", command_id: "old-" + state },
      409,
    );
    await call(viewer, "visitStart", "pip", {}, 409);
    await db.tx(async (sql) => {
      assert.deepEqual(
        await sql("select ticket from watch_tickets where pet='pip'"),
        [],
      );
      assert.deepEqual(
        await one(
          sql,
          "select state,pcm,transcript from voice_notes where id=$1",
          [viewer],
        ),
        { state: "suppressed", pcm: null, transcript: null },
      );
    });
    clock.ms += 30000;
    await residence("pip", "active");
    assert.ok((await call("", "playback", "orchard")).online);
    await call(viewer, "visitFinish", "pip", { ticket }, 404);
    assert.equal((await probe()).status, 403);
    const old = await call(
      viewer,
      "command",
      seat.id,
      { mode: "left", command_id: "restored-" + state },
      409,
    );
    assert.equal(old.error.code, "SEAT_EXPIRED");
  }
});

test("a planned manual meal, a keeper proof and a delayed offline report each settle only once across reissue and retries", async (t) => {
  const due = noon + 6 * 3600000;
  const { db, clock, call, env, residence } = await setup(t, due - 45 * 60000);
  const slot = (pet: string) => pet + "-" + day(due) + "-meal";
  const layouts = [
    ["moss", "pond"],
    ["pip", "orchard"],
    ["clover", "meadow"],
  ] as const;
  const proof = { verified: true, video_base64: "A".repeat(64) };
  const sends: string[] = [];
  const worker = new Worker(
    db,
    {
      ...env,
      fleet: async (_, cmd) => {
        if (cmd) sends.push(cmd.command_id);
        return [];
      },
    },
    async () => {
      throw Error("Unexpected legacy dispatch");
    },
    async () => ({ kind: "video", media: { landscape: "test.mp4" } }),
  );
  await call("vet", "planMeal", slot("moss"), { preparation: "wet" });
  await db.tx(async (sql) => {
    for (const [pet, room] of layouts) {
      const { plan } = await fleetSnapshot(sql, "gw-" + room, clock.ms);
      assert.equal(
        plan.meals.find((m) => m.id === slot(pet))?.preparation,
        pet === "moss" ? "wet" : "automatic",
      );
      await rememberOfflinePlan(sql, plan);
    }
    assert.deepEqual(
      await sql("select * from offline_meal_plans where slot=$1", [
        slot("moss"),
      ]),
      [],
    );
  });
  clock.ms = due - 25 * 60000;
  await worker.tick();
  await db.tx(async (sql) => {
    assert.equal(
      (await one(sql, "select cause from jobs where id=$1", [slot("moss")]))
        .cause,
      "planned-wet",
    );
    for (const pet of ["pip", "clover"]) {
      const meal = await one(sql, "select * from slots where id=$1", [
        slot(pet),
      ]);
      await createJob(sql, meal, due, clock.ms, []);
      await sql(
        "update jobs set state='manual',cause='transport-timeout' where id=$1",
        [meal.id],
      );
    }
  });
  for (const [pet, room] of layouts) {
    await residence(pet, "resting");
    await residence(pet, "active");
    const snapshot = await db.tx((sql) =>
      fleetSnapshot(sql, "gw-" + room, clock.ms),
    );
    assert.ok(!snapshot.plan.meals.some((m) => m.id === slot(pet)));
  }
  clock.ms = due + 4000;
  const offline = async (pet: string, room: string, seq: number) =>
    db.tx(async (sql) => {
      const g = await fleetSnapshot(sql, "gw-" + room, clock.ms);
      await receiveFleet(
        sql,
        g,
        [
          {
            topic: "gh/demo/gw-" + room + "/" + room + "-feeder/event",
            ts_ms: clock.ms,
            version: g.config.version,
            seq,
            kind: "offline_meal",
            command_id: slot(pet),
            served_ms: due + 1000,
            units: 1,
          },
        ],
        clock.ms,
      );
    });
  // The cached plan still covers the due time. A cloud state change
  // without a signed installation acknowledgement cannot permit hand feeding.
  await call("keeper", "manualFeed", slot("pip"), proof, 404);
  await offline("pip", "orchard", 1);
  await offline("moss", "pond", 1);
  await call("keeper", "manualFeed", slot("moss"), proof);
  await offline("clover", "meadow", 1);
  await call("keeper", "manualFeed", slot("clover"), proof, 404);
  for (const [pet, room] of layouts) await offline(pet, room, 2);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(sends, []);
  await db.tx(async (sql) => {
    for (const [pet] of layouts) {
      const id = slot(pet);
      assert.deepEqual(
        await one(sql, "select state,cause from jobs where id=$1", [id]),
        {
          state: "served",
          cause: pet !== "moss" ? "offline-meal" : "manual-evidence",
        },
      );
      assert.deepEqual(
        await sql("select kind,units from ledger where job=$1 order by kind", [
          id,
        ]),
        [
          { kind: "allocated", units: 1 },
          { kind: "served", units: 1 },
        ],
      );
      assert.equal(
        (await sql("select 1 from receipts where job=$1", [id])).length,
        1,
      );
      assert.equal(
        (await sql("select 1 from manual_proofs where job=$1", [id])).length,
        pet !== "moss" ? 0 : 1,
      );
      assert.equal(
        (await sql("select 1 from hopper_dispenses where job=$1", [id])).length,
        pet !== "moss" ? 1 : 0,
      );
    }
    assert.deepEqual(
      await sql(
        "select command_id from offline_meal_reports where reason='served' order by command_id",
      ),
      [{ command_id: slot("clover") }, { command_id: slot("pip") }],
    );
  });
});

test("a superseding signed schedule retires prior grants at installation, preserving pre-installation evidence", async (t) => {
  const due = noon + 6 * 3600000;
  const { db, clock, residence } = await setup(t, due - 120000);
  for (const [pet, room, online, served] of [
    ["moss", "pond", true, due + 1000], // physical serving before revocation
    ["pip", "orchard", true, due + 5000], // old grant no longer covers the event
    ["clover", "meadow", false, due + 5000], // no new installation during an outage
  ] as const) {
    const gateway = "gw-" + room,
      topic = "gh/demo/" + gateway + "/",
      id = pet + "-" + day(due) + "-meal";
    const status = (
      version: number,
      ts_ms: number,
      seq: number,
      up: boolean,
    ) => ({ topic: topic + "status", version, ts_ms, seq, online: up });
    clock.ms = due - 120000;
    await db.tx(async (sql) => {
      const s = await fleetSnapshot(sql, gateway, clock.ms);
      await receiveFleet(
        sql,
        s,
        [status(s.config.version, clock.ms, 1, true)],
        clock.ms,
      );
    });
    clock.ms = due + 2000;
    await residence(pet, "away");
    await db.tx(async (sql) => {
      const s = await fleetSnapshot(sql, gateway, clock.ms);
      assert.deepEqual(s.plan.meals, []);
      const v = s.config.version;
      await receiveFleet(
        sql,
        s,
        [status(v, due + 4000, 2, online)],
        due + 4000,
      );
      const report = {
        topic: topic + room + "-feeder/event",
        version: v,
        ts_ms: due + 9000,
        seq: 4,
        kind: "offline_meal",
        command_id: id,
        served_ms: served,
        units: 1,
      };
      await receiveFleet(
        sql,
        s,
        [status(v, due + 9000, 3, true), report],
        due + 9000,
      );
      await receiveFleet(sql, s, [{ ...report, seq: 5 }], due + 9000);
      const allowed = pet !== "pip";
      const rows = await sql(
        "select reason from offline_meal_reports where command_id=$1",
        [id],
      );
      assert.deepEqual(
        rows,
        [{ reason: allowed ? "served" : "no_authorization" }],
        pet,
      );
      for (const q of [
        "select 1 from jobs where id=$1 and state='served'",
        "select 1 from ledger where job=$1 and kind='served'",
        "select 1 from hopper_dispenses where job=$1",
        "select 1 from device_commands where id=$1",
      ])
        assert.equal((await sql(q, [id])).length, Number(allowed), pet);
    });
  }
});

test("a regular meal stalled overnight cannot displace or duplicate the next service day's cached portion", async (t) => {
  const due = noon + 6 * 3600000;
  const { db, env, clock, member, call } = await setup(t, due - 5 * 60000);
  const first = "moss-" + day(due) + "-meal",
    second = "moss-" + day(due + DAY) + "-meal";
  const sends: string[] = [];
  const worker = new Worker(
    db,
    { ...env, fleet: undefined },
    async (j) => {
      sends.push(j.id);
      return { status: "served", units: 1 };
    },
    async () => ({ kind: "video", media: { landscape: "test.mp4" } }),
  );
  await member("legacy-member");
  const order = await historicalMeal(db, "legacy-member", first, clock.ms);
  await call("legacy-member", "pay", order.id, {}, 410);
  assert.equal(
    (await call("legacy-member", "joinMeal", first, {})).joined,
    true,
  );
  await call("admin", "fleetMaintenance", "pond", {
    enabled: true,
    revision: 1,
  });
  clock.ms = due + 100;
  await worker.tick();
  assert.equal(
    (
      await db.tx((sql) =>
        one(sql, "select state from jobs where id=$1", [first]),
      )
    ).state,
    "queued",
  );
  clock.ms = due + 14 * 3600000;
  await call("admin", "staffLogin", "", {
    role: "admin",
    password: env.staffKeys.admin,
  });
  await call("admin", "fleetMaintenance", "pond", {
    enabled: false,
    revision: 2,
  });
  await worker.tick();
  const plan = await db.tx((sql) => fleetSnapshot(sql, "gw-pond", clock.ms));
  assert.ok(plan.plan.meals.some((s) => s.id === second));
  await db.tx((sql) => rememberOfflinePlan(sql, plan.plan));
  clock.ms = due + DAY + 2000;
  await db.tx(async (sql) => {
    const current = await fleetSnapshot(sql, "gw-pond", clock.ms);
    await receiveFleet(
      sql,
      current,
      [
        {
          topic: "gh/demo/gw-pond/pond-feeder/event",
          ts_ms: clock.ms,
          seq: 1,
          version: current.config.version,
          kind: "offline_meal",
          command_id: second,
          served_ms: clock.ms - 1000,
          units: 1,
        },
      ],
      clock.ms,
    );
  });
  await worker.tick();
  await worker.tick();
  assert.deepEqual(
    sends.filter((id) => id === first || id === second),
    [],
  );
  await db.tx(async (sql) => {
    assert.deepEqual(
      await sql("select job from hopper_dispenses where pet='moss'"),
      [{ job: second }],
    );
    assert.equal(
      (await one(sql, "select state from jobs where id=$1", [first])).state,
      "refunded",
    );
    const refunded = await one(
      sql,
      "select state,refunded_minor from orders where id=$1",
      [order.id],
    );
    assert.equal(refunded.state, "refunded");
    assert.equal(refunded.refunded_minor, order.amount_minor);
    assert.deepEqual(
      await sql(
        "select j.id from jobs j join ledger l on l.job=j.id where j.pet='moss' and l.kind='served'",
      ),
      [{ id: second }],
    );
  });
});
