import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { DAY, nonce, sha, uuid } from "../services/api/base";
import { garden } from "./companion-fixture";
import { edgePoll } from "../services/api/unit-power";
import { feederReport } from "../services/api/unit-feeder";
import { mobilePlan } from "../services/api/keeper-plan";
import { mobileGrowth } from "../services/api/keeper-growth";
import { mountMobile } from "../services/api/mobile";
import { recordObservation } from "../services/api/pet-keeper";
import {
  binding,
  standard,
  slots,
  unitFacts,
  validateTiming,
} from "../services/api/keeper-routine";
import { paintedRoutine } from "../services/api/painted-care";

test("recognizing 东锦 preserves legacy hours and outlets until adopted", () => {
  const data = { unit: { species: "东锦", age: "成年" } };
  assert.equal(unitFacts(data).painted, true);
  assert.equal(standard(data).lightOff, "18:00");
  assert.deepEqual(
    slots(data, standard(data)).map((t) => t.outlet),
    [3, 3],
  );
  const { recommended } = paintedRoutine(data, false, true);
  assert.equal(recommended.lightOff, "20:00");
  assert.deepEqual(
    slots(data, recommended).map((t) => t.outlet),
    [2, 3, 4, 4, 3],
  );
});

async function fixture(t: test.TestContext, legacy = false) {
  const f = await garden(t);
  await f.staff("admin");
  const kit = uuid(),
    pet = "painted-1",
    owner = uuid(),
    other = uuid(),
    device = "fixture-strip",
    strip = "strip",
    assets = ["heat", "air", "lamp"];
  const token = nonce();
  await f.db.tx(async (sql) => {
    await sql("insert into gh_app_accounts values('first','a'),('second','b')");
    await sql(
      "insert into gh_trial_profiles values($1,'a','first'),($2,'b','second')",
      [owner, other],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,'a',$2,$3,$4,$4)",
      [uuid(), sha("gh-mobile-v1:" + token), sha(nonce()), f.now + DAY],
    );
    await sql("insert into gh_trial_adoptions values('b',$1,$2)", [pet, f.now]);
    await sql("insert into gh_unit_kits values($1,1,$2)", [
      kit,
      JSON.stringify({
        unit: {
          name: "内测单元",
          species: "东部锦龟",
          age: "幼龟",
          count: 3,
          purpose: "occupied",
        },
        phase: "active",
        profile: "water",
        parts: [strip, ...assets].map((asset) => ({ asset, role: "use" })),
      }),
    ]);
    await sql(
      "update gh_trial_pets set kit_id=$1,adopter=$2,content=jsonb_set(content,'{members}',$4::jsonb) where id=$3",
      [kit, owner, pet, JSON.stringify(["小锦", "青团", "豆沙"])],
    );
    for (const [i, id] of [strip, ...assets].entries()) {
      const plan = ["GH-039", "GH-027", "GH-044", "GH-045"][i];
      await sql(
        "insert into equipment_plans values($1,1,'{}') on conflict do nothing",
        [plan],
      );
      const location =
        "内测单元" +
        (i
          ? " · 排插 " +
            strip +
            " · 插孔 " +
            i +
            " · 涂鸦 " +
            device +
            " / switch_" +
            i
          : " · 涂鸦 CT3AM · " + device);
      await sql("insert into equipment_assets values($1,$2,$3)", [
        id,
        plan,
        JSON.stringify({
          state: "installed",
          location,
          inventory: legacy
            ? i === 0
              ? { in_stock: true, condition: "unchecked" }
              : undefined
            : { in_stock: true, condition: "normal" },
        }),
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
    adopter: owner,
  });
  const poll = (states: boolean[], receipt?: object) => {
    f.advance(5);
    return f.db.tx((sql) =>
      edgePoll(
        sql,
        "Bearer " + key,
        { device, at: f.now, states, heatReady: false, receipt },
        f.now,
      ),
    );
  };
  const view = async (uid = "a", change?: object) =>
    (
      await f.db.tx((sql) =>
        mobilePlan(sql, uid, { pet, kit, ...change }, f.now, !!change),
      )
    ).plan;
  const at = (time: string) =>
    f.advance(Date.parse("2026-12-11T" + time + ":00+08:00") - f.now);
  return {
    f,
    token,
    kit,
    pet,
    owner,
    other,
    poll,
    view,
    at,
    strip,
    device,
    assets,
  };
}

test("attaching S4 preserves approved oxygen and lighting tasks without scheduling the basking lamp", async (t) => {
  const { f, kit, strip, device, assets, poll, view, at } = await fixture(t);
  await poll([false, false, false]);
  const enabled = (await view("a", {
    action: "enable",
    revision: 0,
    approvalToken: (await view())!.approvalToken,
  }))!;
  assert.equal(enabled.enabled, true);
  const baskingAsset = "GH-030-0001";
  await f.rows("insert into equipment_assets values($1,'GH-030',$2)", [
    baskingAsset,
    JSON.stringify({
      state: "installed",
      inventory: { in_stock: true, condition: "normal" },
      location: `内测单元 · 排插 ${strip} · 插孔 4 · 涂鸦 ${device} / switch_4`,
    }),
  ]);
  await f.api("admin", "unitPowerPair", kit, {
    strip,
    device,
    assets,
    baskingAsset,
  });
  at("06:00");
  const oxygen = (await poll([false, false, false, false])).command!;
  assert.equal(oxygen.outlet, 2);
  await poll([false, true, false], { id: oxygen.id, status: "confirmed" });
  const partial = (await view())!;
  assert.equal(partial.ready, true);
  assert.equal(partial.outlets[3].on, null);
  at("08:00");
  const light = (await poll([false, true, false, false])).command!;
  assert.equal(light.outlet, 3);
  assert.equal(light.on, true);
  await poll([false, true, true, false], { id: light.id, status: "confirmed" });
  const active = (await view())!;
  assert.equal(active.enabled, true);
  assert.equal(active.ready, true);
  assert.equal(active.revision, enabled.revision);
  assert.equal(active.approvalToken, enabled.approvalToken);
  assert.deepEqual(active.outlets[3], {
    outlet: 4,
    label: "晒背灯",
    on: false,
  });
  at("20:00");
  const night = (await poll([false, true, true, true])).command!;
  assert.equal(night.outlet, 3);
  assert.equal(night.on, false);
  await poll([false, true, false, true], { id: night.id, status: "confirmed" });
  assert.deepEqual(
    await f.rows("select id from gh_unit_switch_requests where outlet=4"),
    [],
  );
});

test("unit schedule is reviewed, scoped, once per local day, and receipts never imply a meal", async (t) => {
  const { f, kit, pet, poll, view, at } = await fixture(t);
  const admin = await f.api("admin", "keeperPlanRead", kit);
  assert.equal(admin.plan.enabled, false);
  assert.equal(admin.archive.people.length, 3);
  assert.equal(admin.plan.mealAt, "10:00");
  assert.equal(await view("visitor"), null);
  assert.equal((await view("b"))?.canSuggest, true);
  await assert.rejects(
    view("b", {
      action: "enable",
      approvalToken: admin.plan.approvalToken,
      revision: 0,
    }),
    /FORBIDDEN/,
  );
  await assert.rejects(
    view("a", {
      action: "enable",
      approvalToken: admin.plan.approvalToken,
      revision: 0,
    }),
    /POWER_STALE/,
  );
  await view("b", { action: "suggest", revision: 0, note: "早点开灯" });
  const first = (await view())!;
  assert.equal(first.suggestions[0].note, "早点开灯");
  assert.ok(!JSON.stringify(first).includes("内测单元"));
  await f.api("admin", "keeperPlanEdit", kit, {
    action: "resolve",
    revision: 0,
    id: first.suggestions[0].id,
  });
  assert.equal((await view())?.suggestions.length, 0);
  const fields = {
    lightOn: "07:30",
    lightOff: "18:30",
    mealAt: "10:30",
    note: "检查残饵",
  };
  await assert.rejects(
    view("a", { action: "save", revision: 0, ...fields, lightOff: "20:30" }),
    /INPUT/,
  );
  const edited = await view("a", { action: "save", revision: 0, ...fields });
  assert.equal(edited?.enabled, false);
  assert.equal(edited?.revision, 1);
  await assert.rejects(
    view("a", { action: "save", revision: 0, ...fields }),
    /CONFLICT/,
  );
  const off = [false, false, false];
  assert.equal((await poll(off)).command, null);
  const on = await view("a", {
    action: "enable",
    approvalToken: edited!.approvalToken,
    revision: 1,
  });
  assert.equal(on?.enabled, true);
  at("06:00");
  const oxygen = (await poll(off)).command!;
  assert.equal(oxygen.outlet, 2);
  assert.equal(oxygen.on, true);
  const air = [false, true, false],
    light = [false, true, true];
  assert.equal(
    (await poll(air, { id: oxygen.id, status: "confirmed" })).command,
    null,
  );
  assert.equal((await poll(off)).command, null);
  assert.equal((await view())?.history[0].result, "已确认");
  at("07:30");
  const lamp = (await poll(air)).command!;
  assert.equal(lamp.outlet, 3);
  assert.equal(lamp.on, true);
  assert.equal((await poll(air)).command, null);
  f.advance(16000);
  assert.equal((await view())?.history[0].result, "待核实");
  assert.equal(
    (await poll(air, { id: lamp.id, status: "confirmed" })).command,
    null,
  );
  assert.equal((await view())?.history[0].result, "待核实");
  at("18:30");
  const night = (await poll(light)).command!;
  assert.equal(night.outlet, 3);
  assert.equal(night.on, false);
  await poll(air, { id: night.id, status: "confirmed" });
  assert.equal((await view())?.history[0].result, "已确认");
  assert.equal(
    (
      await f.rows(
        "select * from gh_unit_switch_requests where outlet=1 or (outlet=2 and not desired)",
      )
    ).length,
    0,
  );
  const archive = (await f.api("admin", "keeperPlanRead", kit)).archive;
  assert.equal(archive.executions, 3);
  assert.ok(archive.people.every((x: any) => !x.meals));
  f.advance(20000);
  const paused = await view("a", { action: "pause", revision: 2 });
  assert.equal(paused?.online, false);
  assert.equal(paused?.enabled, false);
  f.advance(DAY);
  assert.equal((await poll(light)).command, null);
  assert.ok(pet);
});

test("offline windows, manual overrides, changed kit and revoked access cannot run old schedules", async (t) => {
  const { f, kit, owner, other, poll, view, at } = await fixture(t);
  await poll([false, true, false]);
  const requestConsent = await f.api("admin", "keeperPlanEdit", kit, {
    action: "enable",
    approvalToken: (await view())!.approvalToken,
    revision: 0,
  });
  assert.equal(requestConsent.plan.enabled, false);
  assert.equal(requestConsent.plan.pending.automatic, true);
  const confirmed = await view("a", {
    action: "approve",
    revision: 0,
    id: requestConsent.plan.pending.id,
  });
  assert.equal(confirmed?.enabled, true);
  at("07:59");
  await poll([false, true, true]);
  assert.equal((await view())?.history[0].result, "已错过");
  const request = uuid();
  await f.api("admin", "unitPowerSet", kit, {
    outlet: 3,
    on: false,
    expected: true,
    request,
  });
  assert.equal((await poll([false, true, true])).command?.id, request);
  await poll([false, true, false], { id: request, status: "confirmed" });
  at("08:00");
  assert.equal((await poll([false, true, false])).command, null);
  assert.equal((await view())?.history[0].result, "已跳过");
  await f.rows("update gh_unit_kits set revision=revision+1 where id=$1", [
    kit,
  ]);
  at("20:00");
  assert.equal((await poll([false, true, true])).command, null);
  assert.equal((await view())?.enabled, false);
  const v = (await view())!;
  await view("a", {
    action: "enable",
    approvalToken: v.approvalToken,
    revision: v.revision,
  });
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: owner,
    adopter: other,
  });
  assert.equal((await view())?.enabled, false);
  assert.equal((await view())?.canEnable, false);
  await assert.rejects(
    view("a", {
      action: "enable",
      approvalToken: v.approvalToken,
      revision: (await view())!.revision,
    }),
    /FORBIDDEN/,
  );
  assert.equal(
    standard({ unit: { species: "金鱼", age: "成体" } }).lightOff,
    "17:00",
  );
});

test("growth history is shared without private traits, membership is rechecked", async (t) => {
  const { f, kit, pet } = await fixture(t);
  for (const [kind, value] of [
    ["mass", "38"],
    ["length", "5.5"],
    ["trait", "private-mark"],
  ])
    await f.db.tx((sql) =>
      recordObservation(
        sql,
        "a",
        { pet, request: uuid(), kind, value, member: "青团" },
        f.now,
      ),
    );
  const read = (user: string) =>
    f.db.tx((sql) => mobileGrowth(sql, user, { pet, member: "青团" }, f.now));
  const shared = await read("b");
  assert.equal(shared.entries.length, 2);
  assert.ok(!JSON.stringify(shared).includes("private-mark"));
  assert.ok(JSON.stringify(await read("a")).includes("private-mark"));
  const staff = await f.api("admin", "keeperGrowth", kit, {
    pet,
    member: "青团",
  });
  assert.ok(staff.entries.some((x: any) => x.grams === 38));
  await f.api("admin", "keeperGrowth", kit, { pet: "razor" }, 404);
  await f.rows("delete from gh_trial_adoptions where user_id='b'");
  assert.equal((await read("b")).archive, null);
  await f.rows("update gh_trial_pets set kit_id=null where id=$1", [pet]);
  const unbound = await f.api("admin", "keeperPetGrowth", pet, {
    member: "青团",
  });
  assert.equal(unbound.pet, pet);
  assert.equal(unbound.pets.length, 1);
  assert.ok(unbound.entries.some((x: any) => x.grams === 38));
  await f.api("admin", "keeperPetGrowth", pet, { pet: "other" }, 404);
});

test("mobile AI proposals use selected model outside the transaction and never directly act", async (t) => {
  const { f, kit, pet, token, view } = await fixture(t);
  const host = express();
  host.use(express.json());
  mountMobile(host, f.db, f.env);
  const local = host.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => local.once("listening", resolve));
  t.after(() => {
    local.close();
  });
  const address = local.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/app/v1/keeper/";
  const payload = {
    pet,
    kit,
    revision: 0,
    text: "把开灯时间调到早上九点",
    lightOn: "08:00",
    lightOff: "20:00",
    mealAt: "10:00",
    oxygenAt: "06:00",
    note: "",
  };
  const send = (body: object, path = "plan/draft") =>
    fetch(url + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  const get = (path: string) =>
    fetch(url + path + "?pet=" + pet, {
      headers: { authorization: "Bearer " + token },
    }).then((r) => r.json());
  assert.equal((await get("plan")).plan.lightOn, "08:00");
  assert.equal((await get("growth")).archive.people.length, 3);
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.GH_CARE_PROVIDER = "bailian";
  process.env.DASHSCOPE_API_KEY = "test-only";
  process.env.GH_CARE_BASE_URL = "https://example.invalid/v1";
  await f.rows(
    "insert into gh_care_model_settings values('bailian','fixture-test',1)",
  );
  let response: object = {
    lightOn: "09:00",
    lightOff: "20:00",
    mealAt: "10:00",
    oxygenAt: "06:00",
    note: "",
    explanation: "按照你的安排推迟一小时。",
  };
  const original = globalThis.fetch;
  let changed = false,
    received = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(url)) return original(input, init);
      assert.equal(
        String(input),
        "https://example.invalid/v1/chat/completions",
      );
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "fixture-test");
      received = body.messages[1].content;
      if (changed)
        await f.rows("update gh_trial_pets set adopter=null where id=$1", [
          pet,
        ]);
      return Response.json({
        choices: [{ message: { content: JSON.stringify(response) } }],
      });
    },
  );
  const accepted = await send(payload);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), {
    ...response,
    model: "fixture-test",
  });
  assert.equal(JSON.parse(received).age, "幼龟");
  assert.ok(!received.includes(token));
  assert.equal((await view())?.lightOn, "08:00");
  assert.equal(
    (await f.rows("select * from gh_unit_switch_requests")).length,
    0,
  );
  const safe = response;
  response = { ...safe, enabled: true, outlet: 1 };
  assert.equal((await send(payload)).status, 422);
  response = { ...safe, lightOff: "23:55" };
  assert.equal((await send(payload)).status, 422);
  response = safe;
  const saved = await send(
    { ...payload, text: undefined, action: "save", lightOn: "09:00" },
    "plan",
  );
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).plan.enabled, false);
  assert.equal((await send(payload)).status, 409);
  changed = true;
  assert.equal((await send({ ...payload, revision: 1 })).status, 403);
});

test("approval binds the reviewed unit and simultaneous commands wait for the other receipt", async (t) => {
  const { f, kit, view, poll, at } = await fixture(t);
  const off = [false, false, false];
  await poll(off);
  const saved = (await view("a", {
    action: "save",
    revision: 0,
    lightOn: "06:00",
    lightOff: "18:00",
    mealAt: "11:00",
    note: "",
  }))!;
  const enable = async (p: NonNullable<typeof saved>) =>
    view("a", {
      action: "enable",
      revision: p.revision,
      approvalToken: p.approvalToken,
    });
  await f.rows("update gh_unit_kits set revision=revision+1 where id=$1", [
    kit,
  ]);
  await assert.rejects(enable(saved), /CONFLICT/);
  assert.equal((await enable((await view())!))?.enabled, true);
  at("06:00");
  const pump = (await poll(off)).command!;
  assert.equal(pump.outlet, 2);
  assert.equal((await poll(off)).command, null);
  const light = (
    await poll([false, true, false], { id: pump.id, status: "confirmed" })
  ).command!;
  assert.equal(light.outlet, 3);
  await poll([false, true, true], { id: light.id, status: "confirmed" });
  assert.deepEqual(
    (await view())!.history.slice(0, 2).map((x) => x.result),
    ["已确认", "已确认"],
  );
  await f.rows(
    `update equipment_assets set data=jsonb_set(data,'{inventory,condition}','"unchecked"') where id='lamp'`,
  );
  const unchecked = (await view())!;
  assert.equal(unchecked.enabled, false);
  await assert.rejects(enable(unchecked), /POWER_STALE/);
  await f.rows(
    `update equipment_assets set data=jsonb_set(data,'{inventory,condition}','"normal"') where id='lamp'`,
  );
  at("18:00");
  assert.equal((await poll([false, true, true])).command, null);
  assert.equal((await view())?.enabled, false);
});

test("a dry enclosure overrides species guesses and a subadult is not classified as an adult", () => {
  const dry = { profile: "dry", unit: { species: "龟", age: "亚成年" } };
  assert.equal(unitFacts(dry).adult, false);
  assert.deepEqual(
    slots(dry, standard(dry)).map((t) => t.outlet),
    [3, 3],
  );
});

test("an installed legacy strip reports each signal, allows consent and never trusts a post-repair device", async (t) => {
  const { f, poll, view, at } = await fixture(t, true);
  await poll([true, true, true]);
  const before = (await view())!;
  assert.equal(before.online, true);
  assert.equal(before.ready, true);
  assert.deepEqual(
    before.outlets.map((o) => o.on),
    [true, true, true],
  );
  const change = (await view("a", {
    action: "save",
    revision: 0,
    approvalToken: before.approvalToken,
    lightOn: "08:00",
    lightOff: "20:00",
    mealAt: "11:00",
    oxygenAt: "07:15",
    note: "观察水面",
  }))!;
  assert.equal(
    change.tasks.find((x) => x.title.includes("打氧泵"))?.time,
    "07:15",
  );
  await view("a", {
    action: "enable",
    revision: 1,
    approvalToken: change.approvalToken,
  });
  at("06:00");
  assert.equal((await poll([true, false, false])).command, null);
  at("07:15");
  const pump = (await poll([true, false, false])).command!;
  assert.equal(pump.outlet, 2);
  assert.equal(pump.on, true);
  await poll([true, true, false], { id: pump.id, status: "confirmed" });
  await f.rows(
    `update equipment_assets set data=jsonb_set(data,'{state}','"maintenance"') where id='air'`,
  );
  await f.rows(
    `update equipment_assets set data=jsonb_set(data,'{state}','"installed"') where id='air'`,
  );
  await poll([true, true, false]);
  const repaired = (await view())!;
  assert.equal(repaired.online, true);
  assert.equal(repaired.ready, false);
  assert.equal(repaired.enabled, false);
  assert.match(repaired.reason, /复检/);
  f.advance(16000);
  assert.equal((await view())?.online, false);
});

test("a proposed update never replaces a running plan until adopter approval, and unadopted saves start automatically", async (t) => {
  const { f, kit, pet, view, poll, at } = await fixture(t);
  await poll([true, true, true]);
  const initial = (await view())!;
  await view("a", {
    action: "enable",
    revision: 0,
    approvalToken: initial.approvalToken,
  });
  const change = {
    action: "save",
    revision: 1,
    approvalToken: initial.approvalToken,
    lightOn: "09:00",
    lightOff: "20:00",
    mealAt: "11:00",
    oxygenAt: "07:00",
    note: "观察",
  };
  const submit = async () =>
    (await f.api("admin", "keeperPlanEdit", kit, change)).plan;
  const pending = await submit();
  assert.equal(pending.enabled, true);
  assert.equal(pending.lightOn, "08:00");
  assert.equal(pending.pending.lightOn, "09:00");
  assert.equal(pending.pending.canApprove, false);
  const vote = { action: "approve", revision: 1, id: pending.pending.id };
  await f.api("admin", "keeperPlanEdit", kit, vote, 403);
  await assert.rejects(view("b", vote), /FORBIDDEN/);
  assert.equal((await view("a", { ...vote, action: "reject" }))?.enabled, true);
  await assert.rejects(view("a", vote), /CONFLICT/);
  const newProposal = await submit();
  const accepted = (await view("a", { ...vote, id: newProposal.pending.id }))!;
  assert.equal(accepted.revision, 2);
  assert.equal(accepted.enabled, false);
  assert.equal(accepted.lightOn, "09:00");
  await f.rows("update gh_trial_pets set adopter=null where id=$1", [pet]);
  const privateOnly = (await view("b"))!;
  assert.equal(privateOnly.requiresConsent, true);
  assert.equal(privateOnly.canReview, true);
  assert.equal(privateOnly.canEnable, false);
  const waiting = (
    await f.api("admin", "keeperPlanEdit", kit, {
      ...change,
      revision: 2,
      approvalToken: privateOnly.approvalToken,
    })
  ).plan;
  assert.ok(waiting.pending);
  await f.rows("delete from gh_trial_adoptions where pet_id=$1", [pet]);
  const unowned = (await view())!;
  assert.equal(unowned.requiresConsent, false);
  assert.equal(unowned.pending, null);
  assert.equal(unowned.enabled, false);
  await f.api(
    "admin",
    "keeperPlanEdit",
    kit,
    { ...change, revision: 2, approvalToken: privateOnly.approvalToken },
    409,
  );
  const automatic = (
    await f.api("admin", "keeperPlanEdit", kit, {
      ...change,
      revision: 2,
      approvalToken: unowned.approvalToken,
    })
  ).plan;
  assert.equal(automatic.enabled, true);
  assert.equal(automatic.pending, null);
  at("07:00");
  assert.equal((await poll([false, false, true])).command?.outlet, 2);
  await f.rows("insert into gh_trial_adoptions values('b',$1,$2)", [
    pet,
    f.now,
  ]);
  assert.equal((await view())?.enabled, false);
});

test("both authenticated assessment routes store bounded summaries, reject stale adoption and do not execute", async (t) => {
  const { f, kit, pet, token, view } = await fixture(t);
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.GH_CARE_PROVIDER = "bailian";
  delete process.env.DASHSCOPE_API_KEY;
  const first = await f.api("admin", "keeperPlanAssess", kit, { revision: 0 });
  assert.match(first.plan.assessment.origin, /北美/);
  assert.equal(first.plan.assessment.health, "信息不足");
  assert.equal(first.plan.assessmentCurrent, true);
  assert.equal(first.plan.enabled, false);
  const host = express();
  host.use(express.json());
  mountMobile(host, f.db, f.env);
  const local = host.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => local.once("listening", resolve));
  t.after(() => {
    local.close();
  });
  const addr = local.address();
  assert.ok(addr && typeof addr === "object");
  const run = (auth: string) =>
    fetch("http://127.0.0.1:" + addr.port + "/app/v1/keeper/plan/assess", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: "Bearer " + auth,
      },
      body: JSON.stringify({ pet, kit, revision: 0 }),
    });
  assert.equal((await run(nonce())).status, 401);
  assert.equal((await run(token)).status, 429);
  f.advance(61000);
  const live = await run(token);
  assert.equal(live.status, 200);
  const ai = (await live.json()).plan.assessment;
  assert.equal(ai.hasImage, false);
  const save = {
    action: "save",
    revision: 0,
    assessmentAt: ai.at,
    ...ai.recommendation,
  };
  await assert.rejects(view("a", { ...save, mealAt: "15:00" }), /CONFLICT/);
  const latest = await view("a", save);
  assert.equal(latest?.assessmentCurrent, false);
  assert.equal(latest?.enabled, false);
  const history = await f.api("admin", "keeperGrowth", kit, { pet });
  assert.ok(
    history.entries.some(
      (x: any) => x.kind === "assessment" && x.detail.includes("信息不足"),
    ),
  );
  assert.equal(
    (await f.rows("select 1 from gh_unit_switch_requests")).length,
    0,
  );
});

async function paintedFixture(t: test.TestContext) {
  const base = await fixture(t);
  const { f, kit, strip, device, assets, view, poll } = base;
  await f.rows(
    "update gh_unit_kits set data=jsonb_set(data,'{unit,age}',to_jsonb('成年 4–5 岁'::text)) where id=$1",
    [kit],
  );
  const baskingAsset = "basking",
    asset = "feeder";
  for (const [id, plan, location] of [
    [
      baskingAsset,
      "GH-030",
      `内测单元 · 排插 ${strip} · 插孔 4 · 涂鸦 ${device} / switch_4`,
    ],
    [asset, "GH-040", "内测单元 · 涂鸦喂食器 · test-feeder"],
  ]) {
    await f.rows("insert into equipment_assets values($1,$2,$3)", [
      id,
      plan,
      JSON.stringify({
        state: "installed",
        inventory: { in_stock: true, condition: "normal" },
        location,
      }),
    ]);
  }
  await f.api("admin", "unitPowerPair", kit, {
    strip,
    device,
    assets,
    baskingAsset,
  });
  const { key } = await f.api("admin", "unitPowerFeederPair", kit, {
    asset,
    device: "test-feeder",
  });
  async function report(id?: string) {
    f.advance(5);
    return f.db.tx((sql) =>
      feederReport(
        sql,
        "Bearer " + key,
        {
          asset,
          v: 2,
          at: f.now,
          pulse: 1,
          on: false,
          halfSecond: true,
          ...(id && { receipt: { id, status: "off" } }),
        },
        f.now,
      ),
    );
  }
  await report();
  const independent = {
    seconds: 0.5,
    times: ["11:00", "17:00"],
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    dailyLimit: 6,
    minGapMinutes: 0,
    automatic: true,
    remote: true,
    reserveAutomatic: true,
  };
  await f.api("admin", "unitPowerFeederAction", kit, {
    kind: "save",
    request: uuid(),
    revision: 0,
    confirmed: true,
    plan: independent,
  });
  await poll([true, false, false, false]);
  const draft = async () => {
    const p = (await view())!;
    return {
      action: "smart",
      revision: p.revision,
      approvalToken: p.approvalToken,
      smartToken: p.painted!.token,
      start: true,
      confirmed: true,
      ...p.painted!.recommended,
    };
  };
  return { ...base, report, draft, independent };
}

test("adult group: four small portions replace two independent timers; only S2, S3 and S4 are scheduled", async (t) => {
  const { f, kit, poll, view, at, report, draft, independent } =
    await paintedFixture(t);
  const old = (await view())!;
  assert.equal(old.enabled, false);
  assert.equal(old.smart, undefined);
  assert.deepEqual(old.painted?.feeder?.times, independent.times);
  assert.deepEqual(
    old.tasks
      .filter((item) => item.title.startsWith("喂食器"))
      .map((item) => [item.time, item.mode]),
    [
      ["11:00", "设备自动"],
      ["17:00", "设备自动"],
    ],
  );
  assert(
    !old.tasks.some(
      (item) => item.mode === "人工" || /观察|巡查/.test(item.title),
    ),
  );
  assert.equal((await view("b"))?.painted, undefined);
  const edit = await draft();
  assert.deepEqual(edit.smart.devices, {
    light: true,
    bask: true,
    oxygen: true,
  });
  assert.deepEqual(edit.smart.weekdays, independent.weekdays);
  assert.deepEqual(
    [edit.mealAt, ...edit.smart.extraTimes],
    ["10:00", "12:00", "14:00", "16:00"],
  );
  await assert.rejects(view("b", edit), /FORBIDDEN/);
  await assert.rejects(view("a", { ...edit, channel: uuid() }), /FORBIDDEN/);
  await assert.rejects(view("a", { ...edit, confirmed: false }), /INPUT/);
  await assert.rejects(
    view("a", { ...edit, smart: { ...edit.smart, baskOff: "21:00" } }),
    /INPUT/,
  );
  for (const extraTimes of [
    ["10:30"],
    ["19:00"],
    ["13:00", "12:00"],
    ["11:00", "12:00", "13:00", "14:00"],
  ])
    await assert.rejects(
      view("a", { ...edit, smart: { ...edit.smart, extraTimes } }),
    );
  assert.deepEqual(
    (await f.api("admin", "unitPowerRead", kit)).feeder.control.plan,
    independent,
  );
  const plan = (await view("a", edit))!;
  assert.equal(plan.enabled, true);
  assert.equal(plan.painted?.feeder?.active, true);
  assert.equal(plan.painted?.feeder?.minGapMinutes, 60);
  assert.equal(plan.tasks.length, 9);
  assert(plan.tasks.every((item) => item.mode === "设备自动"));
  assert.equal(
    plan.tasks.filter((t) => t.title.startsWith("喂食器")).length,
    4,
  );
  assert.deepEqual(
    await f.rows("select outlet from gh_unit_switch_requests"),
    [],
  );
  await assert.rejects(
    view("a", { action: "reset", revision: plan.revision }),
    /CONFLICT/,
  );
  const state = [true, false, false, false];
  async function switchSlot(time: string, outlet: number, on: boolean) {
    at(time);
    if (outlet === 4 && on)
      assert.equal((await poll(state.slice(0, 3))).command, null);
    const command = (await poll(state)).command!;
    assert.equal(command.outlet, outlet);
    assert.equal(command.on, on);
    state[outlet - 1] = on;
    assert.equal(
      (await poll(state, { id: command.id, status: "confirmed" })).command,
      null,
    );
  }
  await switchSlot("06:00", 2, true);
  await switchSlot("08:00", 3, true);
  await switchSlot("09:00", 4, true);
  for (const time of ["10:00", "11:00", "12:00", "14:00", "16:00", "17:00"]) {
    at(time);
    f.advance(-5000);
    assert.equal((await report()).command, undefined);
    f.advance(5000);
    const meal = (await report()).command;
    if (independent.times.includes(time)) {
      assert.equal(meal, undefined);
      continue;
    }
    assert.equal(meal?.kind, "feed");
    assert.equal(meal?.seconds, 0.5);
    f.advance(700);
    assert.equal((await report(meal!.id)).command, undefined);
    assert.equal((await report()).command, undefined);
  }
  await switchSlot("19:00", 4, false);
  await switchSlot("20:00", 3, false);
  assert.deepEqual(state, [true, true, false, false]);
  assert.equal(
    (await f.rows("select * from gh_feeder_runs where status='off'")).length,
    4,
  );
  assert.deepEqual(
    await f.rows(
      "select * from gh_unit_switch_requests where outlet=1 or (outlet=2 and not desired)",
    ),
    [],
  );
  const paused = await view("a", { action: "pause", revision: plan.revision });
  assert.equal(paused?.enabled, false);
  assert.equal(paused?.painted?.feeder?.automatic, false);
});

test("smart approvals bind the full plan, forbid an old-client vote and reject changed hardware or feeder grants", async (t) => {
  const { f, kit, view, draft, owner, other, independent, report, poll } =
    await paintedFixture(t);
  const proposed = await f.api("admin", "keeperPlanEdit", kit, await draft());
  const p = proposed.plan;
  assert.equal(p.enabled, false);
  assert.equal(p.pending.smart.extraTimes.length, 3);
  assert.deepEqual(
    (await f.api("admin", "unitPowerRead", kit)).feeder.control.plan,
    independent,
  );
  const approve = { action: "approve", revision: p.revision, id: p.pending.id };
  await assert.rejects(view("a", approve), /CONFLICT/);
  await assert.rejects(
    view("a", { ...approve, smartToken: p.painted.token }),
    /CONFLICT/,
  );
  const approved = await view("a", {
    ...approve,
    smartToken: p.painted.token,
    modesConfirmed: true,
  });
  assert.ok(approved?.enabled && approved.painted?.feeder?.active);
  const change = await draft();
  await f.api("admin", "unitPowerFeederAction", kit, {
    kind: "pause",
    request: uuid(),
    revision: approved.painted.feeder.revision,
  });
  await assert.rejects(view("a", change), /CONFLICT/);
  assert.equal((await view())?.painted?.feeder?.active, false);
  await assert.rejects(view("a", await draft()), /FEEDER_UNSAFE/);
  const lampOnly = {
    ...change,
    smartToken: (await view())!.painted!.token,
    smart: { ...change.smart, feed: false },
  };
  await f.rows(
    "update equipment_assets set data=jsonb_set(data,'{inventory,condition}',to_jsonb('fault'::text)) where id='basking'",
  );
  await assert.rejects(view("a", lampOnly), /CONFLICT/);
  await report();
  assert.equal((await poll([true, true, true, true])).command, null);
  assert.equal((await view())?.enabled, false);
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: owner,
    adopter: other,
  });
  assert.equal((await view())?.painted?.canEdit, true);
  assert.equal((await view())?.canEnable, false);
  const settings = await draft();
  await assert.rejects(view("a", settings), /FORBIDDEN/);
  const saved = await view("a", {
    ...settings,
    start: false,
    confirmed: false,
  });
  assert.equal(saved?.enabled, false);
  assert.ok(saved?.smart);
});

test("a tank member's refusal blocks the linked dispenser but not the lamp schedule", async (t) => {
  const { f, pet, view, draft, report, at } = await paintedFixture(t);
  await view("a", await draft());
  await f.db.tx((sql) =>
    recordObservation(
      sql,
      "a",
      {
        pet,
        request: uuid(),
        kind: "meal",
        value: "观察到拒食",
        member: "青团",
      },
      f.now,
    ),
  );
  const held = await view();
  assert.ok(held?.painted?.hold);
  assert.equal(held.painted.recommended.smart.feed, false);
  at("10:00");
  f.advance(-5000);
  await report();
  f.advance(5000);
  assert.equal((await report()).command, undefined);
  assert.equal((await view())?.painted?.feeder?.active, false);
  assert.equal((await view())?.enabled, true);
});

test("all 16 mode combinations bind consent and only generate automatic outlet slots", () => {
  const data = { unit: { species: "东部锦龟", age: "成年" } };
  const { recommended } = paintedRoutine(data, false, true);
  const fingerprints = new Set<string>();
  for (let n = 0; n < 16; n++) {
    const devices = { light: !!(n & 1), bask: !!(n & 2), oxygen: !!(n & 4) };
    const s = {
      ...recommended,
      smart: { ...recommended.smart, devices, feed: !!(n & 8) },
    };
    validateTiming(s);
    fingerprints.add(binding({}, s));
    const outlets = slots(data, s)
      .map((x) => x.outlet)
      .sort();
    assert.deepEqual(outlets, [
      ...(devices.oxygen ? [2] : []),
      ...(devices.light ? [3, 3] : []),
      ...(devices.bask ? [4, 4] : []),
    ]);
  }
  assert.equal(fingerprints.size, 16);
  const devices = { light: false, bask: false, oxygen: false };
  const feedOnly = {
    ...recommended,
    lightOn: "15:00",
    lightOff: "15:01",
    smart: { ...recommended.smart, baskOn: "20:00", baskOff: "06:00", devices },
  };
  validateTiming(feedOnly);
  assert.throws(() =>
    validateTiming({
      ...feedOnly,
      smart: { ...feedOnly.smart, devices: { ...devices, light: true } },
    }),
  );
  assert.throws(() =>
    validateTiming({
      ...feedOnly,
      smart: { ...feedOnly.smart, devices: { ...devices, bask: true } },
    }),
  );
  const { devices: ignored, ...legacy } = recommended.smart;
  assert.deepEqual(
    slots(data, { ...recommended, smart: legacy }),
    slots(data, recommended),
  );
});

test("feed-only runs with manual lamps and pump, and all-manual stops timers after explicit approval only", async (t) => {
  const { f, kit, draft, view, at, poll, report } = await paintedFixture(t);
  const devices = { light: false, bask: false, oxygen: false };
  const edit = await draft();
  await poll([true, false, false]);
  const feeding = await view("a", {
    ...edit,
    smart: { ...edit.smart, devices },
  });
  assert(feeding?.enabled);
  assert.equal(feeding.painted?.baskReady, false);
  assert.deepEqual(
    feeding.tasks.map((x) => x.time),
    ["10:00", "12:00", "14:00", "16:00"],
  );
  const { devices: omitted, ...legacy } = edit.smart;
  await assert.rejects(
    view("a", { ...(await draft()), smart: legacy }),
    /CONFLICT/,
  );
  for (const time of ["06:00", "08:00", "09:00"]) {
    at(time);
    assert.equal((await poll([true, false, false, false])).command, null);
  }
  at("10:00");
  f.advance(-5000);
  await report();
  f.advance(5000);
  const run = (await report()).command!;
  assert.equal(run.seconds, 0.5);
  f.advance(700);
  await report(run.id);
  await poll([true, false, false, false]);
  const change = await draft();
  const { plan: p } = await f.api("admin", "keeperPlanEdit", kit, {
    ...change,
    smart: { ...change.smart, devices, feed: false },
  });
  assert(p.pending.automatic && p.painted.feeder.active);
  assert.equal(p.tasks.length, 4);
  const approve = {
    action: "approve",
    id: p.pending.id,
    revision: p.revision,
    smartToken: p.painted.token,
  };
  await assert.rejects(view("a", approve), /CONFLICT/);
  const manual = await view("a", { ...approve, modesConfirmed: true });
  assert.equal(manual?.enabled, false);
  assert.deepEqual(manual?.tasks, []);
  assert.equal(manual?.painted?.feeder?.automatic, false);
  assert.equal(manual?.painted?.feeder?.remote, true);
  at("12:00");
  assert.equal((await report()).command, undefined);
  assert.deepEqual(await f.rows("select * from gh_unit_switch_requests"), []);
});

test("saving a draft preserves independent timings, applying pump only disables those timings and leaves S1/S3/S4 alone", async (t) => {
  const { draft, view, at, poll, report, independent, f, kit } =
    await paintedFixture(t);
  const settings = async (start: boolean) => {
    const edit = await draft();
    return view("a", {
      ...edit,
      start,
      confirmed: start,
      smart: {
        ...edit.smart,
        feed: false,
        devices: { light: false, bask: false, oxygen: true },
      },
    });
  };
  const saved = await settings(false);
  assert.deepEqual(saved?.painted?.feeder?.times, independent.times);
  assert.equal(saved?.painted?.feeder?.automatic, true);
  const active = await settings(true);
  assert.equal(active?.enabled, true);
  assert.deepEqual(
    active?.tasks.map((x) => x.time),
    ["06:00"],
  );
  const config = (await f.api("admin", "unitPowerRead", kit)).feeder.control
    .plan;
  assert(!config.automatic && config.remote);
  at("06:00");
  const pump = (await poll([true, false, false, false])).command!;
  assert.equal(pump.outlet, 2);
  assert(pump.on);
  await poll([true, true, false, false], { id: pump.id, status: "confirmed" });
  for (const time of ["08:00", "09:00", "11:00", "17:00", "19:00", "20:00"]) {
    at(time);
    f.advance(-5000);
    await report();
    f.advance(5000);
    assert.equal((await report()).command, undefined);
    assert.equal((await poll([true, true, false, false])).command, null);
  }
  assert.deepEqual(await f.rows("select outlet from gh_unit_switch_requests"), [
    { outlet: 2 },
  ]);
});
