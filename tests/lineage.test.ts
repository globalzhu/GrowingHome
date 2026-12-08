import { test } from "node:test";
import assert from "node:assert/strict";
import { garden } from "./companion-fixture";
import { uuid, DAY } from "../services/api/base";
async function setup(t: test.TestContext) {
  const g = await garden(t),
    { staff, api } = g;
  for (const role of ["admin", "finance", "vet", "keeper"]) await staff(role);
  const start = g.now - DAY;
  const batch = (
    await api("admin", "createFarmBatch", "", {
      name: "亲本",
      mode: "simulation",
      species: "剃刀龟",
      source: "内部私密来源",
      request_id: uuid(),
      started_ms: start,
    })
  ).id;
  const animal = (
    await api("admin", "createFarmAnimal", batch, {
      tag: "私有标识",
      source: "内部记录",
      request_id: uuid(),
      started_ms: start,
    })
  ).id;
  const change = (
    kind: string,
    other: object = {},
    id = animal,
    status = 200,
  ) =>
    api(
      "admin",
      "recordFarmGrowth",
      id,
      {
        kind,
        note: "内部员工甲",
        source: "原始记录甲",
        request_id: uuid(),
        at_ms: g.now,
        ...other,
      },
      status,
    );
  const desk = async (role = "admin", mode = "simulation") =>
    api(role, "broodDesk", "", {}, 200, "?mode=" + mode);
  return { ...g, clock: g, batch, animal, change, desk };
}
test("breeding cohort snapshots its retained parent across reporting periods, unknown origin and offspring allocations remain independent", async (t) => {
  const { api, animal, batch, change, desk, clock: g, rows } = await setup(t);
  const draft = {
    request_id: uuid(),
    mode: "simulation",
    species: "剃刀龟",
    name: "秋季子代",
    source: "饲养记录-A1",
    started_ms: g.now,
    hatched_ms: g.now,
    dam: { animal_id: animal },
    sire: { unknown: "来源未能核实" },
    offspring: [{ tag: "秋一" }, { tag: "秋二" }, { tag: "秋三" }],
  };
  const create = (data: object, status = 200, role = "admin") =>
    api(role, "createBrood", "", data, status);
  await create(draft, 403, "vet");
  await create(draft, 409);
  await change("adult");
  const grade = await change("grade", { grade: "premium" });
  await change("disposition", { disposition: "breeding" });
  assert.equal((await desk()).candidates[0].id, animal);
  await create({ ...draft, sire: draft.dam }, 422);
  await create({ ...draft, mode: "real" }, 409);
  await create({ ...draft, species: "不同物种" }, 409);
  await create({ ...draft, offspring: [{ tag: "a" }, { tag: "A" }] }, 422);
  await create({ ...draft, started_ms: g.now - 1 }, 409);
  await create(
    {
      ...draft,
      offspring: [{ tag: "ok" }, { tag: "err", pet: "invalid-pet" }],
    },
    409,
  );
  assert.equal((await rows("select * from farm_batches")).length, 1);
  g.advance(4 * DAY);
  draft.hatched_ms = g.now;
  await g.staff("admin");
  await g.staff("finance");
  await g.staff("vet");
  const [{ id }, retry] = await Promise.all([create(draft), create(draft)]);
  assert.equal(retry.id, id);
  await create({ ...draft, name: "另一批" }, 409);
  await create(
    { ...draft, name: "另一批", source: " 饲养记录-a1 ", request_id: uuid() },
    409,
  );
  const [brood] = (await desk()).items;
  assert.equal(brood.dam.grade_id, grade.id);
  await assert.rejects(
    rows("insert into farm_offspring values($1,$2)", [animal, id]),
    /Lineage cycle/,
  );
  await assert.rejects(
    rows("update farm_broods set dam_id=$1 where id=$2", [
      brood.children[0].id,
      id,
    ]),
    /Immutable parentage/,
  );
  await api(
    "admin",
    "createFarmAnimal",
    brood.batch_id,
    {
      tag: "外来个体",
      source: "non-cohort",
      started_ms: g.now,
      request_id: uuid(),
    },
    409,
  );
  const snapshot = await api(
    "admin",
    "farmingDesk",
    "",
    {},
    200,
    "?mode=simulation",
  );
  assert.equal(
    snapshot.batches.find((x: any) => x.id === brood.batch_id).brood,
    true,
  );
  assert.equal(
    snapshot.animals.filter((x: any) => x.batch_id === brood.batch_id).length,
    3,
  );
  assert.equal(brood.sire, null);
  assert.equal(brood.sire_unknown, "来源未能核实");
  assert.equal(new Set(brood.children.map((x: any) => x.id)).size, 3);
  assert.ok(!brood.children.some((x: any) => x.id === animal));
  assert.deepEqual((await desk("admin", "real")).items, []);
  const cost = {
    request_id: uuid(),
    at_ms: g.now - DAY,
    amount_minor: 10001,
    basis: "actual",
    voucher: "票据第 9 行",
  };
  const post = (b: object, status = 200, role = "admin") =>
    api(role, "allocateBroodCost", id, b, status);
  await post(cost, 403, "finance");
  await post(cost, 403, "vet");
  const [one, two] = await Promise.all([post(cost), post(cost)]);
  assert.equal(one.id, two.id);
  await post({ ...cost, request_id: uuid() }, 409);
  const manual = {
    request_id: uuid(),
    rule: "direct",
    category: "operations",
    animal_ids: [animal],
    source: cost.voucher,
    at_ms: g.now,
    basis: "actual",
    amount_minor: 10001,
  };
  await api("admin", "recordFarmCost", batch, manual, 409);
  await api("admin", "recordFarmCost", batch, { ...manual, source: "仅亲本" });
  await post({ ...cost, voucher: "仅亲本", request_id: uuid() }, 409);
  await post({ ...cost, basis: "budget", request_id: uuid() });
  const expenses = (await desk("finance")).items[0].costs;
  assert.equal(expenses.length, 2);
  for (const line of expenses)
    assert.deepEqual(
      line.allocations.map((x: any) => x.amount_minor).sort(),
      [3333, 3334, 3334],
    );
  assert.equal((await desk("vet")).items[0].costs, null);
  const [sum] = await rows(
    "select sum(amount_minor)::int total from farm_costs where batch_id=$1 and basis='actual'",
    [brood.batch_id],
  );
  assert.equal(sum.total, 10001);
  await change("disposition", { disposition: "growing" });
  assert.equal((await desk()).candidates.length, 0);
  assert.equal((await desk()).items[0].dam.id, animal);
  const second = {
    ...draft,
    request_id: uuid(),
    dam: { unknown: "原有档案未载明" },
    source: "第二批",
    name: "双亲未知",
    offspring: [{ tag: "未知一" }],
  };
  await create(second);
  assert.equal((await desk()).items.length, 2);
  const audit = await rows(
    "select detail from audit where action in ('createBrood','allocateBroodCost','broodDesk')",
  );
  assert.doesNotMatch(JSON.stringify(audit), /饲养记录|票据|来源未能|私有标识/);
});
test("shared history projects corrected human facts only, requires staff permission, rotates, revokes and expires", async (t) => {
  const { api, animal, change, clock: g, rows } = await setup(t);
  const raw = await change("growth", {
    weight_g: 432,
    evidence_ref: "private-file",
  });
  await change("growth", {
    classification: "ai",
    model_version: "private-model",
    weight_g: 777,
    evidence_ref: "private-sensor",
  });
  await change("grade", { grade: "standard" });
  await api("keeper", "previewPassport", animal, {}, 403);
  await api("vet", "publishPassport", animal, { confirmed: true }, 403);
  const preview = await api("vet", "previewPassport", animal);
  assert.equal(preview.preview.records.length, 2);
  const publish = async () => {
    const a = await api("admin", "publishPassport", animal, {
      confirmed: true,
    });
    return a.path.split("/").at(-1);
  };
  const read = (token: string, status = 200) =>
    api("", "publicPassport", token, {}, status);
  const first = await publish();
  assert.deepEqual(await read(first), preview.preview);
  g.advance(1000);
  await change("growth", {
    corrects: raw.id,
    weight_g: 123,
    evidence_ref: "private-2",
  });
  const value = await read(first);
  assert.equal(
    value.records.find((x: any) => x.kind === "growth").weight_g,
    123,
  );
  assert.ok(value.records.some((x: any) => x.revision));
  assert.doesNotMatch(
    JSON.stringify(value),
    /432|777|private|内部|私有|来源|actor|species|animal_id|buyer|price|金钱|source|evidence/,
  );
  const token = await publish();
  await read(first, 404);
  await api("admin", "revokePassport", animal, {});
  await read(token, 404);
  const final = await publish();
  g.advance(7 * DAY);
  await read(final, 404);
  const audit = await rows("select * from audit");
  assert.ok(!JSON.stringify(audit).includes(first));
});

test("linked animal history scopes original telemetry, recomputed advice, manual assessments and execution to a UTC day and an authorized role", async (t) => {
  const g = await garden(t),
    { api, staff, db, env } = g;
  const { Worker } = await import("../services/worker/worker");
  const { recordClimate } = await import("../services/api/farm-care");
  for (const role of ["admin", "keeper", "finance"]) await staff(role);
  const start = g.now - 8 * 60000;
  const batch = (
    await api("admin", "createFarmBatch", "", {
      mode: "simulation",
      name: "A",
      species: "turtle",
      source: "private",
      request_id: uuid(),
      started_ms: start,
    })
  ).id;
  const animal = (
    await api("admin", "createFarmAnimal", batch, {
      source: "private",
      tag: "A-01",
      pet: "moss",
      request_id: uuid(),
      started_ms: start,
    })
  ).id;
  await db.tx(async (sql) => {
    for (let n = 0; n < 8; n++)
      await recordClimate(sql, "pond-sensor", "gw-pond", start + n * 60000, {
        temperature_c: n === 7 ? 30 : 25,
        humidity_percent: 63,
        leak: false,
        interlock: false,
        low_water: false,
      });
  });
  await api("finance", "careHistory", animal, {}, 403);
  await api("a", "careHistory", animal, {}, 401);
  await api("keeper", "careHistory", animal, {}, 422, "?day=2026-11-31");
  await api("keeper", "careHistory", animal, {}, 422, "?day=2026-12-09");
  const read = () => api("keeper", "careHistory", animal);
  const before = await read();
  assert.equal(before.samples.length, 8);
  assert.equal(before.analyses[0].status, "deviation");
  assert.equal(before.analyses[0].model, "mad-1");
  assert.deepEqual(
    before.analyses[0].source_ms,
    before.samples.map((s: any) => s.at_ms),
  );
  g.advance(180000);
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
  );
  await worker.tick();
  const meal = (await read()).meals[0];
  assert.ok(meal.verified && meal.receipt);
  assert.equal(meal.execution_source, "simulator");
  assert.equal(meal.media_source, "simulator");
  assert.equal(meal.outcome, null);
  await api("keeper", "farmEvidence", meal.job, {
    outcome: "unknown",
    evidence: "camera obscured",
  });
  const reviewed = (await read()).meals[0];
  assert.equal(reviewed.observer, "keeper");
  assert.equal(reviewed.observation, "camera obscured");
  assert.equal(reviewed.outcome, "unknown");
  assert.doesNotMatch(
    JSON.stringify(reviewed),
    /buyer|amount_minor|private|price/,
  );
});
