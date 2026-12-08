import test from "node:test";
import assert from "node:assert/strict";
import { uuid } from "../services/api/base";
import { garden } from "./companion-fixture";
import type { AquaticSnapshot } from "../packages/contracts/aquatic";
async function scene(t: test.TestContext) {
  const g = await garden(t);
  for (const role of ["admin", "finance", "keeper"]) await g.staff(role);
  const read = async (suffix = "", mode = "simulation") =>
    g.api(
      "finance",
      "aquaticDesk",
      "",
      {},
      200,
      "?mode=" + mode + suffix,
    ) as Promise<AquaticSnapshot>;
  const send = (b: object, status = 200, who = "admin") =>
    g.api(who, "recordAquaticEvent", "", b, status);
  const draft = async (kind: string, fields: object) => ({
    kind,
    request_id: uuid(),
    at_ms: g.now,
    revision: (await read()).revision,
    source: uuid(),
    mode: "simulation",
    ...fields,
  });
  const add = async (kind: string, fields: object, status = 200) =>
    (await send(await draft(kind, fields), status)).id as string;
  const tank = (name: string, stage = "adult", species = "test-fish") =>
    add("tank", { name, stage, animal_kind: "fish", species });
  return { g, read, send, draft, add, tank };
}
test("aquatic inventory • 100 fish, audit replay, disjoint grading, stock and money conservation, retry and simultaneous oversell", async (t) => {
  const { g, read, send, draft, add, tank } = await scene(t);
  const home = await tank("A"),
    dst = await tank("B"),
    other = await tank("Other", "adult", "another");
  const intake = await draft("intake", {
    tank_id: home,
    name: "Spring",
    quantity: 100,
    amount_minor: 10000,
  });
  await send(intake, 403, "finance");
  await send(intake, 403, "keeper");
  await send(intake, 401, "a");
  const [one, two] = await Promise.all([send(intake), send(intake)]);
  assert.equal(one.id, two.id);
  const fish = one.id;
  await send({ ...intake, quantity: 101 }, 409);
  await add("move", { group_id: fish, tank_id: other, quantity: 1 }, 409);
  await add("move", { group_id: fish, tank_id: dst, quantity: 101 }, 409);
  await add("move", { group_id: fish, tank_id: dst, quantity: 0 }, 422);
  const grade = (
    group_id: string,
    assessed: number,
    premium: number,
    sample = false,
  ) => add("grade", { group_id, standard: "v1", assessed, premium, sample });
  await grade(fish, 10, 3, true);
  let q = (await read()).quality[0];
  assert.equal(q.premium, null);
  assert.equal(q.assessed, 0);
  const second = await add("move", {
    group_id: fish,
    tank_id: dst,
    quantity: 40,
  });
  await grade(fish, 60, 10);
  await grade(fish, 60, 12);
  q = (await read()).quality[0];
  assert.deepEqual(
    [q.assessed, q.premium, q.initial, q.sampled],
    [60, 12, 100, 10],
  );
  const then = g.now;
  g.advance(1);
  const ids: string[] = [];
  for (const tag of ["01", "02"])
    ids.push(await add("promote", { group_id: fish, tag }));
  q = (await read()).quality[0];
  assert.deepEqual([q.assessed, q.premium], [60, 12]);
  for (const id of ids) {
    await grade(id, 1, 1);
    await add("direction", { group_id: id, disposition: "breeding" });
    await add("direction", { group_id: id, disposition: "for_sale" }, 409);
    await add("sale", { group_id: id, quantity: 1, amount_minor: 100 }, 409);
  }
  q = (await read()).quality[0];
  assert.equal(q.assessed + q.unknown, 60);
  await grade(fish, 58, 10);
  q = (await read()).quality[0];
  assert.deepEqual([q.assessed, q.premium], [60, 12]);
  await grade(second, 40, 0);
  await add("direction", { group_id: second, disposition: "for_sale" });
  const sale = await draft("sale", {
    group_id: second,
    quantity: 10,
    amount_minor: 1800,
  });
  const results = await Promise.all([send(sale), send(sale)]);
  assert.deepEqual(results[0], results[1]);
  await add("loss", { group_id: second, quantity: 1 });
  function check(s: AquaticSnapshot["summary"]) {
    assert.deepEqual(
      [s.grouped, s.individuals, s.sold, s.lost, s.breeding],
      [87, 2, 10, 1, 2],
    );
    assert.deepEqual(
      [
        s.group_minor,
        s.individual_minor,
        s.sold_minor,
        s.lost_minor,
        s.actual_minor,
      ],
      [8700, 200, 1000, 100, 10000],
    );
    assert.equal(s.realized_profit_minor, null);
  }
  check((await read()).summary);
  await add("move", { group_id: fish, tank_id: dst, quantity: 20 });
  check((await read()).summary);
  assert.equal((await read("&as_of_ms=" + then)).summary.active, 100);
  assert.equal((await read("", "real")).summary.initial, 0);
  const a = await draft("sale", {
    group_id: second,
    quantity: 25,
    amount_minor: 2400,
  });
  await Promise.all([
    send(a),
    send({ ...a, source: uuid(), request_id: uuid() }, 409),
  ]);
  await add("sale", { group_id: second, quantity: 5, amount_minor: 1 }, 409);
  assert.equal((await read()).summary.sold, 35);
  const saleId = (await read()).events[0].id;
  await add("reverse", { event_id: saleId });
  check((await read()).summary);
  await add("reverse", { event_id: saleId }, 409);
  assert.equal(
    (await g.rows("select sum(quantity)::int n from aquatic_groups"))[0].n,
    89,
  );
});
test("aquatic inventory • shared expense remainder, mixed descent, new broods and strict provenance", async (t) => {
  const { read, add, tank } = await scene(t);
  const a = await tank("A"),
    b = await tank("B", "hatchling");
  const input = (name: string, amount_minor?: number) =>
    add("intake", { name, tank_id: a, quantity: 3, amount_minor });
  const first = await input("one", 101),
    second = await input("two");
  const share = {
    category: "labor",
    amount_minor: 13,
    minutes: 5,
    basis: "actual",
    method: "measured",
    shares: [
      { group_id: first, weight: 1 },
      { group_id: second, weight: 2 },
    ],
    source: "labor-1",
  };
  await add("shared", share);
  await add("shared", share, 409);
  const merged = await add("merge", { group_id: first, other_id: second });
  await add("move", { group_id: merged, tank_id: b, quantity: 1 }, 409);
  const x = await add("promote", { group_id: merged, tag: "ID" });
  await add("grade", {
    group_id: x,
    assessed: 1,
    premium: 1,
    sample: false,
    standard: "trial",
  });
  await add("direction", { group_id: x, disposition: "breeding" });
  const brood = {
    tank_id: b,
    quantity: 7,
    name: "young",
    parents: [x],
    amount_minor: 35,
  };
  await add("brood", brood, 409);
  await add("brood", { ...brood, parents: [x, x] }, 409);
  const child = await add("brood", {
    ...brood,
    unknown: "unidentified second parent",
  });
  const snap = await read();
  assert.equal(snap.summary.minutes, 5);
  assert.equal(snap.summary.actual_minor, 149);
  assert.equal(snap.summary.active, 13);
  assert.ok(snap.groups.find((r) => r.id === x)?.missing.includes("stock"));
  assert.deepEqual(snap.lots.find((l) => l.id === child)?.parents, [x]);
  assert.ok(
    snap.lots
      .filter((l) => l.id !== child)
      .every((l) => l.mixed && l.sold === null),
  );
  assert.equal(snap.quality[0].lot_id, null);
});
test("aquatic inventory • turtle retains its existing ID when moved, grows in place and leaves the tank on departure", async (t) => {
  const { g, read, add } = await scene(t);
  const shared = {
    mode: "simulation",
    species: "剃刀龟",
    source: "fixture",
    started_ms: g.now,
  };
  const batch = (
    await g.api("admin", "createFarmBatch", "", {
      ...shared,
      name: "T",
      request_id: uuid(),
    })
  ).id;
  const animal_id = (
    await g.api("admin", "createFarmAnimal", batch, {
      source: "fixture",
      started_ms: g.now,
      tag: "T",
      request_id: uuid(),
    })
  ).id;
  for (const name of ["first", "next"]) {
    const tank_id = await add("tank", {
      name,
      animal_kind: "turtle",
      species: shared.species,
      stage: "hatchling",
    });
    await add("turtle", { tank_id, animal_id });
  }
  const event = (kind: string) => ({
    kind,
    note: "review",
    source: "review",
    request_id: uuid(),
    at_ms: g.now,
  });
  await g.api(
    "admin",
    "recordFarmGrowth",
    animal_id,
    { ...event("growth"), carapace_mm: 42, scale_mm: 100 },
    422,
  );
  await g.api("admin", "recordFarmGrowth", animal_id, {
    ...event("growth"),
    carapace_mm: 42,
    scale_mm: 100,
    evidence_ref: "image-42",
  });
  await g.api("admin", "recordFarmGrowth", animal_id, event("adult"));
  const s = await read();
  assert.deepEqual(
    s.tanks.map((t) => t.quantity),
    [0, 1],
  );
  assert.equal(s.tanks[1].stage, "adult");
  assert.equal(s.turtles[0].id, animal_id);
  await g.api("admin", "recordFarmExit", animal_id, event("loss"));
  assert.deepEqual(
    (await read()).tanks.map((t) => t.quantity),
    [0, 0],
  );
});

test("mixed lots preserve disjoint pre-merge grades and traceable contributions without assigning subsequent exits", async (t) => {
  const { read, add, tank } = await scene(t);
  const tank_id = await tank("common");
  const ids = [];
  for (const name of ["a", "b"]) {
    const group_id = await add("intake", {
      tank_id,
      name,
      quantity: 10,
      amount_minor: 101,
    });
    ids.push(group_id);
    await add("grade", {
      group_id,
      assessed: 10,
      premium: 2,
      sample: false,
      standard: "A",
    });
  }
  const pool = await add("merge", { group_id: ids[0], other_id: ids[1] });
  await add("loss", { group_id: pool, quantity: 3 });
  const result = await read();
  assert.deepEqual(
    result.quality.map((r) => [r.assessed, r.premium]),
    [
      [10, 2],
      [10, 2],
    ],
  );
  assert.ok(result.lots.every((l) => l.mixed && l.lost === null));
  assert.deepEqual(
    result.events
      .find((e) => e.id === pool)
      ?.contributions?.map((c) => [c.quantity, c.actual_minor]),
    [
      [10, 101],
      [10, 101],
    ],
  );
  assert.equal(result.summary.actual_minor, 202);
});
