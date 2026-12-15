import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import type {
  WaterState,
  WaterSettings,
} from "../packages/contracts/water-change";
import { DAY, nonce, uuid } from "../services/api/base";
import { server } from "../services/api/server";
import { waterPoll } from "../services/api/water-change";
import { garden } from "./companion-fixture";

const full: WaterState = {
  boot: "010203040506abcd",
  seq: 1,
  phase: "idle",
  run: null,
  fault: null,
  ready: true,
  lowWet: true,
  highWet: true,
  leak1: false,
  leak2: false,
  freshLow: false,
  wasteHigh: false,
  tankHigh: false,
  drain: false,
  fill: false,
  elapsedMs: 0,
};
const verified: WaterSettings = {
  commissioned: true,
  scheduled: false,
  days: 2,
  time: "02:00",
  drainSec: 32,
  fillSec: 48,
};

async function controller(f: Awaited<ReturnType<typeof garden>>) {
  const kit = uuid(),
    asset = "water-" + uuid();
  const data = {
    phase: "active",
    profile: "water",
    parts: [{ asset, role: "use" }],
  };
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    kit,
    JSON.stringify(data),
  ]);
  await f.rows("insert into equipment_assets values($1,'GH-003',$2)", [
    asset,
    JSON.stringify({
      state: "installed",
      inventory: { in_stock: true, condition: "normal" },
    }),
  ]);
  const read = async () => (await f.api("admin", "unitWaterRead", kit)).unit;
  const pair = (revision: number, status = 200) =>
    f.api("admin", "unitWaterPair", kit, { asset, revision }, status);
  assert.equal(await read(), null);
  const { key } = await pair(0);
  const auth = "Bearer " + key;
  let seq = 0;
  const poll = (
    patch: Partial<WaterState> = {},
    enabled = true,
    time = 2000,
  ) => {
    f.advance(time);
    return f.db.tx((sql) =>
      waterPoll(
        sql,
        kit,
        auth,
        { at: f.now, state: { ...full, seq: ++seq, ...patch }, enabled },
        f.now,
      ),
    );
  };
  const save = (revision = 1, settings = verified, status = 200) =>
    f.api("admin", "unitWaterSave", kit, { revision, settings }, status);
  const start = (request = uuid(), status = 200, revision = 2) =>
    f.api(
      "admin",
      "unitWaterStart",
      kit,
      { revision, boot: full.boot, request },
      status,
    );
  const stop = () => f.api("admin", "unitWaterStop", kit);
  return { kit, asset, auth, read, pair, poll, save, start, stop };
}
test("water controller, authority, commissioning, one delivery and physical completion", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  await f.staff("keeper");
  const w = await controller(f);
  await f.api("keeper", "unitWaterRead", w.kit, {}, 403);
  await f.api("keeper", "unitWaterStop", w.kit, {}, 403);
  await f.api(
    "admin",
    "unitWaterPair",
    w.kit,
    { asset: "other", revision: 1 },
    409,
  );
  assert.equal((await w.read()).online, false);
  assert.equal((await w.read()).settings.commissioned, false);
  await w.start(uuid(), 409, 1);
  await w.poll({ phase: "locked", ready: false }, false);
  await w.save(1, verified, 409);
  await w.poll({}, false);
  await w.save(1, verified, 409);
  await w.poll();
  await w.save(1, { ...verified, drainSec: 121 }, 422);
  await w.save(1, { ...verified, scheduled: true, commissioned: false }, 409);
  await w.save();
  await w.save(1, verified, 409);
  const r = uuid();
  await w.start(r);
  await w.start(r);
  await w.start(uuid(), 409);
  assert.equal((await w.read()).canStart, false);
  const cmd = await w.poll();
  assert.deepEqual(cmd, {
    op: "start",
    seq: 4,
    boot: full.boot,
    run: r,
    drainSec: 32,
    fillSec: 48,
  });
  assert.equal((await w.poll()).op, "heartbeat");
  const cycle = { run: r, ready: false };
  assert.equal(
    (
      await w.poll({
        ...cycle,
        phase: "drain",
        drain: true,
        highWet: false,
        elapsedMs: 1500,
      })
    ).op,
    "heartbeat",
  );
  await w.pair(2, 409);
  await w.save(2, verified, 409);
  assert.equal((await w.read()).history[0].status, "running");
  await w.poll({
    ...cycle,
    phase: "settle",
    highWet: false,
    lowWet: false,
    elapsedMs: 3500,
  });
  await w.poll({
    ...cycle,
    phase: "fill",
    fill: true,
    highWet: false,
    elapsedMs: 5500,
  });
  await w.poll({ ...cycle, phase: "done", elapsedMs: 7600 });
  const u = await w.read();
  assert.equal(u.history.length, 1);
  assert.equal(u.history[0].status, "done");
  assert.equal(u.history[0].elapsedMs, 7600);
  assert.equal(u.canStart, false);
  assert.ok(!JSON.stringify(u).includes(w.auth.slice(7)));
  await w.start(r);
  await w.start(uuid(), 409);
  const next = await w.pair(2);
  assert.notEqual(next.key, w.auth.slice(7));
  await assert.rejects(w.poll(), /UNAUTHORIZED/);
  assert.equal((await w.read()).history[0].id, r);
});
test("water stop is latched until locked feedback; removal or unsafe input cancels authority", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const w = await controller(f);
  await w.poll();
  await w.save();
  await w.start();
  await w.stop();
  assert.equal((await w.poll()).op, "stop");
  assert.equal((await w.read()).history[0].status, "cancelled");
  assert.equal((await w.poll()).op, "stop");
  await w.poll({ phase: "locked", ready: false });
  assert.equal((await w.read()).stopPending, false);
  await w.poll();
  await w.save(3);
  const run = uuid();
  await w.start(run, 200, 4);
  assert.equal((await w.poll()).op, "start");
  const busy: Partial<WaterState> = {
    phase: "drain",
    ready: false,
    run,
    drain: true,
  };
  await w.poll(busy);
  await f.rows(
    "update gh_unit_kits set data=jsonb_set(data,'{phase}','\"paused\"') where id=$1",
    [w.kit],
  );
  assert.equal((await w.poll(busy)).op, "stop");
  await w.poll({ run, phase: "fault", fault: "stopped", ready: false });
  const u = await w.read();
  assert.equal(u.installed, false);
  assert.equal(u.history[0].status, "stopped");
  assert.equal(u.settings.commissioned, false);
  assert.equal(u.stopPending, false);
  for (const risk of [
    "tankHigh",
    "freshLow",
    "wasteHigh",
    "leak1",
    "leak2",
    "lowWet",
  ]) {
    const c = await controller(f);
    await c.poll();
    await c.save();
    await c.start();
    const result = await c.poll({ [risk]: risk !== "lowWet" });
    assert.notEqual(result.op, "start", risk);
    assert.equal((await c.read()).settings.commissioned, false);
  }
});
test("scheduled slots use China local time, never replay after disconnect, and reject stale reports", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const w = await controller(f);
  await w.poll();
  const settings = { ...verified, scheduled: true };
  await w.save(1, settings);
  const at = Date.parse("2026-12-10T18:00:00Z");
  assert.equal((await w.read()).nextAt, at);
  while (f.now < at - 2000)
    assert.equal(
      (await w.poll({}, true, Math.min(5000, at - 2000 - f.now))).op,
      "heartbeat",
    );
  const due = await w.poll();
  assert.equal(due.op, "start");
  assert.ok("run" in due);
  assert.equal((await w.read()).nextAt, at + 2 * DAY);
  const run = due.run!;
  await w.poll({ phase: "drain", drain: true, run, ready: false });
  await w.poll({ phase: "done", run, elapsedMs: 4000, ready: false });
  assert.equal((await w.read()).history[0].source, "schedule");
  f.advance(2 * DAY);
  assert.equal((await w.read()).online, false);
  await w.start(uuid(), 409);
  assert.equal((await w.poll()).op, "heartbeat");
  const u = await w.read();
  assert.equal(u.history[0].status, "skipped");
  assert.equal(u.settings.scheduled, false);
  assert.equal(u.nextAt, null);
  const report = (at: number, state: object) =>
    f.db.tx((sql) =>
      waterPoll(sql, w.kit, w.auth, { at, state, enabled: true }, f.now),
    );
  await assert.rejects(report(f.now + 1, full), /WATER_STALE/);
  await assert.rejects(
    report(f.now + 10_000, { ...full, seq: 500 }),
    /WATER_STALE/,
  );
  await assert.rejects(
    report(f.now + 1, { ...full, seq: 500, fill: "false" }),
    /INVALID_INPUT/,
  );
});
test("lost start, reboot, stale authorization and unsolicited pump output fail closed", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const w = await controller(f);
  await w.poll();
  await w.save();
  await w.start();
  await w.poll();
  f.advance(9000);
  assert.equal((await w.read()).history[0].status, "unknown");
  const reboot = { boot: "0123456789abcdef" };
  assert.equal((await w.poll(reboot)).op, "stop");
  const u = await w.read();
  assert.equal(u.settings.commissioned, false);
  assert.equal(u.history[0].status, "unknown");
  await w.poll({ ...reboot, phase: "locked", ready: false });
  assert.equal(
    (await w.poll({ ...reboot, drain: true, fill: true })).op,
    "stop",
  );
  const v = await controller(f);
  await v.poll();
  await v.save();
  await v.start();
  await v.poll({}, true, 8000);
  assert.equal((await v.read()).history[0].status, "cancelled");
});
test("only the exact paired USB ingress allows origin-less PUT behind the staff TLS proxy", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const w = await controller(f);
  const origin = "https://staff.invalid";
  const app = await server(f.db, f.env, ".", {
    staffOrigin: origin,
    mobile: true,
  });
  await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const host = await app.getUrl();
  const put = (
    key: string,
    code: number,
    path: string = w.kit,
    headers: Record<string, string> = {},
  ) =>
    new Promise<void>((resolve, reject) => {
      const req = request(
        host + "/app/v1/water-change/" + path,
        {
          method: "PUT",
          headers: {
            Host: "staff.invalid",
            Authorization: key,
            "Content-Type": "application/json",
            ...headers,
          },
        },
        (res) => {
          res.resume();
          if (res.statusCode !== code)
            reject(
              new Error("Unexpected status " + res.statusCode + " for " + path),
            );
          else resolve();
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ at: f.now, enabled: false, state: full }));
    });
  await put("Bearer " + nonce(), 401);
  await put(w.auth, 401, uuid());
  await put(w.auth, 403, w.kit, { Origin: "https://other.invalid" });
  await put(w.auth, 403, w.kit + "/unrecognized");
  await put(w.auth, 200);
  await put(w.auth, 409);
});
test("a controller can be transferred only after explicit release; old keys and revisions expire", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const w = await controller(f);
  const release = (revision: number, status = 200) =>
    f.api(
      "admin",
      "unitWaterUnpair",
      w.kit,
      { confirmed: true, revision },
      status,
    );
  await w.poll();
  await w.save();
  await release(2, 409);
  await w.stop();
  await w.poll({ phase: "locked", ready: false });
  await release(3);
  assert.equal(await w.read(), null);
  await assert.rejects(w.poll(), /UNAUTHORIZED/);
  const { revision } = await w.pair(0);
  assert.ok(revision > 3);
  await w.save(2, verified, 409);
  await release(3, 409);
  assert.equal((await w.read()).online, false);
  await f.rows(
    "update equipment_assets set data=jsonb_set(data,'{maintenance_due}','\"2026-11-01\"') where id=$1",
    [w.asset],
  );
  assert.equal((await w.read()).installed, false);
});
