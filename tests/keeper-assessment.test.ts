import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { garden } from "./companion-fixture";
import { keeperAssessment } from "../packages/contracts/keeper-plan";
import { sign, uuid } from "../services/api/base";
import {
  prepareAssessment,
  analyzeAssessment,
  verifyAssessment,
} from "../services/api/keeper-assessment";
import { prepareDraft, draftAnswer } from "../services/api/keeper-draft";
import { mountUnitStream, recentUnitFrames } from "../services/api/unit-live";
import { recordObservation } from "../services/api/pet-keeper";

async function fixture(
  t: test.TestContext,
  species = "东部锦龟",
  profile = "water",
) {
  const f = await garden(t),
    kit = uuid(),
    pet = "painted-1",
    owner = uuid(),
    channel = uuid();
  const camera = "camera-fixture",
    probe = "probe-fixture";
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.GH_CARE_PROVIDER = "bailian";
  process.env.GH_CARE_BASE_URL = "https://example.invalid/v1";
  process.env.DASHSCOPE_API_KEY = "fixture";
  await f.rows(
    "insert into gh_care_model_settings values('bailian','approved-fixture',1)",
  );
  await f.rows("insert into gh_app_accounts values('fixture','a')");
  await f.rows("insert into gh_trial_profiles values($1,'a','private-owner')", [
    owner,
  ]);
  for (const [id, plan] of [
    [camera, "GH-005"],
    [probe, "GH-015"],
  ]) {
    await f.rows("insert into equipment_assets values($1,$2,$3)", [
      id,
      plan,
      JSON.stringify({
        state: "installed",
        inventory: { in_stock: true, condition: "normal" },
      }),
    ]);
  }
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    kit,
    JSON.stringify({
      unit: { name: "private-unit", species, age: "成年", count: 1 },
      phase: "active",
      profile,
      parts: [camera, probe].map((asset) => ({ asset, role: "use" })),
    }),
  ]);
  await f.rows(
    "update gh_trial_pets set adopter=$1,kit_id=$2,content=content || $3::jsonb where id=$4",
    [owner, kit, JSON.stringify({ members: ["private-animal"] }), pet],
  );
  await f.rows("insert into gh_unit_live values($1,$2,$3,true,1)", [
    kit,
    camera,
    channel,
  ]);
  await f.rows("insert into gh_unit_live_pages values($1,$2)", [pet, kit]);
  await f.rows(
    "insert into gh_unit_water(kit_id,asset_id,channel,observed_ms,celsius) values($1,$2,$3,$4,25)",
    [kit, probe, channel, f.now],
  );
  const app = express();
  mountUnitStream(app, f.db, f.env);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const put = async (seq: number, pattern = seq) => {
    f.advance(1800);
    const bytes = Buffer.alloc(188 * 2, 1);
    bytes[0] = bytes[188] = 0x47;
    for (const [mime, content] of [
      ["video/mp2t", bytes],
      ["image/jpeg", Buffer.from([255, 216, pattern, 255, 217])],
    ] as const) {
      const response: Response = await fetch(
        "http://127.0.0.1:" +
          address.port +
          "/app/v1/camera-ingest/" +
          channel +
          "/" +
          seq +
          "?duration=1.8",
        {
          method: "PUT",
          headers: {
            "Content-Type": mime,
            authorization:
              "Bearer " + sign(f.env.secret, "unit-ingest:" + channel),
          },
          body: new Uint8Array(content),
        },
      );
      assert.equal(response.status, 204);
    }
  };
  const observe = (kind: string, value: string) =>
    f.db.tx((sql) =>
      recordObservation(
        sql,
        "a",
        { pet, request: uuid(), kind, value, member: "private-animal" },
        f.now,
      ),
    );
  const prepare = () =>
    f.db.tx((sql) => prepareAssessment(sql, kit, pet, "a", f.now, f.env));
  const verify = (job: Awaited<ReturnType<typeof prepare>>) =>
    f.db.tx((sql) => verifyAssessment(sql, job, f.now));
  const draft = () =>
    f.db.tx((sql) =>
      prepareDraft(
        sql,
        "a",
        {
          kit,
          pet,
          revision: 0,
          text: "调整打氧",
          lightOn: "08:00",
          lightOff: "18:00",
          mealAt: "11:00",
          oxygenAt: "07:00",
          note: "",
        },
        f.now,
      ),
    );
  return { f, kit, pet, channel, put, observe, prepare, verify, draft };
}

const proposed = {
  lightOn: "08:30",
  lightOff: "19:30",
  mealAt: "10:30",
  oxygenAt: "07:30",
};
const vision = {
  visible: true,
  behavior: "伸展晒背",
  signs: [],
  origin: "待核实",
  habits: "待核实",
  reason: "成年个体在白天活动，安排白天观察进食，晚上留出黑暗休息时段。",
  recommendation: proposed,
};
function model(t: test.TestContext) {
  const original = globalThis.fetch;
  const state = { body: "", answer: vision as object };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("http://127.0.0.1:"))
        return original(input, init);
      assert.equal(
        String(input),
        "https://example.invalid/v1/chat/completions",
      );
      state.body = String(init!.body);
      assert.equal(JSON.parse(state.body).model, "approved-fixture");
      return Response.json({
        choices: [{ message: { content: JSON.stringify(state.answer) } }],
      });
    },
  );
  return state;
}
test("care assessment uses fresh published frames, archive and probe but no private notes or device actions", async (t) => {
  const { f, kit, pet, put, observe, prepare, verify, draft } =
      await fixture(t),
    mock = model(t);
  await observe("mass", "35");
  await observe("meal", "观察到进食");
  await observe("trait", "for-owner-only");
  await put(1);
  await put(2);
  const job = await prepare();
  const result = keeperAssessment.parse(await analyzeAssessment(job));
  assert.equal(result.model, "approved-fixture");
  assert.equal(result.health, "暂未见异常");
  assert.equal(result.mood, "可能较放松");
  assert.match(result.origin, /北美/);
  assert.equal(result.recommendation.oxygenAt, "07:30");
  const parts = JSON.parse(mock.body).messages[1].content;
  assert.equal(
    parts.filter((part: { type: string }) => part.type === "image_url").length,
    2,
  );
  const info = JSON.parse(parts[0].text);
  assert.equal(info.reference.origin, result.origin);
  assert.equal(info.members[0].grams, 35);
  assert.equal(info.members[0].eaten, 1);
  assert.equal(info.water[0].celsius, 25);
  assert.doesNotMatch(
    mock.body,
    /private-|for-owner-only|camera-fixture|probe-fixture/,
  );
  assert.doesNotMatch(JSON.stringify(result), /base64|jpeg|private-/);
  for (const table of [
    "gh_unit_switch_requests",
    "gh_keeper_plans",
    "gh_keeper_proposals",
  ])
    assert.equal((await f.rows("select 1 from " + table)).length, 0);
  await verify(job);
  await assert.rejects(prepare(), /SLOW_DOWN/);
  await f.rows(
    "insert into gh_keeper_assessments(kit_id,pet_id,at_ms,revision,scope,binding,data) values($1,$2,$3,0,$4,$5,$6)",
    [kit, pet, f.now, job.scope, job.fingerprint, JSON.stringify(result)],
  );
  mock.answer = { ...proposed, note: "", explanation: "把供氧检查调到早上。" };
  const edit = await draft();
  assert.equal(edit.input.assessment?.mood, result.mood);
  assert.equal((await draftAnswer(edit)).oxygenAt, "07:30");
  assert.ok(!mock.body.includes("for-owner-only"));
  await f.rows("update gh_unit_live set enabled=false where kit_id=$1", [kit]);
  await assert.rejects(verify(job), /CONFLICT/);
  f.advance(16 * 60000);
  assert.equal((await draft()).input.assessment, null);
});

test("without images or a model there is no alleged health finding or emotion; refuse unsafe plans", async (t) => {
  const { f, kit, prepare, observe, draft } = await fixture(
      t,
      "豹纹守宫",
      "dry",
    ),
    mock = model(t);
  await assert.rejects(
    f.db.tx((sql) => prepareAssessment(sql, kit, "razor", "a", f.now, f.env)),
    /FORBIDDEN/,
  );
  const job = await prepare();
  const info = await analyzeAssessment(job);
  assert.equal(info.health, "信息不足");
  assert.equal(info.mood, "无法判断");
  assert.equal(info.recommendation.oxygenAt, job.schedule.oxygenAt);
  assert.equal(info.hasImage, false);
  assert.equal(info.origin, "待核实");
  assert.deepEqual(info.recommendation, job.schedule);
  mock.answer = {
    ...vision,
    visible: false,
    behavior: "未看清",
    recommendation: { ...proposed, mealAt: "19:30" },
  };
  assert.deepEqual((await analyzeAssessment(job)).recommendation, job.schedule);
  mock.answer = {
    ...vision,
    visible: false,
    behavior: "未看清",
    reason: "画面显示伸展晒背，状态很好。",
  };
  assert.doesNotMatch((await analyzeAssessment(job)).reason, /伸展晒背/);
  mock.answer = { ...vision, recommendation: { ...proposed, heater: true } };
  await assert.rejects(analyzeAssessment(job), /INVALID_PROPOSAL/);
  mock.answer = { ...vision, reason: "确诊，需要注射药物" };
  await assert.rejects(analyzeAssessment(job), /INVALID_PROPOSAL/);
  mock.answer = { ...proposed, note: "", explanation: "请复核照明" };
  const edit = await draft();
  assert.equal((await draftAnswer(edit)).oxygenAt, job.schedule.oxygenAt);
  f.advance(61000);
  delete process.env.DASHSCOPE_API_KEY;
  await observe("meal", "观察到拒食");
  const fallback = await analyzeAssessment(await prepare());
  assert.equal(fallback.model, "档案摘要 · 未调用模型");
  assert.equal(fallback.health, "信息不足");
  assert.match(fallback.advice, /兽医/);
});

test("fish triage does not infer movements from duplicate frames, gaps or a stale stream", async (t) => {
  const { f, kit, pet, put, prepare, verify } = await fixture(
      t,
      "金鱼",
      "fish",
    ),
    mock = model(t);
  const frames = () => f.db.tx((sql) => recentUnitFrames(sql, f.env, kit, pet));
  await put(1);
  await put(2, 1);
  assert.equal((await frames())?.images.length, 1);
  await put(4);
  assert.equal((await frames())?.images.length, 1);
  await put(5);
  const job = await prepare();
  mock.answer = { ...vision, behavior: "正常活动", signs: ["反复浮头喘气"] };
  const result = await analyzeAssessment(job);
  assert.equal(result.health, "需尽快就医");
  assert.equal(result.mood, "无法判断");
  assert.deepEqual(result.recommendation, job.schedule);
  assert.match(result.advice, /兽医/);
  mock.answer = { ...vision, behavior: "未看清", signs: ["鳍或体色异常"] };
  assert.equal((await analyzeAssessment(job)).health, "疑似生病");
  f.advance(18001);
  assert.equal(await frames(), null);
  await f.rows("update gh_unit_kits set revision=revision+1 where id=$1", [
    kit,
  ]);
  await assert.rejects(verify(job), /CONFLICT/);
});
