import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { garden } from "./companion-fixture";
import { nonce, sha, uuid } from "../services/api/base";
import { server } from "../services/api/server";
import { feederReport } from "../services/api/unit-feeder";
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
    const { control, ...reading } = (await read()).feeder;
    assert.equal(control.canFeed, false);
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

test("1-second remote pulses require confirmation, fresh matching hardware, dedupe and retain limits after editing", async (t) => {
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
  await poll(16 * 60000);
  await action("feed", 3, {}, 409);
  await poll(15 * 60000);
  await action("feed", 3);
  const next = await poll();
  assert.ok(next);
  await acknowledge(next.id);
  await poll(16 * 60000);
  const c = await status();
  assert.equal(c.usedCount, 2);
  assert.match(c.reason, /次数上限/);
  await action("feed", 3, {}, 409);
  await action("pause", 3);
  await save(4);
  assert.equal((await status()).canFeed, false);
});

test("Beijing automation only crosses future slots while online, shares cooldown with manual feeds across midnight", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  const plan = { ...remote, automatic: true, times: ["02:00", "23:55"] };
  at("11T01:59:55");
  await poll();
  await save(0, plan);
  const cmd = await poll(5100);
  assert.equal(cmd?.seconds, 1);
  assert.equal(await poll(), null);
  await acknowledge(cmd!.id);
  await action("feed", 1, {}, 409);
  assert.equal((await status()).usedCount, 1);
  at("11T23:54:59");
  await poll();
  const second = await poll(1200);
  assert.equal(second?.kind, "feed");
  await acknowledge(second!.id);
  assert.equal((await status()).usedCount, 2);
  at("12T00:01:00");
  await poll();
  assert.equal((await status()).usedCount, 0);
  assert.match((await status()).reason, /间隔/);
  await action("feed", 1, {}, 409);
  at("12T02:00:04");
  assert.equal(await poll(), null);
  assert.equal(await poll(5000), null);
  await save(1, plan);
  assert.equal(await poll(5000), null);
  assert.equal((await status()).usedCount, 0);
  await save(2, { ...remote, weekdays: [5] });
  await action("feed", 3, {}, 409);
  await save(3, plan);
  at("12T23:54:58");
  await poll();
  await action("feed", 4);
  const manual = await poll(100);
  await acknowledge(manual!.id);
  assert.equal(await poll(2000), null);
  assert.equal((await status()).usedCount, 1);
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

test("zero gap allows another one-second request only after a positive shutoff receipt and still spends the shared quota", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  at("11T09:29:55");
  await poll();
  await save(0, {
    ...remote,
    minGapMinutes: 0,
    automatic: true,
    times: ["11:00", "17:00"],
  });
  for (const n of [1, 2]) {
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
    assert.equal((await status()).usedCount, n);
  }
  await action("feed", 1, {}, 409);
  for (const hour of ["10", "16"]) {
    at("11T" + hour + ":59:55");
    await poll();
    assert.equal(await poll(5100), null);
    assert.match((await status()).reason, /次数上限/);
  }
  for (const hour of ["10", "16"]) {
    at("12T" + hour + ":59:55");
    await poll();
    const scheduled = await poll(5100);
    assert.equal(scheduled?.seconds, 1);
    await acknowledge(scheduled!.id);
    assert.equal(await poll(5100), null);
  }
  assert.equal((await status()).usedCount, 2);
});

test("reserved 11:00 and 17:00 pulses survive four manual feeds and missed slots never convert to manual credits", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  at("11T09:00:00");
  await poll();
  await save(0, {
    ...remote,
    automatic: true,
    reserveAutomatic: true,
    times: ["11:00", "17:00"],
    dailyLimit: 6,
    minGapMinutes: 0,
  });

  async function useManualAllowance() {
    for (let n = 1; n <= 4; n++) {
      const before = await status();
      assert.equal(before.manualLimit, 4);
      assert.equal(before.manualUsed, n - 1);
      assert.equal(before.canFeed, true);
      const id = uuid();
      await action("feed", 1, {}, 200, id);
      const cmd = await poll(100);
      assert.equal(cmd?.id, id);
      assert.equal(cmd?.seconds, 1);
      await action("feed", 1, {}, 409);
      assert.equal(await acknowledge(id), null);
      const after = await status();
      assert.equal(after.usedCount, n);
      assert.equal(after.manualUsed, n);
      assert.equal(after.canFeed, n < 4);
    }
    await action("feed", 1, {}, 409);
  }

  await useManualAllowance();
  for (const [hour, total] of [
    ["10", 5],
    ["16", 6],
  ] as const) {
    at("11T" + hour + ":59:55");
    assert.equal(await poll(), null);
    const scheduled = await poll(5100);
    assert.equal(scheduled?.kind, "feed");
    assert.equal(scheduled?.seconds, 1);
    await acknowledge(scheduled!.id);
    assert.equal(await poll(5000), null);
    const c = await status();
    assert.equal(c.usedCount, total);
    assert.equal(c.manualUsed, 4);
    assert.equal(c.manualLimit, 4);
    assert.equal(c.canFeed, false);
    await action("feed", 1, {}, 409);
  }

  at("12T00:00:01");
  await poll();
  assert.equal((await status()).usedCount, 0);
  // Skip both meals while disconnected. Even after 17:00 only four
  // manual pulses may be issued for this Beijing calendar day.
  at("12T17:01:00");
  assert.equal(await poll(), null);
  await useManualAllowance();
  at("12T23:59:55");
  await poll();
  await action("feed", 1, {}, 409);
  assert.equal(await poll(5100), null);
  const next = await status();
  assert.equal(next.usedCount, 0);
  assert.equal(next.manualUsed, 0);
  assert.equal(next.manualLimit, 4);
  assert.equal(next.canFeed, true);
});

test("a manual pulse crossing a reserved slot finishes before a distinct scheduled command", async (t) => {
  const { action, status, save, poll, acknowledge, at } = await controls(t);
  at("11T10:59:57");
  await poll();
  await save(0, {
    ...remote,
    dailyLimit: 6,
    automatic: true,
    reserveAutomatic: true,
    minGapMinutes: 0,
    times: ["11:00", "17:00"],
  });
  await action("feed", 1);
  const first = await poll(3500);
  assert.ok(first);
  assert.equal(await acknowledge(first.id), null);
  const second = await poll(5000);
  assert.equal(second?.seconds, 1);
  assert.notEqual(second?.id, first.id);
  await acknowledge(second!.id);
  assert.equal(await poll(5000), null);
  assert.equal((await status()).usedCount, 2);
  assert.equal((await status()).manualUsed, 1);
});
