import test from "node:test";
import assert from "node:assert/strict";
import { garden } from "./companion-fixture";
import { uuid } from "../services/api/base";
import { edgePoll, memberPower } from "../services/api/unit-power";
import { feederReport, memberFeeder } from "../services/api/unit-feeder";

async function powerFixture(t: test.TestContext) {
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
  const baskingAsset = "GH-030-0001";
  const lamp = {
    state: "installed",
    inventory: { in_stock: true, condition: "normal" },
    location: `${name} · 排插 ${strip} · 插孔 4 · 涂鸦 ${device} / switch_4`,
  };
  const pair = (status = 200) =>
    f.api(
      "admin",
      "unitPowerPair",
      kit,
      { strip, device, assets, baskingAsset },
      status,
    );
  const updateLamp = (data = lamp) =>
    f.rows(
      `insert into equipment_assets values($1,'GH-030',$2)
       on conflict(id) do update set data=excluded.data`,
      [baskingAsset, JSON.stringify(data)],
    );
  return {
    f,
    kit,
    name,
    profile,
    room,
    key,
    poll,
    act,
    read,
    pair,
    updateLamp,
    lamp,
    baskingAsset,
  };
}

test("S4 keeps the original grant and key, requires fresh readback and confirms only its own state", async (t) => {
  const { f, kit, profile, room, key, poll, act, read, pair, updateLamp } =
    await powerFixture(t);
  const three = [false, true, false];
  const off = [...three, false];
  const on = [...three, true];
  const mine = async () => (await read("a")).units[0];
  // A four-channel collector can come online before the asset is paired.
  await poll(off);
  assert.deepEqual(
    (await mine()).outlets.map((o) => o.on),
    three,
  );
  await assert.rejects(act("a", 4), /POWER_STALE/);
  await updateLamp();
  assert.equal((await pair()).key, key);
  assert.equal((await pair()).key, key);
  assert.equal((await mine()).adopter, profile);
  assert.equal((await mine()).outlets[3].on, null);
  await assert.rejects(act("a", 4), /POWER_STALE/);
  assert.equal((await poll(off)).command, null);
  const outlet = (await mine()).outlets[3];
  assert.deepEqual(outlet, {
    outlet: 4,
    label: "晒背灯",
    on: false,
    canStart: true,
  });
  assert.deepEqual(
    (await f.api("admin", "unitPowerRead", kit)).unit.outlets[3],
    outlet,
  );
  await assert.rejects(act("b", 4), /FORBIDDEN/);
  await assert.rejects(
    act("a", 4, uuid(), { ...room, channel: uuid() }),
    /FORBIDDEN/,
  );
  await assert.rejects(act("a", 5));
  const id = uuid();
  await act("a", 4, id);
  await act("a", 4, id);
  await assert.rejects(act("a", 3), /POWER_BUSY/);
  const command = (await poll(off)).command!;
  assert.equal(command.id, id);
  assert.equal(command.outlet, 4);
  assert.equal(command.on, true);
  assert.equal((await poll(off)).command, null);
  await poll(on, { id, status: "confirmed" });
  assert.equal((await mine()).latest?.status, "confirmed");
  assert.deepEqual(
    (await mine()).outlets.map((o) => o.on),
    on,
  );

  const stop = { outlet: 4, expected: true, on: false, request: uuid() };
  await f.api("admin", "unitPowerSet", kit, stop);
  assert.equal((await poll(on)).command?.id, stop.request);
  await poll(three, { id: stop.request, status: "confirmed" });
  const missing = await mine();
  assert.equal(missing.latest?.status, "unknown");
  assert.deepEqual(
    missing.outlets.map((o) => o.on),
    [...three, null],
  );
  assert.equal(missing.outlets[3].canStart, false);
  await assert.rejects(act("a", 4), /POWER_STALE/);
  await poll(off);
  // Never deliver a queued command after its outlet disappeared and came back.
  await act("a", 4);
  assert.equal((await poll(three)).command, null);
  assert.equal((await poll(off)).command, null);
  f.advance(16000);
  assert.equal((await mine()).outlets[3].on, null);
  await assert.rejects(act("a", 4), /POWER_STALE/);
  await poll(off);
  await act("a", 4);
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: profile,
    adopter: null,
  });
  assert.equal((await poll(off)).command, null);
  await assert.rejects(act("a", 4), /FORBIDDEN/);
});

test("a mismatched or unavailable basking lamp locks only S4, including pending requests", async (t) => {
  const { f, kit, lamp, baskingAsset, poll, act, read, pair, updateLamp } =
    await powerFixture(t);
  const states = [false, true, false, false];
  const wrong = {
    ...lamp,
    location: lamp.location.replace("switch_4", "switch_3"),
  };
  await updateLamp(wrong);
  await pair(409);
  await updateLamp({
    ...lamp,
    inventory: { ...lamp.inventory, in_stock: false },
  });
  await pair(409);
  await updateLamp({ ...lamp, state: "maintenance" });
  await pair(409);
  await updateLamp();
  const [{ data }] = await f.rows("select data from gh_unit_kits where id=$1", [
    kit,
  ]);
  const assign = (role?: string) =>
    f.rows(
      "update gh_unit_kits set data=jsonb_set(data,'{parts}',$2) where id=$1",
      [
        kit,
        JSON.stringify(
          role ? [...data.parts, { asset: baskingAsset, role }] : data.parts,
        ),
      ],
    );
  await assign("spare");
  await pair(409);
  await assign("use");
  await pair();
  await poll(states);
  await act("a", 4);
  await updateLamp(wrong);
  assert.equal((await poll(states)).command, null);
  const disabled = async () => {
    const { outlets } = (await read("a")).units[0];
    assert.deepEqual(
      outlets.map((o) => o.on),
      [false, true, false, null],
    );
    assert.equal(outlets[3].canStart, false);
    await assert.rejects(act("a", 4), /POWER_STALE/);
  };
  await disabled();
  await updateLamp();
  assert.equal((await poll(states)).command, null);
  await assign();
  await poll(states);
  await disabled();
  await act("a", 3);
  assert.equal((await poll(states)).command?.outlet, 3);
});

test("unit adoption, outlet interlock, freshness and single delivery", async (t) => {
  const { f, kit, name, profile, room, poll, act, read } = await powerFixture(t);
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
