import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { garden } from "./companion-fixture";
import { nonce, sha, uuid } from "../services/api/base";
import { server } from "../services/api/server";
import {
  feederReport,
  smartFeeder,
  syncSmartFeeder,
} from "../services/api/unit-feeder";
import { binding, context } from "../services/api/keeper-routine";
import { edgePoll } from "../services/api/unit-power";

const asset = "GH-040-0001",
  device = "fixture-usb";
const unit = { name: "隔离缸" };
const hardware = {
  state: "installed",
  location: unit.name + " · 涂鸦喂食器 · " + device,
  inventory: { in_stock: true, condition: "unchecked" },
};

async function fixture(t: test.TestContext, selected = false) {
  const f = await garden(t);
  const kit = uuid();
  const parts = selected ? [{ asset, role: "use" }] : [];
  await f.staff("admin");
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    kit,
    JSON.stringify({ unit, phase: "active", parts }),
  ]);
  await f.rows("insert into equipment_assets values($1,'GH-040',$2)", [
    asset,
    JSON.stringify(hardware),
  ]);
  const read = () => f.api("admin", "unitPowerRead", kit);
  const pair = (status = 200) =>
    f.api("admin", "unitPowerFeederPair", kit, { asset, device }, status);
  return { f, kit, read, pair };
}

test("independent monitor preserves keeper consent, rejects invalid installations and never claims a feed", async (t) => {
  const { f, kit, read, pair } = await fixture(t);
  const other = uuid();
  const assign = (id: string, parts: object[]) =>
    f.rows(
      "update gh_unit_kits set data=jsonb_set(data,'{parts}',$2::jsonb) where id=$1",
      [id, JSON.stringify(parts)],
    );
  const use = [{ asset, role: "use" }];
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    other,
    JSON.stringify({ unit: { name: "另一缸" }, phase: "draft", parts: use }),
  ]);
  await pair(409);
  await assign(other, []);
  await assign(kit, [{ asset, role: "spare" }]);
  await pair(409);
  await assign(kit, []);
  await f.staff("keeper");
  await f.api("keeper", "unitPowerFeederPair", kit, { asset, device }, 403);
  await f.api("admin", "unitPowerFeederPair", other, { asset, device }, 409);
  await f.api(
    "admin",
    "unitPowerFeederPair",
    kit,
    { asset, device, local_key: "unused" },
    422,
  );
  assert.deepEqual(await read(), { unit: null, feeder: null });

  await f.rows(
    "insert into gh_keeper_plans(kit_id,revision,enabled_by,enabled_at,binding,updated_ms) values($1,1,'admin',$2,'unchanged',$2)",
    [kit, f.now],
  );
  const { key } = await pair();
  assert.deepEqual(await pair(), { key });
  const telemetry = async () => {
    const { control, history, ...reading } = (await read()).feeder;
    assert.equal(control.canFeed, false);
    assert.deepEqual(history, []);
    return reading;
  };
  assert.deepEqual(await telemetry(), { asset, observed: 0, on: null });
  assert.deepEqual(await f.rows("select key_hash from gh_unit_feeder"), [
    { key_hash: sha(key) },
  ]);
  assert.equal(
    (await f.rows("select * from audit where action='unit_feeder_pair'"))
      .length,
    1,
  );
  assert.deepEqual(
    await f.rows(
      "select enabled_by,binding,revision from gh_keeper_plans where kit_id=$1",
      [kit],
    ),
    [{ enabled_by: "admin", binding: "unchanged", revision: 1 }],
  );

  const report = (fields: object = {}) =>
    f.db.tx((sql) =>
      feederReport(
        sql,
        "Bearer " + key,
        { asset, at: f.now, on: false, ...fields },
        f.now,
      ),
    );
  await assert.rejects(
    f.db.tx((sql) => edgePoll(sql, "Bearer " + key, {}, f.now)),
    /EDGE_KEY/,
  );
  await assert.rejects(report({ asset: "GH-040-0002" }), /INSTALLATION/);
  await assert.rejects(report({ at: f.now - 15000 }), /FEEDER_STALE/);
  await assert.rejects(report({ at: f.now + 2001 }), /FEEDER_STALE/);
  assert.deepEqual(await report(), { ok: true });
  const observed = f.now;
  await assert.rejects(report({ on: true }), /FEEDER_STALE/);
  await assert.rejects(report({ at: f.now - 1, on: true }), /FEEDER_STALE/);
  assert.deepEqual(await telemetry(), { asset, observed, on: false });
  f.advance(15000);
  assert.deepEqual(await telemetry(), { asset, observed, on: null });
  await report({ on: true });
  assert.deepEqual(await telemetry(), { asset, observed: f.now, on: true });
  const { plan } = await f.api("admin", "keeperPlanRead", kit);
  const meal = plan.tasks.find(
    (task: { title: string }) => task.title === "喂养与进食观察",
  );
  assert.equal(meal.mode, "人工");
  assert.match(meal.detail, /不触发投喂/);
  assert.deepEqual(await f.rows("select * from gh_unit_switch_requests"), []);
  assert.deepEqual(await f.rows("select * from gh_keeper_runs"), []);
  assert.deepEqual(await f.rows("select * from gh_keeper_memory"), []);

  const reject = async () => {
    f.advance(1);
    await assert.rejects(report(), /INSTALLATION/);
    assert.equal((await read()).feeder, null);
    await pair(409);
  };
  for (const change of [
    { state: "disabled" },
    { location: "已移走" },
    { inventory: { in_stock: false, condition: "normal" } },
    { inventory: { in_stock: true, condition: "fault" } },
  ]) {
    await f.rows("update equipment_assets set data=$2 where id=$1", [
      asset,
      JSON.stringify({ ...hardware, ...change }),
    ]);
    await reject();
  }
  await f.rows("update equipment_assets set data=$2 where id=$1", [
    asset,
    JSON.stringify(hardware),
  ]);
  await assign(other, use);
  await reject();
  await assign(other, []);
  await f.rows(
    "update gh_unit_kits set data=jsonb_set(data,'{phase}','\"paused\"') where id=$1",
    [kit],
  );
  await reject();
});

test("ECS feeder endpoint requires its own key, strict samples, same origin and continued part membership", async (t) => {
  const { f, kit, pair, read } = await fixture(t, true);
  const { key } = await pair();
  const origin = "https://staff.invalid";
  const app = await server(f.db, f.env, ".", {
    staffOrigin: origin,
    mobile: true,
  });
  await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const url = (await app.getUrl()) + "/app/v1/feeder-edge";
  const post = (
    status: number,
    extra: object = {},
    token = key,
    from = origin,
  ) =>
    new Promise<void>((resolve, reject) => {
      const req = request(
        url,
        {
          method: "POST",
          headers: {
            Host: "staff.invalid",
            Origin: from,
            "Content-Type": "application/json",
            Authorization: "Bearer " + token,
          },
        },
        (res) => {
          let payload = "";
          res.setEncoding("utf8");
          res.on("data", (b) => (payload += b));
          res.on("end", () => {
            try {
              assert.equal(res.statusCode, status, payload);
              if (status === 200)
                assert.deepEqual(JSON.parse(payload), { ok: true });
              resolve();
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ asset, at: f.now, on: true, ...extra }));
    });
  await post(403, {}, key, "https://other.invalid");
  await post(401, {}, nonce());
  await post(422, { on: 1 });
  await post(422, { command: "on" });
  await post(200);
  assert.equal((await read()).feeder.on, true);
  await f.rows(
    "update gh_unit_kits set data=jsonb_set(data,'{parts}','[]') where id=$1",
    [kit],
  );
  f.advance(1);
  await post(403);
  assert.equal((await read()).feeder, null);
  await pair(409);
});

const remote = {
  seconds: 1,
  dailyLimit: 2,
  minGapMinutes: 30,
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  times: [] as string[],
  automatic: false,
  remote: true,
};
async function controls(t: test.TestContext) {
  const { f, kit, pair, read } = await fixture(t);
  const { key } = await pair();
  const status = async () => (await read()).feeder.control;
  const action = (
    kind: string,
    revision: number,
    fields: object = {},
    code = 200,
    request = uuid(),
  ) =>
    f.api(
      "admin",
      "unitPowerFeederAction",
      kit,
      { kind, revision, request, ...fields },
      code,
    );
  const save = (
    revision: number,
    plan: object = remote,
    code = 200,
    confirmed = true,
  ) => action("save", revision, { plan, confirmed }, code);
  const poll = async (ms = 1, fields: object = {}) => {
    f.advance(ms);
    const result = await f.db.tx((sql) =>
      feederReport(
        sql,
        "Bearer " + key,
        { asset, at: f.now, v: 2, pulse: 1, on: false, ...fields },
        f.now,
      ),
    );
    return "command" in result ? result.command : null;
  };
  const acknowledge = (id: string, status = "off", extra: object = {}) =>
    poll(1200, { receipt: { id, status }, ...extra });
  const at = (time: string) =>
    f.advance(Date.parse("2026-12-" + time + "+08:00") - f.now);
  return { f, kit, action, status, save, poll, acknowledge, at };
}

async function keeperControls(t: test.TestContext) {
  const base = await controls(t);
  const { f, kit, at } = base;
  at("11T09:59:57");
  await f.rows(
    `update gh_unit_kits set data=jsonb_set(data,'{unit,species}',to_jsonb('东部锦龟'::text)) where id=$1`,
    [kit],
  );
  await f.rows(
    `insert into equipment_assets values ('strip','GH-039','{}'),('bask','GH-030','{}')`,
  );
  await f.rows(
    `insert into gh_unit_power(kit_id,strip,device,assets,key_hash,basking_asset) values($1,'strip','fixture-strip','[]','unused','bask')`,
    [kit],
  );
  const show = () => f.db.tx((sql) => smartFeeder(sql, kit, f.now));
  const pause = () =>
    f.db.tx((sql) => syncSmartFeeder(sql, kit, f.now, 0, null));
  const manual = () =>
    f.db.tx(async (sql) => {
      const { revision, schedule } = await context(sql, kit);
      const data = {
        ...schedule,
        smart: {
          baskOn: "09:00",
          baskOff: "19:00",
          weekdays: [5],
          extraTimes: [],
          feed: false,
          devices: { light: false, bask: false, oxygen: false },
        },
      };
      await sql(
        `insert into gh_keeper_plans(kit_id,revision,data,updated_ms)
        values($1,$2,$3,$4) on conflict(kit_id) do update set revision=$2,data=$3,
          enabled_by=null,enabled_at=null,binding=null`,
        [kit, revision + 1, JSON.stringify(data), f.now],
      );
      await syncSmartFeeder(sql, kit, f.now, revision + 1, "manual");
    });
  const apply = (feederRevision: number, extraTimes: string[]) =>
    f.db.tx(async (sql) => {
      const { row, revision, schedule } = await context(sql, kit);
      const meal = {
        feederRevision,
        mealAt: "10:00",
        extraTimes,
        weekdays: [5],
      };
      const data = {
        ...schedule,
        mealAt: meal.mealAt,
        smart: {
          baskOn: "09:00",
          baskOff: "19:00",
          weekdays: meal.weekdays,
          extraTimes,
          feed: true,
        },
      };
      await sql(
        `insert into gh_keeper_plans(kit_id,revision,data,enabled_by,enabled_at,binding,updated_ms)
        values($1,$2,$3,'admin',$4,$5,$4) on conflict(kit_id) do update set revision=$2,data=$3,
          enabled_by='admin',enabled_at=$4,binding=$5`,
        [kit, revision + 1, JSON.stringify(data), f.now, binding(row, data)],
      );
      await syncSmartFeeder(sql, kit, f.now, revision + 1, meal);
    });
  return { ...base, show, pause, manual, apply };
}

test("keeper meals retain the original ceiling, gap, duration and staff stop across edits", async (t) => {
  const { f, kit, action, status, save, poll, show, pause, apply } =
    await keeperControls(t);
  const four = ["12:00", "14:00", "16:00"];
  await poll(1, { halfSecond: true });
  await assert.rejects(apply(0, []), /FEEDER_UNSAFE/);
  const source = { ...remote, seconds: 0.5, minGapMinutes: 120 };
  await save(0, source);
  await assert.rejects(apply(1, four), /FEEDER_PLAN/);
  await assert.rejects(apply(1, ["11:30"]), /FEEDER_GAP/);
  await save(1, { ...source, dailyLimit: 6 });
  await assert.rejects(apply(1, four), /FEEDER_STALE/);
  await assert.rejects(apply(2, [...four, "18:00"]), /FEEDER_PLAN/);
  await apply(2, ["12:00"]);
  assert.equal((await status()).plan.dailyLimit, 2);
  assert.equal((await show())?.dailyLimit, 6);
  await pause();
  assert.equal((await show())?.active, false);
  await apply(4, four);
  const linked = await status();
  assert.ok(linked.linked && linked.active);
  assert.equal(linked.plan.seconds, 0.5);
  assert.equal(linked.plan.dailyLimit, 4);
  assert.equal(linked.plan.minGapMinutes, 120);
  assert.ok(linked.canFeed && linked.plan.remote);
  assert.equal(linked.manualLimit, null);
  assert.equal(linked.manualIndependent, true);
  await f.rows(
    "update gh_keeper_plans set revision=revision+1 where kit_id=$1",
    [kit],
  );
  const stale = await status();
  assert.equal(stale.plan.automatic, false);
  assert.equal(stale.canSetAutomatic, false);
  await action("autoOn", 5, {}, 409);
  assert.equal(await poll(3100, { halfSecond: true }), null);
  assert.equal((await show())?.active, false);
  assert.equal((await status()).canSetAutomatic, false);
  await action("autoOn", 6, {}, 409);
  await save(6, source);
  await pause();
  assert.equal((await show())?.linked, false);
  assert.deepEqual((await status()).plan, source);
  await action("stop", 7);
  const stop = await poll(1, { halfSecond: true });
  assert.equal(stop?.kind, "stop");
  await poll(300, {
    halfSecond: true,
    receipt: { id: stop!.id, status: "off" },
  });
  await assert.rejects(apply(8, []), /FEEDER_UNSAFE/);
});

test("manual mode preserves the timetable and authorized hand feeding across keeper changes", async (t) => {
  const {
    save,
    poll,
    status,
    action,
    acknowledge,
    manual,
    pause,
    show,
    apply,
  } = await keeperControls(t);
  await poll();
  const original = {
    ...remote,
    weekdays: [2, 5],
    dailyLimit: 3,
    automatic: true,
    times: ["10:00", "13:00"],
    reserveAutomatic: true,
  };
  await save(0, original);
  assert.equal((await show())?.remote, true);
  await pause();
  assert.deepEqual((await status()).plan, original);
  await manual();
  const switched = await status();
  assert.ok(switched.canFeed && switched.plan.remote);
  assert.equal(switched.plan.automatic, false);
  assert.deepEqual(switched.plan.times, original.times);
  assert.deepEqual(switched.plan.weekdays, original.weekdays);
  assert.equal(switched.manualLimit, null);
  assert.equal(await poll(3100), null);
  await apply(2, ["13:00"]);
  assert.equal((await show())?.remote, true);
  assert.equal((await status()).canFeed, true);
  await action("feed", 3);
  const command = await poll();
  assert.equal(command?.seconds, 1);
  await acknowledge(command!.id);
  await manual();
  await pause();
  const restored = await status();
  assert.equal(restored.revision, 4);
  assert.deepEqual(restored.plan.weekdays, [5]);
  assert.deepEqual(restored.plan.times, original.times);
  assert.equal(restored.manualUsed, 1);
  assert.equal(restored.canFeed, true);
  await action("feed", 4);
  await acknowledge((await poll())!.id);
  await action("autoOn", 4);
  assert.equal((await status()).plan.automatic, true);
  assert.equal(await poll(), null);
});

test("a keeper timer can be disabled and rearmed without detaching or granting new privileges to old plans", async (t) => {
  const { f, kit, action, status, save, poll, acknowledge, show, apply, at } =
    await keeperControls(t);
  await poll();
  await save(0, {
    ...remote,
    automatic: true,
    reserveAutomatic: true,
    times: ["10:00", "13:00"],
  });
  await apply(1, ["13:00"]);
  const original = await show();
  assert.ok(original?.active && original.remote);
  await action("autoOff", 2);
  const disabled = await show();
  assert.ok(disabled?.linked && !disabled.active && !disabled.automatic);
  assert.deepEqual(disabled.times, original.times);
  assert.equal(await poll(3100), null);
  await action("feed", 3);
  await acknowledge((await poll())!.id);
  await action("autoOn", 3);
  const restarted = await show();
  assert.ok(restarted?.linked && restarted.active && restarted.remote);
  assert.equal(await poll(), null);
  at("11T12:59:58");
  await poll();
  const scheduled = await poll(2100);
  assert.equal(scheduled?.kind, "feed");
  await acknowledge(scheduled!.id);
  assert.equal((await status()).canFeed, true);

  // Older keeper grants don't contain evidence of manual authorization.
  await f.rows(
    "update gh_unit_feeder set approval=array_to_string((string_to_array(approval,':'))[1:4], ':') where kit_id=$1",
    [kit],
  );
  await action("autoOff", 4);
  assert.equal((await status()).canFeed, false);
  await action("autoOn", 5);
  assert.equal((await show())?.active, true);
  assert.equal((await show())?.remote, false);
  await action("feed", 6, {}, 409);
});

test("manual mode cannot create or resurrect remote permission after an admin pause or stop", async (t) => {
  const { save, poll, status, action, acknowledge, manual, show, apply } =
    await keeperControls(t);
  await poll();
  await save(0, {
    ...remote,
    remote: false,
    automatic: true,
    times: ["10:00"],
  });
  await manual();
  assert.equal(await poll(3100), null);
  assert.equal((await show())?.remote, false);
  await action("feed", 2, {}, 409);
  await apply(2, []);
  assert.equal((await show())?.active, true);
  await manual();
  assert.equal((await status()).plan.remote, false);
  await save(4);
  await action("pause", 5);
  await manual();
  assert.equal((await show())?.remote, false);
  await save(6);
  await apply(7, []);
  await action("stop", 8);
  const stop = await poll();
  assert.equal(stop?.kind, "stop");
  await acknowledge(stop!.id);
  await manual();
  assert.equal((await status()).canFeed, false);
  await assert.rejects(apply(9, []), /FEEDER_UNSAFE/);
});

test("a new refusal prevents queued and subsequent manual feeds", async (t) => {
  const { f, kit, save, poll, status, action, manual } =
    await keeperControls(t);
  await f.rows(
    `update gh_trial_pets set kit_id=$1,content=jsonb_set(content,'{members}','[]') where id='painted-1'`,
    [kit],
  );
  await poll();
  await save(0, { ...remote, times: ["10:00"] });
  await manual();
  await action("feed", 2);
  await f.rows(
    `insert into gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
    values('painted-1',$1,'individual','fixture','refused',$2,'{"meal":"观察到拒食"}')`,
    [kit, f.now],
  );
  assert.equal(await poll(), null);
  const held = await status();
  assert.equal(held.usedCount, 0);
  assert.match(held.reason, /拒食/);
  assert.match(held.automaticReason, /拒食/);
  await action("autoOn", 2, {}, 409);
  await action("feed", 2, {}, 409);
});

test("1-second manual pulses require confirmation, fresh matching hardware and dedupe across edits", async (t) => {
  const { f, action, status, save, poll, acknowledge } = await controls(t);
  await save(0, remote, 409);
  await save(0, { ...remote, remote: false }, 200, false);
  await poll(1, { pulse: null });
  await save(1, remote, 409);
  await poll(1, { pulse: 2 });
  await save(1, remote, 409);
  await poll();
  await save(1, remote, 409, false);
  for (const invalid of [
    { seconds: 2 },
    { dailyLimit: 13 },
    { minGapMinutes: -1 },
    { weekdays: [] },
    { weekdays: [1, 1] },
    { automatic: true },
    { times: ["01:00", "01:00"] },
    { minGapMinutes: 0, automatic: true, times: ["11:00", "11:00"] },
    { automatic: true, times: ["23:55", "00:05"] },
  ])
    await save(1, { ...remote, ...invalid }, 422);
  await save(1);
  assert.equal((await status()).canFeed, true);
  const req = uuid();
  await action("feed", 2, {}, 200, req);
  await action("feed", 2, {}, 200, req);
  await action("stop", 2, {}, 409, req);
  await action("feed", 2, {}, 409);
  assert.equal((await status()).pending, true);
  const cmd = await poll(5000);
  assert.deepEqual(cmd, {
    id: req,
    kind: "feed",
    seconds: 1,
    expires: f.now + 7000,
  });
  assert.equal(await poll(200, { on: true, pulse: null }), null);
  assert.equal((await status()).review, false);
  await acknowledge(req);
  await action("feed", 2, {}, 200, req);
  assert.equal(await poll(), null);
  assert.equal((await status()).usedCount, 1);
  await save(2, { ...remote, minGapMinutes: 15, dailyLimit: 12 });
  await action("feed", 3);
  const next = await poll();
  assert.ok(next);
  await acknowledge(next.id);
  const c = await status();
  assert.equal(c.usedCount, 2);
  assert.equal(c.canFeed, true);
  await action("pause", 3);
  assert.equal((await status()).canFeed, false);
  await save(4);
  assert.equal((await status()).canFeed, true);
});

test("Beijing automation only crosses future slots while online; manual feeds ignore the automatic gap and weekday", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  const plan = { ...remote, automatic: true, times: ["02:00", "23:55"] };
  at("11T01:59:55");
  await poll();
  await save(0, plan);
  const cmd = await poll(5100);
  assert.equal(cmd?.seconds, 1);
  assert.equal(await poll(), null);
  await acknowledge(cmd!.id);
  await action("feed", 1);
  await acknowledge((await poll())!.id);
  assert.equal((await status()).usedCount, 2);
  at("11T23:54:59");
  await poll();
  const second = await poll(1200);
  assert.equal(second?.kind, "feed");
  await acknowledge(second!.id);
  assert.equal((await status()).usedCount, 3);
  at("11T23:59:59");
  await poll();
  await action("feed", 1);
  const midnight = await poll(1500);
  assert.equal(midnight?.kind, "feed");
  await acknowledge(midnight!.id);
  assert.equal((await status()).usedCount, 1);
  assert.equal((await status()).manualUsed, 1);
  at("12T02:00:04");
  assert.equal(await poll(), null);
  assert.equal(await poll(5000), null);
  await save(1, plan);
  assert.equal(await poll(5000), null);
  assert.equal((await status()).usedCount, 1);
  await save(2, { ...plan, weekdays: [5], times: ["12:00"] });
  at("12T11:59:58");
  await poll();
  assert.equal(await poll(2300), null);
  await action("feed", 3);
  await acknowledge((await poll())!.id);
  await save(3, plan);
  at("12T23:54:58");
  await poll();
  await action("feed", 4);
  const manual = await poll(100);
  await acknowledge(manual!.id);
  const evening = await poll(2000);
  assert.equal(evening?.kind, "feed");
  await acknowledge(evening!.id);
  assert.equal((await status()).usedCount, 4);
  assert.equal((await status()).manualUsed, 3);
});

test("uncertain pulses and anomalous switch state lock out feeding; stop cancels or preempts and never refunds", async (t) => {
  const { action, status, save, poll, acknowledge } = await controls(t);
  await poll();
  await save(0);
  await action("feed", 1);
  await action("stop", 0);
  const stop = await poll(100, { on: true, pulse: null });
  assert.equal(stop?.kind, "stop");
  assert.equal(stop?.seconds, 0);
  await acknowledge(stop!.id);
  assert.equal((await status()).usedCount, 0);
  await save(2);
  await action("feed", 3);
  const feed = await poll();
  assert.ok(feed);
  await action("stop", 0);
  const emergency = await poll(50, { on: true, pulse: null });
  assert.equal(emergency?.kind, "stop");
  await acknowledge(emergency!.id);
  assert.equal((await status()).review, true);
  assert.equal((await status()).usedCount, 1);
  await save(4, remote, 409);
  await action("review", 4);
  assert.equal((await status()).plan.remote, false);
  await poll(31 * 60000);
  await save(5);
  await action("feed", 6);
  const lost = await poll();
  assert.equal(lost?.kind, "feed");
  assert.equal(await poll(24000), null);
  assert.equal((await status()).review, true);
  assert.equal((await status()).usedCount, 2);
  await acknowledge(lost!.id);
  await action("feed", 7, {}, 409);
  await action("review", 7);
  await poll(20, { on: true });
  assert.equal((await status()).review, true);
  await action("review", 9, {}, 409);
  await poll();
  await action("review", 9);
  assert.equal((await status()).usedCount, 2);
});

test("expired, unsafe and paused requests never run, blocked and contradictory receipts require review", async (t) => {
  const { action, status, save, poll, acknowledge } = await controls(t);
  await poll();
  await save(0);
  await action("feed", 1);
  assert.equal(await poll(13000), null);
  assert.equal((await status()).usedCount, 0);
  await action("feed", 1);
  await action("pause", 1);
  assert.equal(await poll(), null);
  await save(2);
  await action("feed", 3);
  assert.equal(await poll(1, { pulse: null }), null);
  assert.equal((await status()).plan.remote, false);
  assert.equal((await status()).usedCount, 0);
  await poll();
  await save(4);
  await action("feed", 5);
  const refused = await poll();
  await acknowledge(refused!.id, "blocked");
  assert.equal((await status()).review, true);
  assert.equal((await status()).usedCount, 1);
  await action("review", 6);
  await poll(31 * 60000);
  await save(7);
  await action("feed", 8);
  const last = await poll();
  await acknowledge(last!.id, "off", { on: true });
  assert.equal((await status()).review, true);
  assert.equal((await status()).usedCount, 2);
});

test("11:00 and 17:00 keep a full six-hour gap despite poll jitter, losing the minute on disconnect or plan change", async (t) => {
  const { f, save, poll, acknowledge, at, status } = await controls(t);
  const plan = {
    ...remote,
    automatic: true,
    minGapMinutes: 360,
    times: ["11:00", "17:00"],
  };
  at("11T10:59:59");
  await poll();
  await save(0, plan);
  for (const date of ["11", "12", "13"]) {
    if (date !== "11") {
      at(date + "T10:59:59");
      await poll();
    }
    at(date + "T11:00:05");
    const morning = await poll();
    assert.equal(morning?.seconds, 1);
    const issued = f.now;
    await acknowledge(morning!.id);
    at(date + "T16:59:58");
    await poll();
    at(date + "T17:00:02");
    assert.equal(await poll(), null);
    assert.equal(await poll(2000), null);
    if (date === "11") {
      const evening = await poll(3000);
      assert.equal(evening?.seconds, 1);
      assert.ok(f.now - issued >= 360 * 60000);
      await acknowledge(evening!.id);
      assert.equal((await status()).usedCount, 2);
    } else {
      if (date === "13") await save(1, plan);
      assert.equal(await poll(date === "12" ? 16000 : 3000), null);
      assert.equal((await status()).usedCount, 1);
    }
    assert.equal(await poll(4000), null);
  }
});

test("automatic toggles are idempotent, preserve saved settings and never dispense or catch up missed slots", async (t) => {
  const { f, kit, action, status, save, poll, acknowledge, at } =
    await controls(t);
  at("11T10:59:43");
  await poll();
  const plan = {
    ...remote,
    automatic: true,
    times: ["11:00", "17:00"],
    reserveAutomatic: true,
  };
  await save(0, plan);
  // The edge may be offline when disabling a timer.
  f.advance(15000);
  assert.equal((await status()).canSetAutomatic, true);
  const request = uuid();
  await action("autoOff", 1, {}, 200, request);
  await action("autoOff", 1, {}, 200, request);
  await action("autoOn", 2, {}, 409, request);
  const disabled = await status();
  assert.equal(disabled.revision, 2);
  assert.deepEqual(disabled.plan, { ...plan, automatic: false });
  assert.equal(disabled.canSetAutomatic, false);
  assert.match(disabled.automaticReason, /读数/);
  await action("autoOn", 2, {}, 409);
  assert.equal(await poll(), null);
  assert.equal((await status()).canFeed, true);
  assert.equal(await poll(3000), null);
  assert.deepEqual(
    await f.rows("select kind from gh_feeder_runs where kit_id=$1", [kit]),
    [],
  );
  await action("autoOn", 1, {}, 409);
  await action("autoOff", 2, {}, 409);
  await action("autoOn", 2, { plan }, 422);
  const restart = uuid();
  await action("autoOn", 2, {}, 200, restart);
  await action("autoOn", 2, {}, 200, restart);
  const enabled = await status();
  assert.deepEqual(enabled.plan, plan);
  assert.equal(enabled.revision, 3);
  assert.equal(enabled.automaticReason, null);
  assert.equal(await poll(2000), null);
  assert.deepEqual(
    await f.rows("select kind from gh_feeder_runs where kit_id=$1", [kit]),
    [],
  );
  at("11T16:59:58");
  await poll();
  const meal = await poll(2100);
  assert.equal(meal?.kind, "feed");
  assert.equal((await status()).canSetAutomatic, false);
  await action("autoOff", 3, {}, 409);
  await acknowledge(meal!.id);
  await action("autoOff", 3);
  await action("feed", 4);
  await action("autoOn", 4, {}, 409);
  const manual = await poll();
  assert.equal(manual?.kind, "feed");
  await action("autoOn", 4, {}, 409);
  await acknowledge(manual!.id);
  await action("autoOn", 4);
  assert.equal(await poll(), null);
  assert.equal((await status()).usedCount, 2);
  assert.equal((await status()).manualUsed, 1);
});

test("automatic toggles require valid times, approval and matching hardware; they cannot undo staff suspension or review", async (t) => {
  const { f, kit, action, status, save, poll, acknowledge } = await controls(t);
  const plan = { ...remote, times: ["10:00"] };
  await poll();
  await save(0);
  await action("autoOn", 1, {}, 409);
  assert.match((await status()).automaticReason, /时间/);
  assert.equal((await status()).canFeed, true);
  await save(1, { ...plan, times: ["10:00", "10:05"] });
  assert.equal((await status()).canSetAutomatic, false);
  await action("autoOn", 2, {}, 409);
  await save(2, { ...plan, automatic: true, remote: false });
  await action("autoOff", 3);
  assert.equal((await status()).canFeed, false);
  await action("autoOn", 4);
  await action("feed", 5, {}, 409);
  await action("pause", 5);
  await action("autoOn", 6, {}, 409);
  await action("feed", 6, {}, 409);
  await save(6, plan);
  await action("stop", 7);
  const stop = await poll();
  assert.equal(stop?.kind, "stop");
  await acknowledge(stop!.id);
  assert.equal((await status()).canSetAutomatic, false);
  await action("autoOn", 8, {}, 409);
  await action("feed", 8, {}, 409);
  await save(8, plan);
  await action("feed", 9);
  await acknowledge((await poll())!.id, "unknown");
  assert.equal((await status()).review, true);
  await action("autoOn", 10, {}, 409);
  await action("review", 10);
  await action("autoOn", 11, {}, 409);
  await save(11, plan);
  await f.rows("update gh_unit_kits set revision=revision+1 where id=$1", [
    kit,
  ]);
  assert.equal((await status()).canSetAutomatic, false);
  await action("autoOn", 12, {}, 409);
  await action("feed", 12, {}, 409);
});

test("after both reserved meals, authorized manual pulses still need separate confirmed shutoffs but have no timer limit", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  at("11T09:00:00");
  await poll();
  await save(0, {
    ...remote,
    automatic: true,
    reserveAutomatic: true,
    times: ["11:00", "17:00"],
    minGapMinutes: 60,
  });
  for (const hour of ["10", "16"]) {
    at("11T" + hour + ":59:55");
    await poll();
    const meal = await poll(5100);
    assert.equal(meal?.kind, "feed");
    await acknowledge(meal!.id);
  }
  const full = await status();
  assert.equal(full.usedCount, full.plan.dailyLimit);
  assert.equal(full.manualUsed, 0);
  assert.equal(full.manualLimit, null);
  assert.equal(full.manualIndependent, true);
  for (let n = 1; n <= 5; n++) {
    assert.equal((await status()).canFeed, true);
    const request = uuid();
    await action("feed", 1, {}, 200, request);
    await action("feed", 1, {}, 409);
    const cmd = await poll(100);
    assert.equal(cmd?.id, request);
    assert.equal(cmd?.seconds, 1);
    assert.equal((await status()).canFeed, false);
    await action("feed", 1, {}, 409);
    assert.equal(await poll(200), null);
    await acknowledge(request);
    await action("feed", 1, {}, 200, request);
    const after = await status();
    assert.equal(after.usedCount, n + 2);
    assert.equal(after.manualUsed, n);
    assert.equal(after.canFeed, true);
  }
  at("12T00:00:01");
  await poll();
  const next = await status();
  assert.equal(next.usedCount, 0);
  assert.equal(next.manualUsed, 0);
  assert.equal(next.canFeed, true);
});

test("automatic limits survive edits, toggles and midnight gaps even when manual feeding continues", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  const plan = {
    ...remote,
    automatic: true,
    times: ["22:00"],
    dailyLimit: 1,
    minGapMinutes: 60,
  };
  at("11T21:59:58");
  await poll();
  await save(0, plan);
  const first = await poll(2200);
  await acknowledge(first!.id);
  await action("autoOff", 1);
  await action("autoOn", 2);
  await save(3, {
    ...plan,
    dailyLimit: 2,
    minGapMinutes: 0,
    times: ["23:58", "23:59"],
  });
  // The first pulse's gap has elapsed. Its original daily ceiling still
  // applies even after the timer is rearmed and its daily limit raised.
  at("11T23:57:58");
  await poll();
  assert.equal(await poll(2300), null);
  at("11T23:58:58");
  await poll();
  assert.equal(await poll(2300), null);
  await action("feed", 4);
  await acknowledge((await poll())!.id);
  assert.equal((await status()).usedCount, 2);
  await save(4, { ...plan, times: ["00:05"] });
  at("12T00:04:58");
  await poll();
  const morning = await poll(2300);
  assert.equal(morning?.kind, "feed");
  await acknowledge(morning!.id);
  await save(5, { ...plan, times: ["23:55"] });
  at("12T23:54:58");
  await poll();
  assert.equal(await poll(2300), null);
  await save(6, { ...plan, times: ["23:55"], dailyLimit: 2 });
  at("13T23:54:58");
  await poll();
  const night = await poll(2300);
  await acknowledge(night!.id);
  await save(7, {
    ...plan,
    minGapMinutes: 0,
    times: ["00:01", "01:00"],
    dailyLimit: 2,
  });
  at("14T00:00:58");
  await poll();
  assert.equal(await poll(2300), null);
  await action("feed", 8);
  await acknowledge((await poll())!.id);
  at("14T00:59:58");
  await poll();
  assert.equal((await poll(2300))?.kind, "feed");
});

test("a manual pulse queued or already sent at the scheduled minute must finish before the timer can run", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  at("11T10:00:00");
  await poll();
  await save(0, {
    ...remote,
    automatic: true,
    reserveAutomatic: false,
    times: ["11:00", "17:00"],
  });
  for (const hour of ["10", "16"]) {
    at("11T" + hour + ":59:57");
    await poll();
    await action("feed", 1);
    const first = await poll(hour === "10" ? 3500 : 2500);
    assert.ok(first);
    // The 17:00 poll crosses the minute without a matching OFF receipt.
    assert.equal(await poll(600), null);
    assert.equal(await acknowledge(first.id), null);
    const second = await poll(5000);
    assert.equal(second?.seconds, 1);
    assert.notEqual(second?.id, first.id);
    await acknowledge(second!.id);
    assert.equal(await poll(5000), null);
  }
  assert.equal((await status()).usedCount, 4);
  assert.equal((await status()).manualUsed, 2);
});

const unmeasured = { onAt: null, offAt: null, durationMs: null };

test("admin history contains sent feeds only, preserves measured times and never invents a pulse length", async (t) => {
  const { f, kit, action, save, poll, acknowledge, at } = await controls(t);
  const history = async () =>
    (await f.api("admin", "unitPowerRead", kit)).feeder.history;
  at("11T10:59:40");
  await poll();
  await save(0, {
    ...remote,
    automatic: true,
    minGapMinutes: 0,
    times: ["11:00"],
  });
  const request = uuid();
  const requestedAt = f.now;
  await action("feed", 1, {}, 200, request);
  assert.deepEqual(await history(), []);
  await poll(3000);
  const sentAt = f.now;
  const manual = {
    id: request,
    source: "manual",
    requestedAt,
    sentAt,
    targetMs: 1000,
  };
  assert.deepEqual(await history(), [
    { ...manual, status: "sent", ...unmeasured },
  ]);
  const timing = { onAt: sentAt + 132, offAt: sentAt + 1090, durationMs: 957 };
  await poll(1200, { receipt: { id: uuid(), status: "off", timing } });
  assert.deepEqual(await history(), [
    { ...manual, status: "sent", ...unmeasured },
  ]);
  await acknowledge(request, "off", {
    receipt: { id: request, status: "off", timing },
  });
  await poll(5000);
  await poll(5000);
  const automatic = await poll(5000);
  assert.ok(automatic);
  const scheduled = {
    id: automatic.id,
    targetMs: 1000,
    source: "automatic",
    requestedAt: f.now,
    sentAt: f.now,
  };
  const autoTiming = {
    onAt: f.now + 96,
    offAt: f.now + 1118,
    durationMs: 1022,
  };
  await poll(1500, {
    receipt: { id: automatic.id, status: "off", timing: autoTiming },
  });
  await action("stop", 0);
  const stop = await poll();
  await acknowledge(stop!.id);
  assert.deepEqual(await history(), [
    { ...scheduled, status: "off", ...autoTiming },
    { ...manual, status: "off", ...timing },
  ]);
  await f.staff("keeper");
  await f.api("keeper", "unitPowerRead", kit, {}, 403);
});

test("invalid timing never poisons OFF receipts or prevents emergency shutdown; unknown records accept partial evidence", async (t) => {
  const { f, kit, action, status, save, poll } = await controls(t);
  const latest = async () =>
    (await f.api("admin", "unitPowerRead", kit)).feeder.history[0];
  await poll();
  await save(0, { ...remote, minGapMinutes: 0, dailyLimit: 12 });
  for (const invalid of [
    { onAt: "not a clock" },
    { onAt: f.now - 60000 },
    { offAt: f.now + 60000 },
    { durationMs: Number.MAX_SAFE_INTEGER },
    { durationMs: -1 },
    { durationMs: 10 },
    { onAt: null },
    { offAt: null },
  ]) {
    await action("feed", 1);
    const cmd = await poll();
    const timing = {
      onAt: f.now + 100,
      offAt: f.now + 1085,
      durationMs: 984,
      ...invalid,
    };
    await poll(1300, { receipt: { id: cmd!.id, status: "off", timing } });
    const item = await latest();
    assert.equal(item.status, "off");
    assert.equal(item.durationMs, null);
    assert.equal((await status()).canFeed, true);
  }
  await action("feed", 1);
  const cmd = await poll();
  const onAt = f.now + 19;
  await poll(1300, {
    receipt: {
      id: cmd!.id,
      status: "unknown",
      timing: { ...unmeasured, onAt },
    },
  });
  assert.equal((await status()).review, true);
  assert.equal((await latest()).onAt, onAt);
  assert.equal((await latest()).offAt, null);
  assert.equal((await latest()).durationMs, null);
  await action("stop", 0);
  const shutdown = await poll(20, {
    receipt: {
      id: cmd!.id,
      status: "off",
      timing: { onAt: 3, offAt: 1, durationMs: 4 },
    },
  });
  assert.equal(shutdown?.kind, "stop");
  assert.equal((await latest()).status, "unknown");
});

test("delayed timing after lost replies, a review and preemption fills only original blanks and never clears the lock", async (t) => {
  const { f, kit, action, status, save, poll } = await controls(t);
  const history = async () =>
    (await f.api("admin", "unitPowerRead", kit)).feeder.history;
  const plan = { ...remote, minGapMinutes: 0 };
  await poll();
  await save(0, plan);
  await action("feed", 1);
  const lost = await poll();
  const first = { onAt: f.now + 108, offAt: f.now + 1137, durationMs: 1029 };
  f.advance(24000);
  assert.equal((await history())[0].status, "unknown");
  await poll();
  await action("review", 2);
  await save(3, plan);
  await action("feed", 4);
  const interrupted = await poll();
  const second = { onAt: f.now + 85, offAt: f.now + 702, durationMs: 617 };
  await action("stop", 0);
  const stop = await poll(1300, {
    receipt: { id: lost!.id, status: "off", timing: first },
  });
  assert.equal(stop?.kind, "stop");
  await poll(1500, { receipt: { id: stop!.id, status: "off" } });
  const supplement = (id: string, timing: object) =>
    poll(10, { receipt: { id, status: "off", timing } });
  await supplement(interrupted!.id, first);
  assert.equal((await history())[0].durationMs, null);
  await supplement(interrupted!.id, second);
  await supplement(interrupted!.id, { ...second, durationMs: 650 });
  const [recent, earlier] = await history();
  assert.deepEqual([recent.id, earlier.id], [interrupted!.id, lost!.id]);
  assert.deepEqual([recent.status, earlier.status], ["unknown", "unknown"]);
  assert.equal(recent.durationMs, 617);
  assert.equal(earlier.durationMs, 1029);
  assert.equal((await status()).review, true);
  assert.equal((await status()).usedCount, 2);
});

test("admin history paginates on (sent time, id) without accepting another unit's anchor", async (t) => {
  const { f, kit, pair } = await fixture(t);
  await pair();
  const other = uuid();
  await f.rows("insert into gh_unit_kits values($1,1,'{}')", [other]);
  const anchor = uuid();
  await f.rows(
    `insert into gh_feeder_runs(id,kit_id,actor,revision,kind,status,created_ms,sent_ms,expires_ms,daily_limit,gap_minutes)
    select gen_random_uuid()::text,$1,'admin',1,'feed','off',$2::bigint-1000,$2::bigint,$2::bigint+8000,6,0 from generate_series(1,34)
    union all select $3,$4,'automatic',1,'feed','off',$2::bigint,$2::bigint+1,$2::bigint+8001,6,0`,
    [kit, f.now, anchor, other],
  );
  const page = async (before?: string) =>
    (
      await f.api(
        "admin",
        "unitPowerRead",
        kit,
        {},
        200,
        before ? "?feederBefore=" + before : "",
      )
    ).feeder.history;
  const first = await page();
  const second = await page(first[29].id);
  assert.equal(first.length, 30);
  assert.equal(second.length, 4);
  const records = [...first, ...second];
  const ids = records.map((item) => item.id);
  assert.equal(new Set(ids).size, 34);
  assert.deepEqual(ids, [...ids].sort().reverse());
  assert.equal(ids.includes(anchor), false);
  assert.ok(
    records.every(
      (item) =>
        item.durationMs === null && item.onAt === null && item.offAt === null,
    ),
  );
  assert.deepEqual(await page(second[3].id), []);
  assert.deepEqual(await page(anchor), []);
  await f.api("admin", "unitPowerRead", kit, {}, 422, "?feederBefore=invalid");
});

test("500 ms targets require an explicit edge capability, preserve both scheduled meals and do not fabricate readbacks", async (t) => {
  const { f, kit, action, save, poll, status, at } = await controls(t);
  const plan = {
    ...remote,
    seconds: 0.5,
    minGapMinutes: 0,
    dailyLimit: 6,
    automatic: true,
    reserveAutomatic: true,
    times: ["11:00", "17:00"],
  };
  const capable = { halfSecond: true };
  const history = async () =>
    (await f.api("admin", "unitPowerRead", kit)).feeder.history;
  at("11T09:00:00");
  await poll();
  await save(0, plan, 409);
  await poll(1, { ...capable, pulse: 2 });
  await save(0, plan, 409);
  await poll(1, capable);
  for (const seconds of [0.25, 0, -0.5, "0.5", 0.501, 2])
    await save(0, { ...plan, seconds }, 422);
  await save(0, plan);
  const c = await status();
  assert.equal(c.halfSecond, true);
  assert.equal(c.manualLimit, null);
  assert.equal(c.manualIndependent, true);
  assert.equal(c.canFeed, true);
  assert.match(c.reason, /0\.5/);
  await action("feed", 1);
  const one = await poll(1, capable);
  assert.equal(one?.seconds, 0.5);
  await action("feed", 1, {}, 409);
  const timing = { onAt: f.now + 127, offAt: f.now + 594, durationMs: 467 };
  await poll(800, {
    ...capable,
    receipt: { id: one!.id, status: "off", timing },
  });
  const [entry] = await history();
  assert.equal(entry.targetMs, 500);
  assert.equal(entry.durationMs, 467);
  for (const time of ["10:59:59", "16:59:59"]) {
    at("11T" + time);
    await poll(1, capable);
    const auto = await poll(1400, capable);
    assert.equal(auto?.seconds, 0.5);
    assert.equal(auto?.kind, "feed");
    await poll(900, { ...capable, receipt: { id: auto!.id, status: "off" } });
    assert.equal(await poll(1200, capable), null);
    const [meal] = await history();
    assert.equal(meal.source, "automatic");
    assert.equal(meal.targetMs, 500);
    assert.equal(meal.durationMs, null);
  }
  assert.equal((await status()).usedCount, 3);
  assert.equal((await status()).manualUsed, 1);
  // An older controller taking over must cancel the queue, never send a 1s fallback.
  await action("feed", 1);
  assert.equal(await poll(), null);
  assert.equal((await status()).plan.remote, false);
  assert.equal((await status()).plan.automatic, false);
  assert.equal((await status()).pending, false);
  assert.equal((await history()).length, 3);
  await poll(10, capable);
  assert.equal((await status()).canFeed, false);
  await save(2, plan);
  await action("stop", 3);
  const stop = await poll(1, { pulse: null, on: true });
  assert.equal(stop?.seconds, 0);
  assert.equal((await status()).usedCount, 3);
});
