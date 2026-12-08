import assert from "node:assert/strict";
import test from "node:test";
import { operations } from "../packages/contracts/operations";
import { DAY, uuid, type Runtime } from "../services/api/base";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";

test("farming ledger • HTTP access, growth, immutable allocations, mortality and actual sales", async (t) => {
  const db = await database();
  const now = Date.parse("2027-03-23T16:00:00Z");
  const started = now - 40 * DAY;
  const roles = ["admin", "support", "operations", "finance", "keeper", "vet"];
  const env: Runtime = {
    now: () => now,
    local: true,
    secret: uuid(),
    staffKeys: Object.fromEntries(roles.map((r) => [r, uuid()])),
    mail: async () => {},
    mediaBase: "http://local.invalid/media",
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const origin = await app.getUrl();
  const sessions: Record<string, Record<string, string>> = {};
  const sql = (q: string, ...args: unknown[]) => db.tx((s) => s(q, args));
  async function call(
    role: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    status = 200,
    query = "",
  ) {
    const spec = operations[op];
    const result = await fetch(origin + spec.path.replace("{id}", id) + query, {
      method: spec.method,
      headers: { "content-type": "application/json", ...sessions[role] },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await result.json();
    assert.equal(result.status, status, op + " " + JSON.stringify(value));
    if (op === "staffLogin")
      sessions[role] = {
        cookie: result.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": value.csrf,
      };
    else if (spec.path.startsWith("/admin/"))
      assert.match(result.headers.get("cache-control") ?? "", /no-store/);
    return value;
  }
  for (const role of roles)
    await call(role, "staffLogin", "", { role, password: env.staffKeys[role] });
  const desk = (role: string, mode = "simulation") =>
    call(role, "farmingDesk", "", undefined, 200, "?mode=" + mode);
  const source = "seed source • private";
  const batchForm = {
    name: "Razorback test lot",
    species: "剃刀龟",
    mode: "simulation",
    source,
    started_ms: started,
    request_id: uuid(),
  };
  const batch = (await call("admin", "createFarmBatch", "", batchForm)).id;
  const report = () => call("finance", "farmingReport", batch);
  const real = (
    await call("admin", "createFarmBatch", "", {
      ...batchForm,
      request_id: uuid(),
      mode: "real",
      source: "isolated fixture",
    })
  ).id;
  const individual = (tag: string, pet?: string) => ({
    request_id: uuid(),
    tag,
    source,
    started_ms: started,
    pet,
  });
  const add = async (tag: string, pet?: string) =>
    (await call("admin", "createFarmAnimal", batch, individual(tag, pet)))
      .id as string;
  const a = await add("A", "moss"),
    b = await add("B"),
    c = await add("C"),
    d = await add("D");
  const ids = [a, b, c, d];
  const event = (kind: string, at_ms = now - DAY) => ({
    kind,
    request_id: uuid(),
    at_ms,
    source: "field chart",
    note: "measured in fixture",
  });
  const grade = (grade: string) => ({
    ...event("grade", now - 3 * DAY),
    grade,
  });
  const sale = {
    ...event("sale"),
    amount_minor: 35000,
    buyer: "private buyer fixture",
    source: "sale-voucher-private",
    note: "private invoice notes",
  };
  const expense = (
    category: string,
    amount_minor: number,
    animal_ids = ids,
  ) => ({
    category,
    basis: "actual",
    amount_minor,
    source: "cost-voucher-private",
    at_ms: now - 10 * DAY,
    request_id: uuid(),
    animal_ids,
    rule: animal_ids.length === 1 ? "direct" : "equal",
  });
  const submit = (form: object, status = 200) =>
    call("admin", "recordFarmCost", batch, form, status);
  await t.test(
    "the ledger is private and simulated stock cannot be linked to real records",
    async () => {
      await call("anonymous", "farmingReport", batch, undefined, 401);
      await call("admin", "farmingDesk", "", undefined, 422);
      for (const role of ["keeper", "vet", "support", "operations"])
        await call(role, "farmingReport", batch, undefined, 403);
      for (const role of ["support", "operations"])
        await call(role, "farmingDesk", "", undefined, 403, "?mode=simulation");
      for (const role of ["finance", "keeper", "vet"]) {
        await call(role, "createFarmBatch", "", batchForm, 403);
        await call(role, "recordFarmCost", batch, expense("stock", 5), 403);
        await call(role, "recordFarmExit", a, sale, 403);
      }
      await call("finance", "recordFarmGrowth", a, event("adult"), 403);
      await call(
        "admin",
        "createFarmAnimal",
        real,
        individual("Y", "pip"),
        409,
      );
      await call("admin", "createFarmAnimal", batch, individual("B"), 409);
      await call(
        "admin",
        "createFarmAnimal",
        batch,
        individual("Y", "moss"),
        409,
      );
      await call(
        "admin",
        "createFarmAnimal",
        batch,
        { ...individual("F"), source: " " },
        422,
      );
      assert.equal((await desk("admin", "real")).pets.length, 0);
      assert.deepEqual(
        (await desk("admin", "real")).batches.map((r: Row) => r.id),
        [real],
      );
      assert.equal((await desk("finance")).animals.length, 4);
      assert.ok(!JSON.stringify(await desk("keeper")).includes(source));
      assert.deepEqual(await call("admin", "createFarmBatch", "", batchForm), {
        id: batch,
      });
      await call(
        "admin",
        "createFarmBatch",
        "",
        { ...batchForm, name: "changed" },
        409,
      );
      const initial = await report();
      assert.equal(initial.summary.missing.length, 8);
      assert.equal(initial.summary.revenue_minor, 0);
      assert.equal(initial.summary.realized_profit_minor, null);
      assert.equal(initial.summary.unit_cost_minor, null);
      assert.equal(initial.summary.unsettled_minor, null);
      assert.equal(initial.summary.labor_minutes, null);
    },
  );
  await t.test(
    "gateway evidence is frozen and an early grade cannot bypass sale policy or approval",
    async () => {
      await call("keeper", "recordFarmGrowth", a, {
        ...grade("standard"),
        at_ms: now - 12 * DAY,
      });
      assert.equal(
        (await call("admin", "recordFarmExit", a, sale, 409)).error.code,
        "FARM_SALE_STAGE",
      );
      await call("vet", "recordFarmGrowth", a, event("growth", now + 1), 422);
      const reading = { temperature_c: 24.5, humidity_percent: 57 };
      await sql(
        "update devices set last_seen_ms=$1,readings=$2 where type='sensor'",
        now - 8 * DAY,
        JSON.stringify(reading),
      );
      const observation = {
        ...event("observation", now - 7 * DAY),
        device_id: "pond-sensor",
      };
      await call(
        "keeper",
        "recordFarmGrowth",
        a,
        { ...observation, device_id: "orchard-sensor" },
        409,
      );
      await call("keeper", "recordFarmGrowth", b, observation, 409);
      await call(
        "keeper",
        "recordFarmGrowth",
        a,
        { ...observation, readings: { temperature_c: 1 } },
        422,
      );
      await call("keeper", "recordFarmGrowth", a, observation);
      const old = (await desk("keeper")).pets
        .find((p: Row) => p.id === "moss")
        .devices.find((d: Row) => d.id === "pond-sensor");
      assert.ok(old.observation_token);
      assert.equal(
        (await desk("finance")).pets
          .find((p: Row) => p.id === "moss")
          .devices.find((d: Row) => d.id === "pond-sensor").observation_token,
        null,
      );
      const selection = {
        ...observation,
        request_id: uuid(),
        observation_token: old.observation_token,
      };
      // A fresh telemetry packet arrives while the form is open. It is later
      // than the observation, and must not be substituted for the selected one.
      await sql(
        "update devices set last_seen_ms=$1,readings=$2 where id='pond-sensor'",
        now - DAY,
        JSON.stringify({ temperature_c: 19, humidity_percent: 64 }),
      );
      await call(
        "keeper",
        "recordFarmGrowth",
        a,
        { ...selection, observation_token: old.observation_token + "1" },
        409,
      );
      await call("vet", "recordFarmGrowth", a, selection, 409);
      await call(
        "keeper",
        "recordFarmGrowth",
        a,
        { ...selection, device_id: "pond-camera" },
        409,
      );
      await call(
        "keeper",
        "recordFarmGrowth",
        a,
        { ...selection, device_id: undefined },
        409,
      );
      await call(
        "keeper",
        "recordFarmGrowth",
        a,
        { ...selection, at_ms: now - 9 * DAY },
        409,
      );
      env.now = () => now + 30 * 60_000;
      try {
        await call("keeper", "recordFarmGrowth", a, selection, 409);
      } finally {
        env.now = () => now;
      }
      const frozen = await call("keeper", "recordFarmGrowth", a, selection);
      assert.deepEqual(
        await call("keeper", "recordFarmGrowth", a, selection),
        frozen,
      );
      const [saved] = await sql(
        "select observed_ms::float8,readings from farm_events where id=$1",
        frozen.id,
      );
      assert.deepEqual(saved, {
        observed_ms: now - 8 * DAY,
        readings: reading,
      });
      await sql("update devices set readings='{}' where id='pond-sensor'");
      await call(
        "keeper",
        "recordFarmGrowth",
        b,
        event("observation", now - 7 * DAY),
      );
      await call("keeper", "recordFarmGrowth", a, {
        ...event("growth", now - 6 * DAY),
        weight_g: 125,
      });
      for (const id of [a, b]) {
        await call(
          "vet",
          "recordFarmGrowth",
          id,
          event("adult", now - 4 * DAY),
        );
        await call(
          "keeper",
          "recordFarmGrowth",
          id,
          grade(id === a ? "premium" : "standard"),
        );
      }
      const animals = (await desk("keeper")).animals;
      const history = animals.find((x: Row) => x.id === a).events;
      const measured = history.find((x: Row) => x.kind === "observation");
      assert.deepEqual(measured.readings, reading);
      assert.equal(measured.observed_ms, now - 8 * DAY);
      assert.equal(measured.habitat_id, "pond");
      assert.equal(measured.gateway_id, "gw-pond");
      assert.equal(measured.device_id, "pond-sensor");
      assert.equal(history.find((x: Row) => x.kind === "growth").weight_g, 125);
      assert.equal(history.find((x: Row) => x.kind === "adult").actor, "vet");
      assert.equal(animals.find((x: Row) => x.id === b).grade, "standard");
      assert.equal(
        (await call("admin", "recordFarmExit", a, sale, 409)).error.code,
        "FARM_NOT_FOR_SALE",
      );
      await call("admin", "recordFarmGrowth", a, {
        ...event("disposition", now - 2 * DAY),
        disposition: "for_sale",
      });
      assert.equal((await report()).summary.realized_profit_minor, null);
    },
  );
  await t.test(
    "variable seed prices, separate budgets, explicit zero, cent and minute conservation on retry",
    async () => {
      const budget = { ...expense("stock", 999999), basis: "budget" };
      await submit(budget);
      let snapshot = (await report()).summary;
      assert.equal(snapshot.budget_minor, 999999);
      assert.equal(
        snapshot.categories.find((v: Row) => v.category === "stock")
          .actual_minor,
        null,
      );
      assert.ok(snapshot.missing.includes("stock"));
      const prices = [20000, 19500, 21500, 18000]; // Inputs in CNY fen, never a system default.
      for (const [i, id] of ids.entries())
        await submit(expense("stock", prices[i], [id]));
      await submit(expense("feed", 10, [a, a]), 422);
      await submit({ ...expense("feed", 20), rule: "direct" }, 422);
      await submit(expense("medical", -1), 422);
      await submit(expense("labor", 0), 422);
      await submit(expense("loss", 20000, [a]), 422);
      await submit(
        { ...expense("loss", 5, [a]), loss_type: "incremental" },
        422,
      );
      const other = (
        await call("admin", "createFarmAnimal", real, individual("real"))
      ).id;
      await submit(expense("feed", 10, [a, other]), 422);
      const feed = expense("feed", 103);
      const [left, right] = await Promise.all([submit(feed), submit(feed)]);
      assert.equal(left.id, right.id);
      assert.equal(
        (await submit({ ...feed, amount_minor: 104 }, 409)).error.code,
        "IDEMPOTENCY_CONFLICT",
      );
      await submit({ ...expense("labor", 61), minutes: 13 });
      for (const k of ["utilities", "medical", "depreciation", "loss"])
        await submit(expense(k, 0));
      const before = await report();
      snapshot = before.summary;
      assert.deepEqual(snapshot.missing, ["operations"]);
      assert.equal(
        snapshot.categories.find((v: Row) => v.category === "medical")
          .actual_minor,
        0,
      );
      assert.equal(snapshot.actual_minor, 79164);
      assert.equal(snapshot.labor_minutes, 13);
      assert.equal(snapshot.unit_cost_minor, null);
      assert.equal(snapshot.break_even_minor, null);
      assert.equal(snapshot.realized_profit_minor, null);
      assert.equal(
        before.costs.filter((x: Row) => x.category === "feed").length,
        1,
      );
      for (const line of before.costs) {
        assert.equal(
          line.allocations.reduce((s: number, x: Row) => s + x.amount_minor, 0),
          line.amount_minor,
        );
        if (line.category === "labor")
          assert.equal(
            line.allocations.reduce((s: number, x: Row) => s + x.minutes, 0),
            13,
          );
      }
      const split = before.costs.find((r: Row) => r.id === left.id).allocations;
      assert.deepEqual(
        split.map((p: Row) => p.amount_minor),
        [26, 26, 26, 25],
      );
      assert.equal(
        before.animals.find((r: Row) => r.id === a).summary.categories[0]
          .actual_minor,
        20000,
      );
    },
  );
  await t.test(
    "sale and mortality are single terminal events. Unverified costs suppress margin",
    async () => {
      await call(
        "admin",
        "recordFarmExit",
        a,
        { ...sale, at_ms: now - 5 * DAY },
        422,
      );
      const bypass = await call(
        "admin",
        "departResident",
        "moss",
        {
          reason: "retired",
          confirm_name: "Moss",
          tribute: "Thank you.",
        },
        409,
      );
      assert.equal(bypass.error.code, "FARM_EXIT_REQUIRED");
      await sql(
        "insert into users(id,nickname,created_ms) values('holder','holder',$1)",
        started,
      );
      await sql(
        "insert into applications(id,owner_id,pet,kind,state,ts) values('legacy-away','holder','moss','stay','away',$1)",
        now,
      );
      const blocked = await call("admin", "recordFarmExit", a, sale, 409);
      assert.equal(blocked.error.code, "STAY_IN_PROGRESS");
      assert.equal(
        (await sql("select state from farm_animals where id=$1", a))[0].state,
        "active",
      );
      assert.equal(
        (
          await sql(
            "select 1 from farm_requests where request_id=$1",
            sale.request_id,
          )
        ).length,
        0,
      );
      await sql(
        "update applications set state='completed' where id='legacy-away'",
      );
      const results = await Promise.all([
        call("admin", "recordFarmExit", a, sale),
        call("admin", "recordFarmExit", a, sale),
      ]);
      assert.deepEqual(results[0], results[1]);
      await call(
        "admin",
        "recordFarmExit",
        a,
        { ...sale, request_id: uuid() },
        409,
      );
      await call("keeper", "recordFarmGrowth", a, event("growth"), 409);
      await call("admin", "recordFarmExit", c, event("loss", now - 2 * DAY));
      await call("admin", "recordFarmExit", c, sale, 409);
      const partial = await report();
      assert.equal(partial.summary.realized_profit_minor, null);
      assert.equal(partial.summary.revenue_minor, 35000);
      assert.equal(partial.summary.actual_minor, 79164);
      assert.equal(
        partial.animals.find((r: Row) => r.id === a).sale.buyer,
        sale.buyer,
      );
      assert.equal(partial.animals.find((r: Row) => r.id === c).sale, null);
      assert.equal(
        (await sql("select count(*)::int as n from farm_sales"))[0].n,
        1,
      );
      await submit(expense("operations", 0));
      await submit({
        ...expense("loss", 90, [c]),
        at_ms: now,
        loss_type: "incremental",
      });
      await submit({ ...expense("medical", 10, [c]), at_ms: now }, 422);
      const { summary: s, animals } = await report();
      assert.equal(s.survived, 3);
      assert.equal(s.count, 4);
      assert.equal(s.premium, 1);
      assert.equal(s.graded, 2);
      assert.equal(s.active, 2);
      assert.equal(s.lost, 1);
      assert.equal(s.sold, 1);
      assert.equal(s.cycle_days, 40);
      assert.equal(s.actual_minor, 79254);
      assert.deepEqual(s.missing, []);
      assert.equal(s.unit_cost_minor, 26418);
      assert.equal(s.break_even_minor, 22127);
      const record = (id: string) => animals.find((v: Row) => v.id === id);
      const animal = (id: string) => record(id).summary;
      assert.equal(animal(a).cycle_days, 39);
      assert.equal(record(a).departed_ms, now);
      assert.equal(record(a).ended_ms, now - DAY);
      assert.equal(animal(c).cycle_days, 38);
      assert.equal(
        animal(a).realized_profit_minor,
        35000 - animal(a).actual_minor,
      );
      assert.equal(animal(b).realized_profit_minor, null);
      assert.equal(animal(c).realized_profit_minor, null);
      assert.equal(
        s.unsettled_minor,
        animal(b).actual_minor + animal(d).actual_minor,
      );
      assert.equal(
        s.realized_profit_minor,
        35000 - animal(a).actual_minor - animal(c).actual_minor,
      );
      assert.ok(s.realized_profit_minor < 0);
      assert.equal(
        s.realized_profit_minor,
        s.revenue_minor - s.actual_minor + s.unsettled_minor,
      );
      const [departed] = await sql(
        "select p.health,d.reason,d.tribute from pets p join resident_departures d on d.pet=p.id where p.id='moss'",
      );
      assert.equal(departed.health, "departed");
      assert.equal(departed.reason, "sold");
      const memorial = await call("anonymous", "memorial", "moss");
      const audit = await sql(
        "select * from audit where action like '%Farm%' or action like 'farming%'",
      );
      assert.ok(audit.some((r) => r.action === "farmingReport"));
      const visible = JSON.stringify([
        departed,
        memorial,
        audit,
        await desk("keeper"),
        await desk("vet"),
      ]);
      for (const token of [
        sale.buyer,
        sale.note,
        sale.source,
        source,
        "cost-voucher-private",
      ])
        assert.ok(!visible.includes(token), token);
      assert.equal((await sql("select count(*)::int n from orders"))[0].n, 0);
    },
  );

  await t.test(
    "a bound mortality records a separate departure without inferring a sale or a new expense",
    async () => {
      const extra = (
        await call("admin", "createFarmBatch", "", {
          ...batchForm,
          name: "Other test lot",
          species: "rabbit",
          request_id: uuid(),
        })
      ).id;
      const animal = (
        await call(
          "admin",
          "createFarmAnimal",
          extra,
          individual("E", "clover"),
        )
      ).id;
      const lost = event("loss");
      await call("admin", "recordFarmExit", animal, lost);
      await call("admin", "recordFarmExit", animal, lost);
      assert.equal(
        (await call("anonymous", "memorial", "clover")).reason,
        "died",
      );
      const ledger = await call("admin", "farmingReport", extra);
      assert.equal(ledger.summary.lost, 1);
      assert.equal(ledger.summary.survived, 0);
      assert.equal(ledger.summary.unit_cost_minor, null);
      assert.equal(ledger.summary.break_even_minor, null);
      assert.equal(ledger.summary.realized_profit_minor, null);
      assert.equal(ledger.costs.length, 0);
      assert.equal(ledger.animals[0].sale, null);
    },
  );
  await t.test(
    "switching a reused database to field mode never promotes seeded or unverified residents",
    async () => {
      await sql(
        "insert into habitats(id,zone_id,name,kind) values('field-room','wetland','Field fixture','turtle')",
      );
      await sql(
        "insert into pets(id,habitat,name,species,zone,policy) values('field-animal','field-room','Field fixture','turtle','wetland','{}')",
      );
      env.local = false;
      try {
        assert.deepEqual((await desk("admin", "real")).pets, []);
        for (const pet of ["pip", "field-animal"])
          await call(
            "admin",
            "createFarmAnimal",
            real,
            individual("unverified", pet),
            409,
          );
        await assert.rejects(
          sql(
            "insert into farm_verified_residents values('pip','orchard',$1,'staff','not a field record')",
            now,
          ),
        );
        await sql(
          "insert into farm_verified_residents values('field-animal','field-room',$1,'field-checker','private provenance')",
          now,
        );
        const view = await desk("admin", "real");
        assert.deepEqual(
          view.pets.map((p: Row) => p.id),
          ["field-animal"],
        );
        assert.ok(!JSON.stringify(view).includes("private provenance"));
        const verified = await call(
          "admin",
          "createFarmAnimal",
          real,
          individual("field", "field-animal"),
        );
        await call(
          "keeper",
          "recordFarmGrowth",
          verified.id,
          { ...event("observation"), device_id: "pond-sensor" },
          409,
        );
        await call(
          "keeper",
          "recordFarmGrowth",
          verified.id,
          event("observation"),
        );
        const realReport = await call("finance", "farmingReport", real);
        assert.equal(realReport.batch.mode, "real");
        assert.equal(realReport.summary.revenue_minor, 0);
        assert.deepEqual(realReport.costs, []);
        env.local = true;
        assert.ok(
          !(await desk("admin")).pets.some((p: Row) => p.id === "field-animal"),
        );
        await call("admin", "recordFarmExit", verified.id, event("loss"), 409);
        assert.equal(
          (await sql("select health from pets where id='field-animal'"))[0]
            .health,
          "active",
        );
      } finally {
        env.local = true;
      }
    },
  );
});
