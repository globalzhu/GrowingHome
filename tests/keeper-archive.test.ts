import test from "node:test";
import assert from "node:assert/strict";
import { DAY, uuid } from "../services/api/base";
import { growthTrack, keeperArchive } from "../services/api/keeper-archive";
import {
  answerQuestion,
  keeperHome,
  prepareQuestion,
  recordObservation,
} from "../services/api/pet-keeper";
import { garden } from "./companion-fixture";

async function fixture(t: test.TestContext) {
  const f = await garden(t);
  const pet = "painted-1",
    kit = uuid(),
    owner = uuid();
  await f.rows(
    "insert into gh_app_accounts values('primary','a'),('shared','b')",
  );
  await f.rows("insert into gh_trial_profiles values($1,'a','primary')", [
    owner,
  ]);
  await f.rows("insert into gh_trial_adoptions values('b',$1,$2)", [
    pet,
    f.now,
  ]);
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    kit,
    JSON.stringify({
      unit: {
        name: "设备台账内部名称",
        age: "幼体",
        species: "东部锦龟",
        count: 2,
      },
      parts: [{ asset: "thermometer", role: "use" }],
    }),
  ]);
  await f.rows(
    "update gh_trial_pets set content=content || $1::jsonb, kit_id=$2, adopter=$3 where id=$4",
    [
      JSON.stringify({ name: "小东东们", members: ["豆", "豆沙"] }),
      kit,
      owner,
      pet,
    ],
  );
  const home = (user = "a") =>
    f.db.tx((sql) => keeperHome(sql, f.env, pet, user, "fixture"));
  const observe = (
    kind: string,
    value: string,
    member = "豆沙",
    corrects?: string,
    request = uuid(),
  ) =>
    f.db.tx((sql) =>
      recordObservation(
        sql,
        "a",
        { pet, kind, value, member, corrects, request },
        f.now,
      ),
    );
  const question = async (question: string) => {
    f.advance(61000);
    const { job } = await f.db.tx((sql) =>
      prepareQuestion(sql, "a", { pet, question, request: uuid() }, f.now),
    );
    assert.ok(job);
    const { answer, model } = await answerQuestion(f.db, {
      ...job,
      configured: false,
    });
    assert.equal(model, "记录摘要");
    return { job, answer };
  };
  return { f, kit, pet, home, observe, question };
}

test("private keeper archive spans the journal and resolves append-only corrections at observation time", async (t) => {
  const { f, home, observe, question, pet } = await fixture(t);
  for (const { id } of await f.rows("select id from gh_trial_pets")) {
    const card = await f.db.tx((sql) => keeperArchive(sql, id, f.now));
    assert.ok(card.species);
    assert.equal(card.people[0].grams, null);
  }
  const other = await home("b");
  assert.equal(other.archive, null);
  assert.equal(other.count, 0);
  await assert.rejects(
    f.db.tx((sql) =>
      prepareQuestion(
        sql,
        "b",
        { pet, request: uuid(), question: "体长？" },
        f.now,
      ),
    ),
    /OWNER_REQUIRED/,
  );
  await assert.rejects(observe("length", "0"), /INPUT/);
  await assert.rejects(observe("length", "10001"), /INPUT/);
  await assert.rejects(observe("length", "0x80"), /INPUT/);
  await assert.rejects(observe("trait", "a".repeat(161)));
  await observe("mass", "641", "豆");
  await observe("length", "4.8");
  const original = (await home()).memory[0];
  await observe("trait", "背甲左侧有浅色斑");
  await observe("meal", "观察到进食");
  await observe("meal", "观察到拒食");
  await observe("meal", "未看清是否进食");
  f.advance(DAY);
  await observe("length", "5.6");
  const measured = f.now;
  f.advance(DAY);
  const request = uuid();
  await observe("length", "4.7", "豆沙", original.id, request);
  await observe("length", "4.7", "豆沙", original.id, request);
  await assert.rejects(
    observe("length", "4.9", "豆沙", original.id, request),
    /REQUEST_CONFLICT/,
  );
  await assert.rejects(
    observe("length", "4.1", "豆沙", original.id),
    /OBSERVATION_STALE/,
  );
  const intermediate = (await home()).memory[0];
  await assert.rejects(
    observe("length", "8.3", "豆", intermediate.id),
    /OBSERVATION_STALE/,
  );
  await assert.rejects(
    observe("mass", "8.3", "豆沙", intermediate.id),
    /OBSERVATION_STALE/,
  );
  await observe("length", "4.6", "豆沙", intermediate.id);
  const corrected = await home();
  assert.equal(
    corrected.memory.find((m) => m.id === original.id)?.detail.correctedBy,
    intermediate.id,
  );
  assert.equal(corrected.memory[0].detail.observedAt, original.at);
  await f.rows(
    `insert into gh_keeper_memory select $1,'tank','telemetry','sensor',g::text,$2::bigint+g,
  jsonb_build_object('water_temperature_c',20+g/10.0) from generate_series(1,70) g`,
    [pet, f.now],
  );
  f.advance(100);
  const journal = await home(),
    archive = journal.archive!;
  assert.equal(journal.memory.length, 40);
  assert.equal(archive.count, 79);
  assert.equal(archive.telemetry, 70);
  assert.equal(archive.waterC, 27);
  assert.equal(archive.age, "幼体");
  assert.equal(archive.people[0].grams, 641);
  const p = archive.people[1];
  assert.deepEqual(
    [p.cm, p.firstCm, p.lengths, p.lengthAt],
    [5.6, 4.6, 2, measured],
  );
  assert.deepEqual([p.meals, p.eaten, p.refused], [3, 1, 1]);
  assert.equal(p.trait, "背甲左侧有浅色斑");
  assert.equal(p.grams, null);
  const track = (shared: boolean, before?: string, member = "豆沙") =>
    f.db.tx((sql) => growthTrack(sql, pet, before, member, shared));
  await assert.rejects(track(true, "invalid"));
  await assert.rejects(track(true, undefined, "未登记"), /MEMBER_REQUIRED/);
  const page = await track(true);
  assert.equal(page.entries.length, 40);
  assert.ok(page.entries.every((e) => e.kind === "telemetry"));
  for (const shared of [true, false]) {
    const series = await f.db.tx((sql) =>
      growthTrack(sql, pet, undefined, "豆沙", shared, true),
    );
    assert.deepEqual(
      series.entries.map((e) => e.cm),
      [5.6, 4.6],
    );
    assert.equal(series.next, null);
  }
  const all = await f.db.tx((sql) =>
    growthTrack(sql, pet, undefined, undefined, true, true),
  );
  assert.deepEqual(
    all.entries.map((e) => e.kind),
    ["length", "length", "mass"],
  );
  assert.ok(page.next);
  const older = await track(true, page.next);
  assert.equal(older.next, null);
  const entries = [...page.entries, ...older.entries];
  assert.equal(entries.length, 75);
  assert.equal(new Set(entries.map((e) => e.id)).size, 75);
  assert.deepEqual(
    entries.filter((e) => e.kind === "length").map((e) => e.cm),
    [5.6, 4.6],
  );
  assert.equal(entries.at(-1)?.at, original.at);
  assert.ok(entries.every((e) => e.member === null || e.member === "豆沙"));
  assert.doesNotMatch(
    JSON.stringify(entries),
    /背甲左侧|sensor|originalId|corrects/,
  );
  assert.ok(
    (await track(false, page.next)).entries.some((e) =>
      e.detail.includes("浅色斑"),
    ),
  );
  const first = await question("豆沙最早的体长是多少？");
  assert.match(first.answer, /豆沙.*4\.6 厘米/);
  assert.deepEqual(first.job.members, ["豆沙"]);
  assert.doesNotMatch(
    JSON.stringify(first.job.archive),
    /"grams":641|设备台账内部名称/,
  );
  assert.match((await question("豆沙体长变化？")).answer, /增加 1 厘米/);
  assert.match(
    (await question("豆沙12月11日体长是多少？")).answer,
    /4\.6 厘米/,
  );
  assert.match((await question("豆沙昨天的体长？")).answer, /5\.6 厘米/);
  assert.match((await question("豆沙有什么特征？")).answer, /背甲左侧/);
  assert.match(
    (await question("豆沙进食几次？")).answer,
    /观察到进食 1 次、拒食 1 次/,
  );
  assert.match((await question("最早水温多少？")).answer, /20\.1℃/);
  assert.match((await question("登记年龄和物种？")).answer, /东部锦龟.*幼体/);
  // Names can be reused after a departure without inheriting the former resident's data.
  for (const members of [["豆"], ["豆", "豆沙"]])
    await f.rows(
      "update gh_trial_pets set content=content||$1::jsonb where id=$2",
      [JSON.stringify({ members }), pet],
    );
  assert.equal((await home()).archive!.people[1].cm, null);
  assert.equal((await home()).archive!.people[0].grams, 641);
  await observe("length", "3");
  assert.equal((await home()).archive!.people[1].firstCm, 3);
});

test("camera-independent scoped unit history, sensor provenance, plans and execution receipts", async (t) => {
  const { f, kit, pet, question, home } = await fixture(t);
  await f.rows(
    "insert into equipment_assets values('thermometer','GH-015',$1)",
    [
      JSON.stringify({
        device_id: "probe",
        gateway_id: "gateway",
        inventory: { in_stock: true, condition: "normal" },
        state: "installed",
      }),
    ],
  );
  await f.rows(
    "insert into pets(id,habitat,name,species,zone,policy) values('probe-pet','room','test','turtle','garden','{}')",
  );
  for (const trusted of [false, true, true]) {
    f.advance(200);
    await f.rows(
      `insert into care_telemetry_raw values ('probe-pet','probe','gateway',$1,$2,'telemetry',$1,$3)`,
      [
        f.now,
        JSON.stringify({ water_temp_1: trusted ? 24.25 : 99, hidden: 100 }),
        trusted,
      ],
    );
    if (!trusted) assert.equal((await home()).archive!.telemetry, 0);
  }
  await f.rows(
    `insert into gh_unit_care_reviews values($1,$2,1,$3,'','{}','test','test',$4,'ready')`,
    [
      uuid(),
      kit,
      f.now,
      JSON.stringify({ feeding: { decision: "需要人工评估" } }),
    ],
  );
  await f.rows(
    "update gh_unit_care_reviews set state='accepted' where kit_id=$1",
    [kit],
  );
  for (const [kind, detail] of [
    ["plan", { action: "照明", result: "修订中" }],
    ["execution", { action: "照明", result: "未确认" }],
    ["reel", { seconds: 4 }],
  ]) {
    await f.rows(
      `insert into gh_keeper_memory values($1,$2,$3,'fixture','one',$4,$5)`,
      [pet, kit, kind, f.now, JSON.stringify(detail)],
    );
  }
  const profile = (await home()).archive!;
  assert.deepEqual(
    [
      profile.telemetry,
      profile.reels,
      profile.reviews,
      profile.plans,
      profile.executions,
    ],
    [1, 1, 1, 1, 1],
  );
  assert.equal(profile.waterC, 24.25);
  const reading = await question("今天的读数怎样？");
  assert.doesNotMatch(
    JSON.stringify(reading.job.evidence),
    /hidden|thermometer/,
  );
  assert.match(reading.answer, /24\.25℃/);
  assert.match((await question("最近执行回执？")).answer, /照明.*未确认/);
  assert.match((await question("修订过计划吗？")).answer, /照明.*修订中/);
  assert.match((await question("最早复核意见？")).answer, /需要人工评估/);
  assert.match(
    (await question("有没有影像？")).answer,
    /片段信息不能证明个体行为/,
  );
  assert.equal(
    (await f.db.tx((sql) => keeperArchive(sql, "guppy", f.now))).telemetry,
    0,
  );
  const track = (shared: boolean) =>
    f.db.tx((sql) => growthTrack(sql, pet, undefined, undefined, shared));
  const privateTrack = await track(false);
  assert.deepEqual(privateTrack.entries.map((e) => e.kind).sort(), [
    "execution",
    "plan",
    "review",
    "telemetry",
  ]);
  const sharedTrack = await track(true);
  assert.deepEqual(
    sharedTrack.entries.map((e) => e.kind),
    ["telemetry"],
  );
  assert.doesNotMatch(
    JSON.stringify(sharedTrack),
    /hidden|fixture|thermometer|设备台账|未确认|修订中/,
  );
  await f.rows("insert into equipment_assets values('camera','GH-005',$1)", [
    JSON.stringify({
      state: "installed",
      inventory: { in_stock: true, condition: "normal" },
    }),
  ]);
  await f.rows("update gh_unit_kits set data=data||$1::jsonb where id=$2", [
    JSON.stringify({
      phase: "active",
      parts: [{ asset: "camera", role: "use" }],
    }),
    kit,
  ]);
  await f.rows("insert into gh_unit_live values($1,'camera',$2,true,1)", [
    kit,
    uuid(),
  ]);
  await f.rows("insert into gh_unit_live_pages values($1,$2)", [pet, kit]);
  await f.rows(
    "insert into gh_keeper_reels values($1,$2,'camera','day',$3,$4,'{2,2}',true)",
    [uuid(), kit, f.now, [pet]],
  );
  await f.rows(
    `insert into gh_keeper_memory values($1,$2,'reel','camera','day',$3,'{"seconds":4}')`,
    [pet, kit, f.now],
  );
  assert.equal((await track(true)).entries[0].kind, "reel");
  await f.rows("update gh_keeper_reels set visible=false");
  assert.ok((await track(false)).entries.every((e) => e.kind !== "reel"));
  assert.ok((await track(true)).entries.every((e) => e.kind !== "reel"));
  await f.rows("update gh_keeper_reels set visible=true");
  await f.rows("update gh_unit_live set enabled=false");
  assert.ok((await track(false)).entries.every((e) => e.kind !== "reel"));
  await f.rows("update gh_trial_pets set published=false where id=$1", [pet]);
  await assert.rejects(home(), /NOT_FOUND/);
  assert.equal(
    (await f.db.tx((sql) => keeperArchive(sql, pet, f.now))).telemetry,
    1,
  );
});
