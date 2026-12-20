import test from "node:test";
import assert from "node:assert/strict";
import { garden } from "./companion-fixture";
import { uuid } from "../services/api/base";
import { edgePoll, memberPower } from "../services/api/unit-power";
import { feederReport, memberFeeder } from "../services/api/unit-feeder";

test("unit adoption, outlet interlock, freshness and single delivery", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const kit = uuid(),
    profile = uuid(),
    camera = "GH-005-0001",
    room = { pet: "razor", channel: uuid() },
    device = "strip-fixture",
    strip = "power-strip";
  const assets = ["heater", "pump", "light"],
    ids = [strip, ...assets],
    plans = ["GH-039", "GH-027", "GH-044", "GH-045"];
  const name = "隔离缸";
  await f.db.tx(async (sql) => {
    await sql("insert into gh_app_accounts values('fixture','a')");
    await sql("insert into gh_app_accounts values('follower','b')");
    await sql("insert into gh_trial_adoptions values('b',$1,$2)", [
      room.pet,
      f.now,
    ]);
    await sql("insert into gh_trial_profiles values($1,'a','fixture')", [
      profile,
    ]);
    await sql("insert into gh_unit_kits values($1,1,$2)", [
      kit,
      JSON.stringify({
        unit: { name },
        phase: "draft",
        parts: [...ids, camera].map((asset) => ({ asset, role: "use" })),
      }),
    ]);
    await sql("insert into equipment_assets values($1,'GH-005',$2)", [
      camera,
      JSON.stringify({
        state: "installed",
        inventory: { in_stock: true, condition: "normal" },
      }),
    ]);
    await sql("insert into gh_unit_live values($1,$2,$3,true,1)", [
      kit,
      camera,
      room.channel,
    ]);
    await sql("insert into gh_unit_live_pages values($1,$2)", [room.pet, kit]);
    for (const [i, id] of ids.entries()) {
      const location =
        name +
        (i
          ? ` · 排插 ${strip} · 插孔 ${i} · 涂鸦 ${device} / switch_${i}`
          : ` · 涂鸦 CT3AM · ${device}`);
      await sql(
        "insert into equipment_plans values($1,1,'{}') on conflict do nothing",
        [plans[i]],
      );
      await sql("insert into equipment_assets values($1,$2,$3)", [
        id,
        plans[i],
        JSON.stringify({ state: "installed", location }),
      ]);
    }
  });
  const { key } = await f.api("admin", "unitPowerPair", kit, {
    strip,
    device,
    assets,
  });
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: null,
    adopter: profile,
  });
  const poll = (states: boolean[], receipt?: object) => {
    f.advance(10);
    return f.db.tx((sql) =>
      edgePoll(
        sql,
        "Bearer " + key,
        { device, at: f.now, states, heatReady: false, receipt },
        f.now,
      ),
    );
  };
  const act = (who: string, outlet: number, request = uuid(), scope = room) =>
    f.db.tx((sql) =>
      memberPower(
        sql,
        who,
        f.now,
        { kit, outlet, request, on: true, expected: false },
        scope,
      ),
    );
  const read = (who: string, scope: Record<string, string> = room) =>
    f.db.tx(async (sql) => {
      const result = await memberPower(sql, who, f.now, undefined, scope);
      assert.ok("units" in result);
      return result;
    });
  assert.equal((await poll([false, false, false])).command, null);
  const asset = "GH-040-0001";
  await f.rows("insert into equipment_assets values($1,'GH-040',$2)", [
    asset,
    JSON.stringify({
      state: "installed",
      inventory: { in_stock: true, condition: "unchecked" },
      location: name + " · 涂鸦喂食器 · usb-fixture",
    }),
  ]);
  const feeder = await f.api("admin", "unitPowerFeederPair", kit, {
    asset,
    device: "usb-fixture",
  });
  await f.db.tx((sql) =>
    feederReport(
      sql,
      "Bearer " + feeder.key,
      { asset, at: f.now, on: true },
      f.now,
    ),
  );
  const mine = await read("a");
  assert.equal(mine.units[0].feeder?.control.canFeed, false);
  assert.deepEqual(Object.keys(mine.units[0].feeder!).sort(), [
    "control",
    "observed",
    "on",
  ]);
  assert.equal(mine.units[0].feeder?.observed, f.now);
  assert.equal(mine.units[0].feeder?.on, true);
  assert.equal((await read("a", {})).units[0].feeder, undefined);
  assert.equal(mine.units[0].outlets.length, 3);
  await assert.rejects(act("a", 4));
  assert.equal(mine.channel, room.channel);
  assert.deepEqual(
    mine.units.map((unit) => unit.kit),
    [kit],
  );
  assert.deepEqual((await read("b")).units, []);
  assert.deepEqual((await read("a", { ...room, pet: "guppy" })).units, []);
  const wrong = { ...room, channel: uuid() };
  assert.deepEqual((await read("a", wrong)).units, []);
  await assert.rejects(read("a", { pet: room.pet }));
  await assert.rejects(act("a", 3, uuid(), wrong), /FORBIDDEN/);
  await assert.rejects(act("b", 3), /FORBIDDEN/);
  await assert.rejects(act("a", 1), /HEATER_INTERLOCK/);
  const request = uuid();
  await act("a", 3, request);
  await act("a", 3, request);
  await assert.rejects(act("a", 2), /POWER_BUSY/);
  assert.equal((await poll([false, false, false])).command?.id, request);
  assert.equal((await poll([false, false, false])).command, null);
  await poll([false, false, true], { id: request, status: "confirmed" });
  const r = await f.api("admin", "unitPowerRead", kit);
  assert.equal(r.unit.latest.status, "confirmed");
  assert.equal(r.unit.outlets[2].on, true);
  assert.deepEqual((await read("a")).units[0].latest, {
    id: request,
    status: "confirmed",
  });
  f.advance(16000);
  assert.equal((await read("a")).units[0].outlets[2].on, null);
  assert.equal((await read("a")).units[0].feeder?.on, null);
  await assert.rejects(act("a", 2), /POWER_STALE/);
  await poll([false, false, true]);
  await f.rows("update gh_unit_live set enabled=false where kit_id=$1", [kit]);
  assert.deepEqual((await read("a")).units, []);
  await assert.rejects(act("a", 2), /FORBIDDEN/);
  assert.equal((await read("a", {})).units[0].kit, kit);
  await f.rows("update gh_unit_live set enabled=true where kit_id=$1", [kit]);
  const feederPoll = async (fields: object = {}) => {
    f.advance(1100);
    const result = await f.db.tx((sql) =>
      feederReport(
        sql,
        "Bearer " + feeder.key,
        { asset, at: f.now, v: 2, pulse: 1, on: false, ...fields },
        f.now,
      ),
    );
    return "command" in result ? result.command : null;
  };
  const action = (
    uid: string,
    kind: string,
    scope: Record<string, string> = room,
    revision = 3,
    id: string = uuid(),
  ) =>
    f.db.tx((sql) =>
      memberFeeder(
        sql,
        uid,
        f.now,
        { kit, kind, request: id, revision },
        scope,
      ),
    );
  const admin = (kind: string, revision: number, fields: object = {}) =>
    f.api("admin", "unitPowerFeederAction", kit, {
      request: uuid(),
      kind,
      revision,
      ...fields,
    });
  await feederPoll();
  await admin("review", 1);
  const plan = {
    seconds: 1,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    times: [],
    dailyLimit: 2,
    minGapMinutes: 15,
    automatic: false,
    remote: true,
  };
  await admin("save", 2, { plan, confirmed: true });
  await assert.rejects(action("b", "feed"), /FORBIDDEN/);
  await assert.rejects(action("a", "feed", wrong), /FORBIDDEN/);
  await assert.rejects(action("a", "stop", {}));
  await assert.rejects(action("a", "save"));
  await action("a", "feed");
  await f.rows("update gh_unit_live set enabled=false where kit_id=$1", [kit]);
  assert.equal(await feederPoll(), null);
  await f.rows("update gh_unit_live set enabled=true where kit_id=$1", [kit]);
  const swiftRequest = uuid().toUpperCase();
  await action("a", "feed", room, 3, swiftRequest);
  await action("a", "feed", room, 3, swiftRequest.toLowerCase());
  const portion = await feederPoll();
  assert.equal(portion?.seconds, 1);
  assert.equal(portion?.id, swiftRequest.toLowerCase());
  await feederPoll({ receipt: { id: portion!.id, status: "off" } });
  await action("a", "stop", room, 0);
  const stop = await feederPoll();
  assert.equal(stop?.kind, "stop");
  await feederPoll({ receipt: { id: stop!.id, status: "off" } });
  await assert.rejects(action("a", "feed", room, 4), /FEEDER_BLOCKED/);
  f.advance(16 * 60000);
  await feederPoll({ halfSecond: true });
  await admin("save", 4, { plan: { ...plan, seconds: 0.5 }, confirmed: true });
  const legacy = (await read("a")).units[0].feeder!.control;
  const modern = (await read("a", { ...room, feeder: "ms" })).units[0].feeder!.control;
  assert.equal(legacy.plan, null);
  assert.equal(legacy.canFeed, false);
  assert.equal(legacy.revision, modern.revision);
  assert.equal(modern.plan?.seconds, 0.5);
  assert.equal(modern.halfSecond, true);
  assert.equal(modern.canFeed, true);
  await assert.rejects(read("a", { ...room, feeder: "unknown" }));
  await action("a", "feed", room, 5);
  await poll([false, false, true]);
  await act("a", 2);
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: profile,
    adopter: null,
  });
  assert.deepEqual((await read("a")).units, []);
  assert.equal(await feederPoll({ halfSecond: true }), null);
  await assert.rejects(action("a", "stop", room, 5), /FORBIDDEN/);
  assert.equal((await poll([false, false, true])).command, null);
  f.advance(16000);
  assert.equal(
    (await f.api("admin", "unitPowerRead", kit)).unit.outlets[1].on,
    null,
  );
  await assert.rejects(
    f.db.tx((sql) => edgePoll(sql, undefined, {}, f.now)),
    /EDGE_KEY/,
  );
});
