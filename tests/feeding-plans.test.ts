import { historicalMeal } from "./historical-meal";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { operations } from "../packages/contracts/operations";
import { DAY, day, sha, uuid, type Runtime } from "../services/api/base";
import { database } from "../services/api/db";
import {
  hasFeedingPlan,
  seedPlannedSlots,
  slotAllowed,
} from "../services/api/feeding-plans";
import { fleetSnapshot } from "../services/api/fleet-data";
import { seedSlots } from "../services/api/welfare";
import { server } from "../services/api/server";

test("feeding migration preserves legacy slot IDs and remains restartable", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const run = async (name: string) =>
    db.exec(
      await readFile(
        new URL("../services/api/migrations/" + name + ".sql", import.meta.url),
        "utf8",
      ),
    );
  await run("001_core");
  await db.exec(`insert into pets(id,name,habitat,species,zone,policy) values('legacy','Legacy','home','demo','garden','{}');
  insert into slots values('legacy-2027-01-01-meal','legacy','meal',1,'2027-01-01',3,155),
    ('legacy-early','legacy','snack',2,'2027-01-01',1,10),
    ('legacy-late','legacy','snack',3,'2027-01-01',1,10);`);
  await run("053_feeding_plans");
  await db.exec(
    "insert into feed_products(id,name,species,kind,price,listed) values('archived-meal','Legacy meal','demo','meal',155,true)",
  );
  await run("075_care_schedule");
  await run("053_feeding_plans");
  await run("075_care_schedule");
  await db.exec(
    "insert into feed_products(id,name,species,kind,listed) values('new-meal','Current meal','demo','meal',true)",
  );
  assert.deepEqual(
    (await db.query("select id,price from feed_products order by id")).rows,
    [
      { id: "archived-meal", price: 155 },
      { id: "new-meal", price: null },
    ],
  );
  await run("053_feeding_plans");
  assert.equal(
    (await db.query("select id from feeding_slot_access where can_reserve"))
      .rows.length,
    3,
  );
  assert.deepEqual(
    (
      await db.query(`select s.id,s.amount_minor,s.retired,s.product_id,s.grams,a.can_reserve,a.can_dispatch
 from slots s join feeding_slot_access a using(id) where s.kind='meal'`)
    ).rows,
    [
      {
        id: "legacy-2027-01-01-meal",
        amount_minor: 155,
        retired: false,
        product_id: null,
        grams: null,
        can_reserve: true,
        can_dispatch: true,
      },
    ],
  );
});

test("internal meal planning, per-resident vet review and historical obligations over HTTP", async (t) => {
  const now = Date.parse("2026-12-30T23:59:00Z");
  const date = (n: number) => day(now + n * DAY);
  const db = await database();
  const env: Runtime = {
    now: () => now,
    local: true,
    secret: "feeding-test",
    staffKeys: {
      operations: "ops",
      vet: "vet",
      keeper: "keeper",
      finance: "money",
      admin: "admin",
    },
    mail: async () => {},
    mediaBase: "",
  };
  const app = await server(db, env, ".");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const read = (q: string, ...args: unknown[]) => db.tx((sql) => sql(q, args));
  await read(
    "insert into users(id,nickname,adult,guest,created_ms) values('buyer','Demo',true,false,$1)",
    now,
  );
  await read(
    "insert into sessions values('buyer','buyer',$1,$2,$3,$3)",
    sha("buyer"),
    sha("refresh"),
    now + DAY,
  );
  type Session = { cookie: string; csrf: string };
  async function call(
    actor: Session | string,
    op: keyof typeof operations,
    id = "",
    body?: object,
  ) {
    const spec = operations[op];
    const r = await fetch(
      host + spec.path.replace("{id}", encodeURIComponent(id)),
      {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          "idempotency-key": uuid(),
          ...(typeof actor === "string"
            ? { authorization: "Bearer " + actor }
            : { cookie: actor.cookie, "x-csrf-token": actor.csrf }),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    return {
      status: r.status,
      body: await r.json(),
      cookie: r.headers.get("set-cookie")?.split(";")[0],
    };
  }
  async function yes(...args: Parameters<typeof call>) {
    const r = await call(...args);
    assert.equal(r.status, 200, args[1] + " " + JSON.stringify(r.body));
    return r.body;
  }
  async function no(
    status: number,
    code: string,
    ...args: Parameters<typeof call>
  ) {
    const r = await call(...args);
    assert.equal(r.status, status, args[1] + " " + JSON.stringify(r.body));
    assert.equal(r.body.error.code, code);
  }
  async function login(role: string): Promise<Session> {
    const r = await call("", "staffLogin", "", {
      role,
      password: env.staffKeys[role],
    });
    assert.equal(r.status, 200);
    return { csrf: r.body.csrf, cookie: r.cookie! };
  }
  const [ops, vet, admin, keeper, finance] = await Promise.all(
    ["operations", "vet", "admin", "keeper", "finance"].map(login),
  );
  const food = (name: string, kind = "meal", species = "turtle") => ({
    request_id: uuid(),
    version: 0,
    name,
    kind,
    species,
    listed: true,
  });
  const daily = food("Pond daily");
  const grant = (product_id: string, allowed = true, version = 0) => ({
    request_id: uuid(),
    version,
    product_id,
    allowed,
  });
  const menu = {
    request_id: uuid(),
    name: "Three meals",
    species: "turtle",
    meals: [
      { product_id: "pond-meal", time: "18:00", grams: 16 },
      {
        product_id: "pond-meal",
        time: "08:00",
        grams: 20,
        preparation: "wet",
      },
      {
        product_id: "pond-other",
        time: "12:30",
        grams: 18,
        preparation: "fresh",
      },
    ],
    snacks: [],
  };
  const binding = (n: number, template_id = "daily-three") => ({
    request_id: uuid(),
    template_id,
    effective_day: date(n),
  });
  const desk = () => yes(vet, "feedingDesk");
  const access = async (id: string) =>
    db.tx(async (sql) => [
      await slotAllowed(sql, { id }, "reserve"),
      await slotAllowed(sql, { id }, "dispatch"),
    ]);
  const slots = (pet: string, n: number) =>
    read(
      "select s.* from slots s where pet=$1 and day=$2 and not retired order by id",
      pet,
      date(n),
    );
  const gw = async () =>
    (await read("select version from gateways where habitat_id='pond'"))[0]
      .version;
  const old = "moss-" + date(3) + "-meal",
    meal = old + "-1800";
  await t.test(
    "least privilege, unpriced meal recipes, duplicate requests and stale edits",
    async () => {
      await no(403, "FORBIDDEN", keeper, "feedingDesk");
      await no(403, "FORBIDDEN", finance, "feedingDesk");
      await no(403, "FORBIDDEN", vet, "saveFeedProduct", "pond-meal", daily);
      await no(403, "FORBIDDEN", ops, "saveMealTemplate", "daily-three", menu);
      await no(
        403,
        "FORBIDDEN",
        ops,
        "authorizeFeedProduct",
        "moss",
        grant("pond-meal"),
      );
      await no(403, "FORBIDDEN", ops, "bindMealTemplate", "moss", binding(3));
      await no(
        403,
        "CSRF_REQUIRED",
        { ...ops, csrf: "invalid" },
        "saveFeedProduct",
        "pond-meal",
        daily,
      );
      await no(
        422,
        "INVALID_FEED_ID",
        ops,
        "saveFeedProduct",
        "INVALID",
        daily,
      );
      await no(
        422,
        "INVALID_FEED_NAME",
        ops,
        "saveFeedProduct",
        "unsafe",
        food("hello@example.org"),
      );
      await no(422, "INVALID_INPUT", ops, "saveFeedProduct", "pond-meal", {
        ...daily,
        price: 160,
      });
      await no(
        422,
        "INVALID_INPUT",
        ops,
        "saveFeedProduct",
        "leaf",
        food("Leaf", "snack"),
      );
      for (const result of await Promise.all(
        [1, 2].map(() => yes(ops, "saveFeedProduct", "pond-meal", daily)),
      ))
        assert.deepEqual(result, { ok: true });
      await no(
        409,
        "IDEMPOTENCY_CONFLICT",
        ops,
        "saveFeedProduct",
        "pond-meal",
        { ...daily, name: "Conflicting revision" },
      );
      await no(
        409,
        "IDEMPOTENCY_CONFLICT",
        admin,
        "saveFeedProduct",
        "pond-meal",
        daily,
      );
      await no(
        409,
        "FEED_VERSION_CONFLICT",
        ops,
        "saveFeedProduct",
        "pond-meal",
        food("Duplicate"),
      );
      await no(
        409,
        "FEED_IDENTITY_IMMUTABLE",
        ops,
        "saveFeedProduct",
        "pond-meal",
        { ...food("Changed", "meal", "rabbit"), version: 1 },
      );
      await yes(admin, "saveFeedProduct", "pond-other", food("Pond alternate"));
      assert.deepEqual(
        await read("select id,price from feed_products order by id"),
        [
          { id: "pond-meal", price: null },
          { id: "pond-other", price: null },
        ],
      );
      const d = await desk();
      assert.equal(d.today, date(0));
      assert.equal(d.earliest_day, date(3));
      assert.equal(d.products.length, 2);
      assert.ok(
        d.products.every((p: any) => p.kind === "meal" && !("price" in p)),
      );
      assert.deepEqual(d.grants, []);
      assert.equal(
        d.products.find((r: any) => r.id === "pond-meal").version,
        1,
      );
    },
  );
  await t.test(
    "legacy snacks may be withdrawn, never newly approved or scheduled",
    async () => {
      await read(`insert into feed_products(id,name,species,kind,price,listed)
      values('leaf','Leaf','turtle','snack',105,true),('fruit','Fruit','turtle','snack',125,true)`);
      await read(
        "insert into feed_grants(pet,product_id,allowed) values('moss','fruit',true)",
      );
      await read(
        `insert into meal_templates(id,name,species,meals,snacks)
      values('legacy-snacks','Archived menu','turtle',$1,$2)`,
        JSON.stringify([
          { ...menu.meals[0], capacity: 3, preparation: "automatic" },
        ]),
        JSON.stringify([{ product_id: "fruit", grams: 6 }]),
      );
      const before = await gw();
      await no(
        409,
        "FEED_RETIRED",
        vet,
        "authorizeFeedProduct",
        "moss",
        grant("leaf"),
      );
      await no(
        409,
        "FEED_RETIRED",
        vet,
        "bindMealTemplate",
        "moss",
        binding(3, "legacy-snacks"),
      );
      assert.equal(await gw(), before);
      const withdraw = grant("fruit", false, 1);
      await yes(vet, "authorizeFeedProduct", "moss", withdraw);
      await yes(vet, "authorizeFeedProduct", "moss", withdraw);
      await no(
        409,
        "FEED_RETIRED",
        vet,
        "authorizeFeedProduct",
        "moss",
        grant("fruit", true, 2),
      );
      assert.equal(await gw(), before + 1);
      assert.deepEqual(
        await read(
          "select product_id,allowed,version from feed_grants where pet='moss'",
        ),
        [{ product_id: "fruit", allowed: false, version: 2 }],
      );
      assert.deepEqual(
        await read("select price from feed_products where id='fruit'"),
        [{ price: 125 }],
      );
      const legacy = (await desk()).products;
      assert.ok(legacy.every((p: any) => !("price" in p)));
      assert.deepEqual(
        legacy.filter((p: any) => p.kind === "snack").map((p: any) => p.id),
        ["fruit", "leaf"],
      );
    },
  );
  await t.test(
    "template boundaries, veterinary gate and species checks",
    async () => {
      for (const update of [
        { capacity: 0 },
        { capacity: 1 },
        { capacity: 3 },
        { capacity: 21 },
        { grams: 201 },
        { time: "24:00" },
        { preparation: "invalid" },
      ])
        await no(422, "INVALID_INPUT", vet, "saveMealTemplate", "bad-menu", {
          ...menu,
          meals: [{ ...menu.meals[0], ...update }],
        });
      for (const meals of [[], new Array(7).fill(menu.meals[0])])
        await no(422, "INVALID_INPUT", vet, "saveMealTemplate", "bad-menu", {
          ...menu,
          meals,
        });
      for (const grams of [4, 51])
        await no(422, "INVALID_INPUT", vet, "saveMealTemplate", "bad-menu", {
          ...menu,
          snacks: [{ product_id: "leaf", grams }],
        });
      for (const changes of [
        { meals: [menu.meals[0], menu.meals[0]] },
        { meals: [{ ...menu.meals[0], product_id: "leaf" }] },
        { meals: [{ ...menu.meals[0], product_id: "missing" }] },
      ])
        await no(422, "INVALID_TEMPLATE", vet, "saveMealTemplate", "bad-menu", {
          ...menu,
          ...changes,
        });
      await no(
        409,
        "FEED_SPECIES_MISMATCH",
        vet,
        "saveMealTemplate",
        "bad-menu",
        { ...menu, species: "rabbit" },
      );
      await yes(vet, "saveMealTemplate", "daily-three", menu);
      await yes(vet, "saveMealTemplate", "daily-three", menu);
      await no(409, "TEMPLATE_EXISTS", vet, "saveMealTemplate", "daily-three", {
        ...menu,
        request_id: uuid(),
      });
      await no(
        409,
        "FEED_SPECIES_MISMATCH",
        vet,
        "authorizeFeedProduct",
        "clover",
        grant("pond-meal"),
      );
      await no(
        409,
        "FEED_SPECIES_MISMATCH",
        vet,
        "bindMealTemplate",
        "clover",
        binding(3),
      );
      for (const n of [0, 1, 2, 91])
        await no(
          422,
          "INVALID_EFFECTIVE_DAY",
          vet,
          "bindMealTemplate",
          "moss",
          binding(n),
        );
      await no(
        409,
        "FEED_NOT_AUTHORIZED",
        vet,
        "bindMealTemplate",
        "moss",
        binding(3),
      );
      const before = await gw(),
        approval = grant("pond-meal");
      await yes(vet, "authorizeFeedProduct", "moss", approval);
      await yes(vet, "authorizeFeedProduct", "moss", approval);
      assert.equal(await gw(), before + 1);
      await no(
        409,
        "FEED_VERSION_CONFLICT",
        vet,
        "authorizeFeedProduct",
        "moss",
        grant("pond-meal"),
      );
      await no(
        409,
        "FEED_NOT_AUTHORIZED",
        vet,
        "bindMealTemplate",
        "moss",
        binding(3),
      );
      await yes(vet, "authorizeFeedProduct", "moss", grant("pond-other"));
      await yes(ops, "saveFeedProduct", "pond-other", {
        ...food("Pond alternate"),
        listed: false,
        version: 1,
      });
      await no(
        409,
        "FEED_NOT_LISTED",
        vet,
        "bindMealTemplate",
        "moss",
        binding(3),
      );
      await yes(ops, "saveFeedProduct", "pond-other", {
        ...food("Pond alternate"),
        version: 2,
      });
    },
  );
  await t.test(
    "a binding protects manual, offline, challenge and historical order references",
    async () => {
      const confirm = () =>
        no(
          409,
          "FEED_SLOT_COMMITTED",
          vet,
          "bindMealTemplate",
          "moss",
          binding(3),
        );
      const before = await gw();
      await read(
        "insert into offline_meal_plans(slot,device_id,gateway_id,version,issued_ms,expires_ms) values($1,'feeder','gw-pond',1,$2,$3)",
        old,
        now,
        now + 1000,
      );
      await confirm();
      await read("delete from offline_meal_plans");
      await read(
        "insert into meal_preparations values($1,'fresh',$2,'vet')",
        old,
        now,
      );
      await confirm();
      await read("delete from meal_preparations");
      await read("insert into welcome_devices values('test',$1)", now);
      await read(
        "insert into welcome_challenges(id,user_id,device_hash,slot,expires_ms) values('test','buyer','test',$1,$2)",
        "moss-" + date(3) + "-snack",
        now + 1000,
      );
      await confirm();
      await read("delete from welcome_challenges");
      await read(
        "insert into jobs(id,pet,slot,state,due_ms,created_ms) values('test','moss',$1,'manual',$2,$2)",
        old,
        now,
      );
      await confirm();
      await read("delete from jobs where id='test'");
      const donor = "clover-" + date(3) + "-meal";
      await read(
        `insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until,requested_slot)
      values('history','buyer',$1,'late','cancelled',150,$2,$2,$3)`,
        donor,
        now,
        old,
      );
      await confirm();
      await read("update orders set requested_slot=slot where id='history'");
      await read(
        "insert into meal_gift_choices(order_id,from_slot,target_slot,chosen_ms) values('history',$1,$2,$3)",
        donor,
        old,
        now,
      );
      await confirm();
      await read("delete from meal_gift_choices");
      assert.equal(await gw(), before);
      assert.equal((await desk()).bindings.length, 0);
      assert.deepEqual(await access(old), [true, true]);
    },
  );
  await t.test(
    "UTC replacement, worker reseeding, locked preparations and single daily menu",
    async () => {
      const before = await gw(),
        b = binding(3);
      await Promise.all(
        [1, 2].map(() => yes(vet, "bindMealTemplate", "moss", b)),
      );
      assert.equal(await gw(), before + 1);
      assert.deepEqual(await access(old), [false, false]);
      assert.deepEqual(await access(meal), [true, true]);
      assert.deepEqual(await access("missing"), [false, false]);
      await no(410, "COMPANION_COMMERCE_RETIRED", "buyer", "createOrder", "", {
        slot_id: old,
      });
      const d = await desk(),
        plan = d.bindings[0];
      assert.equal(d.bindings.length, 1);
      assert.equal(plan.effective_day, date(3));
      const saved = d.templates.find((t: any) => t.id === "daily-three");
      assert.equal(saved.meals[2].preparation, "automatic");
      assert.deepEqual(saved.snacks, []);
      assert.deepEqual(
        saved.meals.map((r: any) => r.capacity),
        [1, 1, 1],
      );
      assert.deepEqual(
        (
          await read(
            "select meals,snacks from meal_templates where id='daily-three'",
          )
        )[0],
        { meals: saved.meals, snacks: [] },
      );
      assert.equal(
        await db.tx((sql) => hasFeedingPlan(sql, "moss", date(2))),
        false,
      );
      assert.equal(
        await db.tx((sql) => hasFeedingPlan(sql, "moss", date(3))),
        true,
      );
      for (let i = 0; i <= 7; i++) {
        const r = await slots("moss", i);
        assert.equal(r.length, i < 3 ? 2 : 3);
        assert.ok(r.every((s) => s.amount_minor === null));
        assert.ok(
          r.every((s) => (i < 3 ? s.plan_id === null : s.plan_id === plan.id)),
        );
        assert.equal((await slots("clover", i)).length, 2);
      }
      const active = await slots("moss", 3);
      assert.deepEqual(
        active.map((s) => [s.id, s.grams, s.capacity]),
        [
          [old + "-0800", 20, 1],
          [old + "-1230", 18, 1],
          [meal, 16, 1],
        ],
      );
      assert.equal(
        Number(active[0].due_ms),
        Date.parse(date(3) + "T08:00:00Z"),
      );
      assert.deepEqual(
        (
          await read(
            "select preparation from meal_preparations where slot like $1 order by slot",
            old + "-%",
          )
        ).map((r) => r.preparation),
        ["wet", "fresh"],
      );
      await no(
        409,
        "FEED_PLAN_CONFLICT",
        vet,
        "bindMealTemplate",
        "moss",
        binding(3),
      );
      await no(
        409,
        "FEED_SLOT_COMMITTED",
        vet,
        "bindMealTemplate",
        "moss",
        binding(4),
      );
      await no(409, "PREPARATION_LOCKED", vet, "planMeal", old + "-0800", {
        preparation: "automatic",
      });
      await no(409, "PREPARATION_LOCKED", vet, "planMeal", meal, {
        preparation: "wet",
      });
      const prior = "moss-" + date(2) + "-meal";
      await yes(vet, "planMeal", prior, { preparation: "fresh" });
      const schedule = (await yes(vet, "mealPreparation")).items.find(
        (p: any) => p.id === "moss",
      ).meals;
      assert.equal(schedule.find((s: any) => s.id === prior).editable, true);
      assert.ok(
        schedule
          .filter((s: any) => s.day === date(3))
          .every((s: any) => !s.editable),
      );
      assert.equal(
        schedule.find((s: any) => s.id === old + "-0800").preparation,
        "wet",
      );
      await db.tx(async (sql) => {
        await seedSlots(sql, now);
        await seedPlannedSlots(sql, now, "moss");
      });
      assert.deepEqual(
        await read(
          "select slot,preparation from meal_preparations where slot like $1 or slot=$2 order by slot",
          old + "-%",
          prior,
        ),
        [
          { slot: prior, preparation: "fresh" },
          { slot: old + "-0800", preparation: "wet" },
          { slot: old + "-1230", preparation: "fresh" },
        ],
      );
      assert.deepEqual(await slots("moss", 3), active);
      assert.equal((await slots("moss", 8)).length, 0);
    },
  );
  await t.test(
    "historical quotes survive renaming and delisting, vet revocation refunds once, and checkout stays closed",
    async () => {
      // A pre-retirement payment and hold are independent historical facts.
      // No current meal form accepts a price, and neither injection uses checkout.
      const held = old + "-0800";
      await read(
        "update slots set amount_minor=case when id=$1 then 160 else 215 end where id in ($1,$2)",
        meal,
        held,
      );
      const history = await historicalMeal(db, "buyer", meal, now);
      const pending = await historicalMeal(db, "buyer", held, now, false);
      const paid = await yes("buyer", "order", history.id);
      const revision = (version: number, listed = true) => ({
        ...food("Revised daily"),
        version,
        listed,
      });
      await no(422, "INVALID_INPUT", ops, "saveFeedProduct", "pond-meal", {
        ...revision(1),
        price: 215,
      });
      const edits = await Promise.all(
        [ops, admin].map((user) =>
          call(user, "saveFeedProduct", "pond-meal", revision(1)),
        ),
      );
      assert.deepEqual(edits.map((r) => r.status).sort(), [200, 409]);
      assert.equal(
        edits.find((r) => r.status === 409)?.body.error.code,
        "FEED_VERSION_CONFLICT",
      );
      const unchanged = await yes("buyer", "order", paid.id);
      assert.equal(unchanged.state, "paid");
      assert.equal(unchanged.product_name, daily.name);
      assert.equal(unchanged.amount_minor, 160);
      for (const expected_price of [160, 215])
        await no(
          410,
          "COMPANION_COMMERCE_RETIRED",
          "buyer",
          "createOrder",
          "",
          { slot_id: meal, expected_price },
        );
      const newer = await yes("buyer", "order", pending.id);
      assert.equal(newer.product_name, daily.name);
      assert.equal(newer.amount_minor, 215);
      assert.deepEqual(
        await read("select name,price from feed_products where id='pond-meal'"),
        [{ name: "Revised daily", price: null }],
      );
      assert.deepEqual(
        await read(
          "select amount_minor from slots where id in ($1,$2) order by id",
          meal,
          held,
        ),
        [{ amount_minor: 215 }, { amount_minor: 160 }],
      );
      assert.deepEqual(
        await read(
          "select amount_minor,product_name from slots where id=$1",
          "moss-" + date(4) + "-meal-1800",
        ),
        [{ amount_minor: null, product_name: "Revised daily" }],
      );
      await yes(ops, "saveFeedProduct", "pond-meal", revision(2, false));
      assert.deepEqual(await access(meal), [false, true]);
      await no(410, "COMPANION_COMMERCE_RETIRED", "buyer", "createOrder", "", {
        slot_id: meal,
      });
      assert.equal((await yes("buyer", "order", paid.id)).state, "paid");
      const revoke = grant("pond-meal", false, 1),
        before = await gw();
      await Promise.all(
        [1, 2].map(() => yes(vet, "authorizeFeedProduct", "moss", revoke)),
      );
      assert.equal(await gw(), before + 1);
      assert.deepEqual(await access(meal), [false, false]);
      assert.deepEqual(await access(held), [false, false]);
      assert.deepEqual(await access(old + "-1230"), [true, true]);
      const refunded = await yes("buyer", "order", paid.id);
      assert.equal(refunded.state, "refunded");
      assert.equal(refunded.refunded_minor, 160);
      assert.equal((await yes("buyer", "order", newer.id)).state, "cancelled");
      assert.equal(
        (
          await read(
            "select 1 from finance_entries where order_id=$1 and kind='refund'",
            paid.id,
          )
        ).length,
        1,
      );
      await yes(ops, "saveFeedProduct", "pond-meal", revision(3));
      assert.deepEqual(await access(meal), [false, false]);
      await yes(
        vet,
        "authorizeFeedProduct",
        "moss",
        grant("pond-meal", true, 2),
      );
      assert.deepEqual(await access(meal), [true, true]);
      assert.equal((await yes("buyer", "order", paid.id)).state, "refunded");
      await no(410, "COMPANION_COMMERCE_RETIRED", "buyer", "pay", newer.id, {});
      assert.equal((await yes("buyer", "order", newer.id)).state, "cancelled");
    },
  );
  await t.test(
    "reusable menus, immutable published IDs and rolling date boundaries",
    async () => {
      await read(
        `insert into pets(id,name,species,habitat,zone,policy) select 'test-pet','Test',species,'test-room',zone,policy from pets where id='moss'`,
      );
      await db.tx((sql) => seedSlots(sql, now, "test-pet"));
      await no(
        409,
        "FEED_NOT_AUTHORIZED",
        vet,
        "bindMealTemplate",
        "test-pet",
        binding(3),
      );
      for (const id of ["pond-meal", "pond-other"])
        await yes(vet, "authorizeFeedProduct", "test-pet", grant(id));
      const simple = (product_id: string, time = "18:00") => ({
        ...menu,
        request_id: uuid(),
        meals: [{ ...menu.meals[0], time, product_id }],
        snacks: [],
      });
      await yes(admin, "saveMealTemplate", "simple", simple("pond-meal"));
      await yes(vet, "saveMealTemplate", "alternate", simple("pond-other"));
      await yes(
        vet,
        "saveMealTemplate",
        "shifted",
        simple("pond-meal", "19:00"),
      );
      await yes(admin, "bindMealTemplate", "test-pet", binding(3, "simple"));
      await no(
        409,
        "FEED_PLAN_CONFLICT",
        vet,
        "bindMealTemplate",
        "test-pet",
        binding(4, "alternate"),
      );
      await yes(vet, "bindMealTemplate", "test-pet", binding(4, "shifted"));
      await no(
        409,
        "FEED_PLAN_CONFLICT",
        vet,
        "bindMealTemplate",
        "test-pet",
        binding(5, "alternate"),
      );
      await yes(vet, "bindMealTemplate", "test-pet", binding(5, "simple"));
      await yes(vet, "bindMealTemplate", "test-pet", binding(8, "alternate"));
      await db.tx((sql) => seedSlots(sql, now + DAY));
      for (const n of [3, 4, 5, 6, 7, 8]) {
        const r = await slots("test-pet", n);
        assert.equal(r.length, 1);
        assert.equal(r[0].amount_minor, null);
        assert.equal(r[0].capacity, 1);
        assert.equal(r[0].product_id, n === 8 ? "pond-other" : "pond-meal");
        assert.equal(
          r[0].id,
          "test-pet-" + date(n) + "-meal-" + (n === 4 ? "1900" : "1800"),
        );
        // The calendar and veterinary recipe still match, but an unbound
        // turtle cannot inherit the historical tank's device authorization.
        assert.deepEqual(
          await read(
            "select can_dispatch,can_reserve from species_slot_access where id=$1",
            r[0].id,
          ),
          [{ can_dispatch: true, can_reserve: true }],
        );
        assert.deepEqual(await access(r[0].id), [false, false]);
      }
      await yes(vet, "bindMealTemplate", "test-pet", binding(9));
      await db.tx((sql) => seedSlots(sql, now + 2 * DAY));
      assert.equal((await slots("test-pet", 9)).length, 3);
      await read("update pets set health='departed' where id='test-pet'");
      await no(
        409,
        "RESIDENT_DEPARTED",
        vet,
        "bindMealTemplate",
        "test-pet",
        binding(10),
      );
      await no(
        409,
        "RESIDENT_DEPARTED",
        vet,
        "authorizeFeedProduct",
        "test-pet",
        grant("pond-other", false, 1),
      );
      await db.tx((sql) => seedSlots(sql, now + 3 * DAY));
      assert.equal((await slots("test-pet", 10)).length, 0);
      for (const action of [
        "saveFeedProduct",
        "saveMealTemplate",
        "authorizeFeedProduct",
        "bindMealTemplate",
      ])
        assert.ok(
          (await read("select 1 from audit where action=$1 limit 1", action))
            .length,
        );
    },
  );
  await t.test(
    "an already installed legacy menu generates only meals and its old snack obligations may be reversed once",
    async () => {
      const pet = "archived-pet",
        historic = pet + "-" + date(0) + "-snack-fruit";
      await read(
        `insert into pets(id,name,species,habitat,zone,policy)
        select $1,'Archive',species,'archived-room',zone,policy from pets where id='moss'`,
        pet,
      );
      await read(
        "insert into meal_bindings values('old-installation',$1,'legacy-snacks',$2)",
        pet,
        date(0),
      );
      await read(
        "insert into feed_grants(pet,product_id,allowed) values($1,'pond-meal',true),($1,'fruit',true)",
        pet,
      );
      await read(
        `insert into slots(id,pet,kind,due_ms,day,capacity,amount_minor,product_id,grams,plan_id,product_name)
        values($1,$2,'snack',$3,$4,5,125,'fruit',6,'old-installation','Fruit')`,
        historic,
        pet,
        Date.parse(date(0) + "T00:00:00Z"),
        date(0),
      );
      const paid = await historicalMeal(db, "buyer", historic, now);
      const pending = await historicalMeal(db, "buyer", historic, now, false);
      await db.tx((sql) => seedSlots(sql, now, pet));
      assert.deepEqual(
        await read(
          "select id,amount_minor from slots where pet=$1 and kind='snack'",
          pet,
        ),
        [{ id: historic, amount_minor: 125 }],
      );
      for (let n = 1; n <= 7; n++) {
        const entries = await slots(pet, n);
        assert.equal(entries.length, 1);
        assert.equal(entries[0].kind, "meal");
        assert.equal(entries[0].amount_minor, null);
        // The calendar and veterinary recipe still match, but an unbound
        // turtle cannot inherit the historical tank's device authorization.
        assert.deepEqual(
          await read(
            "select can_dispatch,can_reserve from species_slot_access where id=$1",
            entries[0].id,
          ),
          [{ can_dispatch: true, can_reserve: true }],
        );
        assert.deepEqual(await access(entries[0].id), [false, false]);
      }
      const withdraw = grant("fruit", false, 1);
      await Promise.all(
        [1, 2].map(() => yes(vet, "authorizeFeedProduct", pet, withdraw)),
      );
      assert.equal((await yes("buyer", "order", paid.id)).refunded_minor, 125);
      assert.equal(
        (await yes("buyer", "order", pending.id)).state,
        "cancelled",
      );
      assert.deepEqual(
        await read(
          "select amount_minor from finance_entries where order_id=$1 and kind='refund'",
          paid.id,
        ),
        [{ amount_minor: 125 }],
      );
      assert.deepEqual(
        await read("select state from jobs where slot=$1", historic),
        [{ state: "refunded" }],
      );
      assert.deepEqual(await access(historic), [false, false]);
      await no(
        409,
        "FEED_RETIRED",
        vet,
        "authorizeFeedProduct",
        pet,
        grant("fruit", true, 2),
      );
      await no(
        409,
        "FEED_RETIRED",
        vet,
        "bindMealTemplate",
        pet,
        binding(3, "legacy-snacks"),
      );
    },
  );
  await t.test(
    "an onboarding hold outlives pre-approved products and scheduled menus, locking species and room",
    async () => {
      for (const [id, kind] of [
        ["old-room", "turtle"],
        ["new-room", "turtle"],
        ["other-room", "rabbit"],
      ]) {
        await yes(admin, "saveFleet", "", {
          id,
          name: "Test pond",
          entity: "habitat",
          zone_id: "garden",
          kind,
          revision: 0,
        });
      }
      const resident = {
        name: "Fennel",
        species: "turtle",
        habitat: "old-room",
        sex: "unknown",
        breed: "",
        origin: "",
        tags: [],
        intro: "",
        birthday_est: null,
        arrival: null,
        revision: 0,
      };
      const id = "fennel";
      await yes(ops, "saveResident", id, resident);
      const entry = async () =>
        (await yes(ops, "residentDesk")).items.find((p: any) => p.id === id);
      assert.equal((await entry()).can_relocate, true);
      await yes(vet, "authorizeFeedProduct", id, grant("pond-meal"));
      assert.equal((await entry()).can_relocate, false);
      const move = async () => {
        const edit = { ...resident, revision: 1 };
        for (const changes of [
          { habitat: "new-room" },
          { species: "rabbit", habitat: "other-room" },
          { species: "rabbit" },
        ])
          await no(409, "RESIDENT_HABITAT_LOCKED", ops, "saveResident", id, {
            ...edit,
            ...changes,
          });
      };
      await move();
      await yes(vet, "authorizeFeedProduct", id, grant("pond-meal", false, 1));
      assert.equal((await entry()).can_relocate, true);
      await yes(vet, "authorizeFeedProduct", id, grant("pond-meal", true, 2));
      await yes(vet, "bindMealTemplate", id, binding(3, "simple"));
      await yes(vet, "authorizeFeedProduct", id, grant("pond-meal", false, 3));
      assert.equal((await entry()).can_relocate, false);
      await move();
      await yes(vet, "authorizeFeedProduct", id, grant("pond-meal", true, 4));
      await no(409, "WELFARE_REVIEW_REQUIRED", vet, "health", id, {
        health: "active",
      });
      await db.tx((sql) => seedSlots(sql, now + 3 * DAY, id));
      assert.deepEqual(await read("select id from slots where pet=$1", id), []);
      await yes(admin, "saveFleet", "", {
        entity: "gateway",
        id: "gw-fennel",
        name: "Test",
        revision: 0,
        habitat_id: "old-room",
      });
      await read(
        `insert into devices(id,name,habitat_id,gateway_id,type,capabilities) values('feeder-test','Test','old-room','gw-fennel','feeder','["feed.dispense"]')`,
      );
      const snapshot = () =>
        db.tx((sql) => fleetSnapshot(sql, "gw-fennel", now + 3 * DAY));
      assert.deepEqual((await snapshot()).plan.meals, []);
      // Model stale pre-upgrade rows and inconsistent status: the hold alone
      // must deny a signed plan even if active and otherwise fully configured.
      const slot = id + "-" + date(4) + "-meal-1800";
      await read(
        `insert into slots(id,pet,kind,due_ms,day,capacity,amount_minor,product_id,grams,plan_id,product_name)
     select $1,pet,'meal',$2,$3,3,215,'pond-meal',16,id,'Test' from meal_bindings where pet=$4`,
        slot,
        Date.parse(date(4) + "T18:00:00Z"),
        date(4),
        id,
      );
      await read(
        "update pets set health='active',stream_paused=false where id=$1",
        id,
      );
      assert.deepEqual(await access(slot), [false, false]);
      assert.deepEqual((await snapshot()).plan.meals, []);
      assert.deepEqual(
        await read("select slot from offline_meal_plans where slot=$1", slot),
        [],
      );
      const review = (await yes(vet, "welfareDesk")).items.find(
        (p: any) => p.id === id,
      );
      await yes(vet, "saveWelfare", id, {
        version: review.version,
        policy: { ...review.policy, allow_meal: true },
      });
      // The welfare review alone cannot authorize an aquatic device.
      assert.deepEqual(await access(slot), [false, false]);
      assert.deepEqual((await snapshot()).plan.meals, []);
      const tank = uuid();
      await read(
        "insert into aquatic_tanks values($1,'simulation','Fennel tank','turtle','old-room','fixture','juvenile',1,1)",
        tank,
      );
      await yes(admin, "setFleetDependencies", "gw-fennel", {
        revision: 0,
        power: "ac-one",
        water: "water-one",
        air: "pump-one",
        network: "lan-one",
        controller: "ctl-one",
        equipment: "eq-one",
      });
      await yes(keeper, "recordAquaticObservation", tank, {
        request_id: uuid(),
        revision: 1,
        kind: "turtle",
        observed_ms: now,
        source: "field fixture",
        water_a_c: 24,
        water_b_c: 24,
        water_level: "ok",
        leak: "clear",
        sensor_fault: false,
      });
      const a = (await yes(vet, "aquaticCareDesk")).items.find(
        (item: any) => item.id === tank,
      );
      await yes(vet, "approveAquaticCare", tank, {
        request_id: uuid(),
        revision: 1,
        kind: "turtle",
        quantity: 1,
        stage: "juvenile",
        species: "fixture",
        device_id: a.device_id,
        device_revision: a.device_revision,
        gateway_version: a.gateway_version,
        binding_id: a.bindings[0].id,
        calibration: "fixture only",
        calibrated: true,
      });
      assert.deepEqual(await access(slot), [true, true]);
      assert.ok((await snapshot()).plan.meals.some((r) => r.id === slot));
    },
  );
});
