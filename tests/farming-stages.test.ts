import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { uuid } from "../services/api/base";
import type { Row } from "../services/api/db";
import { garden } from "./companion-fixture";

test("ten entrants, six assessed and two premium: preserve both denominators across sales, breeding, reassessment and historical standards", async (t) => {
  const g = await garden(t);
  const { api, staff, rows } = g;
  for (const role of ["admin", "keeper", "vet", "finance"]) await staff(role);
  const base = {
    mode: "simulation",
    species: "turtle",
    source: "private field worksheet",
  };
  const rule = (version = 0, standard_version = 1) => ({
    ...base,
    request_id: uuid(),
    sale_stages: ["hatchling", "adult"],
    stages: ["hatchling", "juvenile", "adult"],
    version,
    standard_version,
  });
  const create = async (name: string) =>
    (
      await api("admin", "createFarmBatch", "", {
        ...base,
        name,
        started_ms: g.now,
        request_id: uuid(),
      })
    ).id;
  const batch = await create("Spring"),
    empty = await create("Summer");
  const report = (q = "", id = batch, status = 200) =>
    api("finance", "farmingReport", id, {}, status, q);
  const desk = (role = "admin") =>
    api(role, "farmingDesk", "", {}, 200, "?mode=simulation");
  const people: string[] = [];
  const event = (kind: string, fields: Row = {}) => ({
    kind,
    source: "worksheet",
    note: "recorded by staff",
    request_id: uuid(),
    at_ms: g.now,
    ...fields,
  });
  const save = (
    id: string,
    kind: string,
    fields: Row = {},
    status = 200,
    role = "keeper",
  ) => api(role, "recordFarmGrowth", id, event(kind, fields), status);
  const target = (id: string, disposition: string, status = 200) =>
    save(id, "disposition", { disposition }, status, "admin");
  const sell = (id: string, status = 200) =>
    api(
      "admin",
      "recordFarmExit",
      id,
      event("sale", { amount_minor: 4300 }),
      status,
    );
  const grade = (id: string, grade: string, other: Row = {}, status = 200) =>
    save(id, "grade", { grade, ...other }, status);
  const zero = (await report("", empty)).summary;
  assert.deepEqual(
    [zero.count, zero.graded, zero.premium, zero.ungraded],
    [0, 0, 0, 0],
  );
  assert.ok(zero.stages.every((s: Row) => s.count === 0 && s.graded === 0));
  for (let i = 0; i < 10; i++)
    people.push(
      (
        await api("admin", "createFarmAnimal", batch, {
          request_id: uuid(),
          tag: "tag-" + i,
          source: "invoice",
          started_ms: g.now,
        })
      ).id,
    );
  const [a, b, c, d, e, f, u] = people;
  await api("keeper", "saveFarmRule", "", rule(), 403);
  await api(
    "vet",
    "saveFarmRule",
    "",
    { ...rule(), stages: ["hatchling"] },
    422,
  );
  await api(
    "vet",
    "saveFarmRule",
    "",
    { ...rule(), sale_stages: ["adult", "adult"] },
    422,
  );
  const first = rule();
  await api("vet", "saveFarmRule", "", first);
  await api("vet", "saveFarmRule", "", first);
  await api("vet", "saveFarmRule", "", rule(), 409);
  assert.equal((await desk("keeper")).rules[0].source, null);
  assert.equal((await desk("keeper")).batches[0].overview, null);
  await grade(a, "premium", { classification: "ai" }, 422);
  const ai = await grade(a, "premium", {
    classification: "ai",
    evidence_ref: "asset-01",
    model_version: "test-model-1",
  });
  await grade(c, "premium", {
    classification: "ai",
    model_version: "test-model-1",
    evidence_ref: "asset-02",
  });
  assert.equal((await report()).summary.graded, 0);
  assert.equal((await sell(a, 409)).error.code, "FARM_GRADE_REQUIRED");
  await save(a, "disposition", { disposition: "growing" }, 403);
  await save(a, "stage", { stage: "subadult" }, 409);
  const grades: string[] = [];
  for (const id of [a, b, c, d, e, f])
    grades.push(
      (
        await grade(id, [a, b].includes(id) ? "premium" : "standard", {
          evidence_ref: "initial-" + id,
        })
      ).id,
    );
  await grade(c, "standard");
  await grade(c, "premium", {
    classification: "ai",
    model_version: "model-2",
    evidence_ref: "asset-03",
  });
  await target(b, "premium_hold");
  assert.equal(
    (await target(d, "premium_hold", 409)).error.code,
    "FARM_PREMIUM_REQUIRED",
  );
  assert.equal(
    (await target(b, "breeding", 409)).error.code,
    "FARM_ADULT_REQUIRED",
  );
  assert.equal((await sell(a, 409)).error.code, "FARM_NOT_FOR_SALE");
  const start = g.now;
  const original = await report();
  const top = (await desk()).batches.find((v: Row) => v.id === batch).overview;
  for (const x of [top, original.summary, original.summary.stages[0]]) {
    assert.deepEqual([x.premium, x.graded, x.count, x.ungraded], [2, 6, 10, 4]);
  }
  assert.equal(top.premium_yield_count, 2);
  assert.equal(top.dispositions.premium_hold, 1);
  assert.equal(top.dispositions.growing, 9);
  assert.equal(original.summary.revenue_minor, 0);
  assert.equal(original.summary.realized_profit_minor, null);
  g.advance(1000);
  await target(a, "for_sale");
  await sell(a);
  const sold = (await report()).animals.find((x: Row) => x.id === a);
  assert.equal(sold.state, "sold");
  assert.equal(sold.adult_ms, null);
  assert.equal(sold.grade_event_id, grades[0]);
  await save(b, "stage", { stage: "juvenile" });
  assert.equal(
    (await target(b, "for_sale", 409)).error.code,
    "FARM_GRADE_REQUIRED",
  );
  await grade(b, "premium");
  assert.equal(
    (await target(b, "for_sale", 409)).error.code,
    "FARM_SALE_STAGE",
  );
  await save(b, "stage", { stage: "adult" });
  await save(b, "stage", { stage: "juvenile" }, 409);
  await grade(b, "premium");
  await target(b, "breeding");
  assert.equal((await sell(b, 409)).error.code, "FARM_BREEDING_RELEASE");
  await target(b, "for_sale", 409);
  const bill = {
    request_id: uuid(),
    animal_ids: [b],
    basis: "actual",
    category: "feed",
    amount_minor: 123,
    rule: "direct",
    source: "post-retention care",
    at_ms: g.now,
  };
  await api("admin", "recordFarmCost", batch, bill);
  await api("admin", "recordFarmExit", u, event("loss"));
  const held = await report();
  assert.deepEqual(
    [
      held.summary.graded,
      held.summary.premium,
      held.summary.early_sold,
      held.summary.lost,
      held.summary.active,
      held.summary.dispositions.breeding,
    ],
    [6, 2, 1, 1, 8, 1],
  );
  assert.equal(held.summary.stages[0].early_sold, 1);
  assert.equal(held.summary.stages[3].breeding, 1);
  assert.equal(held.summary.stages[0].premium, 2);
  assert.equal(held.summary.revenue_minor, 4300);
  const parent = held.animals.find((x: Row) => x.id === b);
  assert.equal(parent.state, "active");
  assert.equal(parent.sale, null);
  assert.equal(parent.summary.actual_minor, 123);
  assert.equal(parent.summary.realized_profit_minor, null);
  assert.deepEqual(await report("?as_of_ms=" + start), original);
  g.advance(1000);
  const [revision, conflict] = await Promise.all([
    grade(a, "standard", { corrects: grades[0] }),
    grade(a, "standard", { corrects: grades[0] }, 409),
  ]);
  assert.equal(conflict.error.code, "FARM_CORRECTION");
  await grade(b, "premium", { corrects: grades[0] }, 409);
  await grade(a, "premium", { corrects: ai.id }, 409);
  const correction = await grade(a, "premium", {
    corrects: revision.id,
    evidence_ref: "second-review",
  });
  const revised = await report();
  const sale = revised.animals.find((x: Row) => x.id === a);
  assert.equal(sale.state, "sold");
  assert.equal(sale.sale.amount_minor, 4300);
  assert.equal(
    sale.events.find((x: Row) => x.id === grades[0]).superseded_by,
    revision.id,
  );
  assert.equal(
    sale.events.find((x: Row) => x.id === revision.id).superseded_by,
    correction.id,
  );
  assert.equal(
    sale.events.find((x: Row) => x.id === correction.id).at_ms,
    start,
  );
  assert.equal(
    sale.events.find((x: Row) => x.id === ai.id).model_version,
    "test-model-1",
  );
  assert.deepEqual(await report("?as_of_ms=" + start), original);
  await grade(b, "standard", { corrects: grades[1] });
  assert.equal((await report()).summary.stages[0].premium, 1);
  assert.equal((await report()).summary.premium, 2);
  await grade(b, "standard");
  await target(b, "for_sale", 409);
  await target(b, "growing");
  await target(b, "for_sale");
  await grade(b, "premium");
  await sell(b, 409);
  await target(b, "for_sale");
  await api("vet", "saveFarmRule", "", rule(1, 2));
  await api("vet", "saveFarmRule", "", rule(2, 1), 422);
  assert.equal((await sell(b, 409)).error.code, "FARM_GRADE_REQUIRED");
  const unseen = (await report()).summary;
  assert.deepEqual(
    [unseen.standard_version, unseen.graded, unseen.premium, unseen.ungraded],
    [2, 0, 0, 10],
  );
  assert.equal((await report("?standard_version=1")).summary.graded, 6);
  await grade(b, "standard");
  assert.equal((await report()).summary.graded, 1);
  await target(b, "for_sale");
  await sell(b);
  assert.equal((await report()).summary.revenue_minor, 8600);
  await report("?standard_version=3", batch, 422);
  await report("?as_of_ms=" + (g.now + 1), batch, 422);
  assert.deepEqual(await report("?as_of_ms=" + start), original);
  assert.ok((await rows("select 1 from farm_sales")).length === 2);
});

test("stage migration preserves existing adult reviews and terminal facts on every restart", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const apply = async (name: string) =>
    db.exec(
      await readFile(
        new URL("../services/api/migrations/" + name + ".sql", import.meta.url),
        "utf8",
      ),
    );
  await apply("001_core");
  await apply("066_farming");
  await db.exec(`insert into farm_batches values('b','simulation','Prior','turtle','receipt',1,1);
 insert into farm_animals(id,batch_id,tag,source,started_ms,recorded_ms,state,adult_ms,grade,graded_ms,ended_ms,departed_ms)
 values('a','b','tag','receipt',1,1,'sold',2,'premium',3,4,4);
 insert into farm_events(id,animal_id,kind,at_ms,recorded_ms,actor,source,note,grade) values
 ('adult','a','adult',2,2,'keeper','paper','check',null),('grade','a','grade',3,3,'keeper','paper','review','premium'),
 ('sale','a','sale',4,4,'admin','paper','sale',null);
 insert into farm_sales values('a','sale',100,'private');`);
  await apply("078_farming_stages");
  await apply("078_farming_stages");
  assert.deepEqual(
    (
      await db.query(
        "select grade_event_id,stage,grade,state from farm_animals",
      )
    ).rows,
    [
      {
        grade_event_id: "grade",
        stage: "adult",
        grade: "premium",
        state: "sold",
      },
    ],
  );
  assert.deepEqual(
    (await db.query("select amount_minor from farm_sales")).rows,
    [{ amount_minor: 100 }],
  );
});
