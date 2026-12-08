import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DAY, day, one } from "../services/api/base";
import { database, type SQL } from "../services/api/db";
import { seed, seedSlots, decision } from "../services/api/welfare";
import { slotAllowed } from "../services/api/feeding-plans";
import { fleetSnapshot, seedFleet } from "../services/api/fleet-data";
import { garden } from "./companion-fixture";
import { createJob } from "../services/api/orders";
import { rememberOfflinePlan } from "../services/api/offline-meal";

const now = Date.parse("2027-04-08T10:00:00Z");
const due = now + 3600000;
async function permits(
  sql: SQL,
  id: string,
  dispatch: boolean,
  reserve = dispatch,
) {
  assert.deepEqual(
    [
      await slotAllowed(sql, { id }, "dispatch"),
      await slotAllowed(sql, { id }, "reserve"),
    ],
    [dispatch, reserve],
    id,
  );
}
async function resident(sql: SQL, pet: string, species: string) {
  await sql(
    "insert into pets(id,habitat,name,species,zone,policy) values($1,$2,$1,$3,'garden','{}')",
    [pet, pet + "-home", species],
  );
  await seedFleet(sql);
}
async function insertMeal(
  sql: SQL,
  id: string,
  pet: string,
  grams: number | null,
  at = due,
) {
  await sql(
    "insert into slots(id,pet,kind,due_ms,day,capacity,grams) values($1,$2,'meal',$3,$4,1,$5)",
    [id, pet, at, day(at), grams],
  );
}
test("only unverified demonstration species receive built-in portions, including on restart and rolling refresh", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-species-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "data");
  const db = await database(path);
  try {
    await db.tx(async (sql) => {
      await seed(sql, now);
      await resident(sql, "other", "not-configured");
      // Legacy explicit-gram provenance belongs to a non-aquatic resident.
      await resident(sql, "field", "rabbit");
      await seedSlots(sql, now);
      assert.deepEqual(
        await sql(
          "select pet,count(*)::int n from slots group by pet order by pet",
        ),
        ["clover", "field", "moss", "pip"].map((pet) => ({ pet, n: 16 })),
      );
      const fieldId = "field-" + day(now) + "-meal";
      await permits(sql, fieldId, true);
      await sql(
        "insert into farm_verified_residents values('field','field-home',$1,'tester','isolated fixture')",
        [now - 1000],
      );
      await permits(sql, fieldId, false);
      await permits(sql, "field-" + day(now) + "-snack", false);
      await insertMeal(sql, "stale", "other", null);
      await permits(sql, "stale", false);
      const p = await one(sql, "select * from pets where id='other'");
      const slot = await one(sql, "select * from slots where id='stale'");
      const otherMeal = await one(
        sql,
        "select * from slots where pet='moss' and day=$1 and kind='meal'",
        [day(now)],
      );
      await permits(sql, otherMeal.id, true);
      assert.equal(
        await decision(sql, p, otherMeal, now, "test", "dispatch"),
        "PRODUCT_RESTRICTED",
      );
      for (const phase of ["reserve", "dispatch"] as const)
        assert.equal(
          await decision(sql, p, slot, now, "test", phase),
          "PRODUCT_RESTRICTED",
        );
      for (const id of ["field", "other"]) {
        const snapshot = await fleetSnapshot(sql, "gw-" + id + "-home", now);
        assert.deepEqual(snapshot.plan.meals, []);
        await seedSlots(sql, now + DAY, id);
      }
      // A previously generated unsigned calendar cannot be installed after verification.
      const field = await fleetSnapshot(sql, "gw-field-home", now);
      const raw = await one(
        sql,
        "select due_ms::float8,day,id,pet from slots where id=$1",
        [fieldId],
      );
      await rememberOfflinePlan(sql, {
        ...field.plan,
        meals: [
          { ...raw, device_id: "field-home-feeder", preparation: "automatic" },
        ],
      });
      assert.deepEqual(await sql("select slot from offline_meal_plans"), []);
      await insertMeal(sql, "measured", "field", 24);
      await permits(sql, "measured", true);
      await seedSlots(sql, now + DAY);
    });
  } finally {
    await db.close();
  }
  // database() runs every SQL file again in number order, including the old
  // definition in 053 and the safety gate in 081.
  const reopened = await database(path);
  try {
    await reopened.tx(async (sql) => {
      await seed(sql, now + DAY);
      await permits(sql, "stale", false);
      await permits(sql, "field-" + day(now) + "-meal", false);
      await permits(sql, "measured", true);
      assert.deepEqual(
        await sql(
          "select pet,count(*)::int n from slots where pet in ('field','other') group by pet order by pet",
        ),
        [
          { pet: "field", n: 17 },
          { pet: "other", n: 1 },
        ],
      );
      const snap = await fleetSnapshot(sql, "gw-field-home", now);
      assert.deepEqual(
        snap.plan.meals.map((m) => [m.id, m.grams]),
        [["measured", 24]],
      );
      await rememberOfflinePlan(sql, snap.plan);
      assert.deepEqual(await sql("select slot,grams from offline_meal_plans"), [
        { slot: "measured", grams: 24 },
      ]);
      await sql("update farm_verified_residents set verified_ms=$1", [due + 1]);
      await permits(sql, "measured", false);
    });
  } finally {
    await reopened.close();
  }
});
test("an unclassified species must not use raw gram portions; a terrestrial fixture needs its own matching recipe", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await seed(sql, now);
    await resident(sql, "other", "new-species");
    await insertMeal(sql, "measured", "other", 24);
    await permits(sql, "measured", false);
    assert.deepEqual(
      (await fleetSnapshot(sql, "gw-other-home", now)).plan.meals,
      [],
    );
    await sql("update pets set species='dog' where id='other'");
    await sql(
      "insert into farm_verified_residents values('other','other-home',$1,'tester','fixture')",
      [now - 1000],
    );
    await permits(sql, "measured", true);
    for (const grams of [null, 0, -1, 201]) {
      await sql("update slots set grams=$1 where id='measured'", [grams]);
      await permits(sql, "measured", false);
    }
    await sql("update slots set grams=24,day=$1 where id='measured'", [
      day(now + DAY),
    ]);
    await permits(sql, "measured", false);
    await sql("update slots set day=$1 where id='measured'", [day(now)]);
    await sql(
      "insert into feed_products(id,name,species,kind,listed) values('diet','Measured','dog','meal',true),('other-diet','Other','rabbit','meal',true)",
    );
    await sql(
      "insert into feed_grants(pet,product_id,allowed) values('other','diet',true),('other','other-diet',true)",
    );
    await sql(
      "insert into meal_templates values('plan','Plan','dog',$1,'[]')",
      [
        JSON.stringify([
          {
            time: "12:00",
            product_id: "diet",
            grams: 13,
            capacity: 1,
            preparation: "automatic",
          },
        ]),
      ],
    );
    await sql("insert into meal_bindings values('binding','other','plan',$1)", [
      day(now),
    ]);
    await seedSlots(sql, now, "other");
    // Once bound, no legacy or otherwise unbound meal can be substituted.
    await permits(sql, "measured", false);
    const id = "other-" + day(now) + "-meal-1200";
    await permits(sql, id, true);
    const list = (await fleetSnapshot(sql, "gw-other-home", now)).plan.meals;
    assert.ok(list.length > 0 && list.every((m) => m.grams === 13));
    await sql("update feed_products set listed=false where id='diet'");
    await permits(sql, id, true, false);
    await sql("update feed_products set listed=true where id='diet'");
    for (const change of [
      "update feed_products set species='rabbit' where id='diet'",
      "update meal_templates set species='rabbit'",
      "update feed_grants set allowed=false",
      "update slots set product_id='other-diet' where plan_id='binding'",
      "update slots set product_id=null where plan_id='binding'",
      "update slots set grams=null where plan_id='binding'",
      "update slots set grams=14 where plan_id='binding'",
      "update slots set due_ms=due_ms+60000 where plan_id='binding'",
      "update pets set policy='{\"onboarding_hold\":true}' where id='other'",
    ]) {
      await sql("savepoint bad_plan");
      await sql(change);
      await permits(sql, id, false);
      assert.deepEqual(
        (await fleetSnapshot(sql, "gw-other-home", now)).plan.meals,
        [],
        change,
      );
      await sql("rollback to savepoint bad_plan");
      await sql("release savepoint bad_plan");
    }
  });
});

test("a stale manual task is hidden and cannot be completed by a keeper who retained its ID", async (t) => {
  const g = await garden(t);
  await g.staff("keeper");
  const attempts: string[] = [];
  g.env.evidence = async (id) => {
    attempts.push(id);
    return "fixture.mp4";
  };
  const proof = { verified: true, video_base64: "A".repeat(80) };
  await g.db.tx(async (sql) => {
    await resident(sql, "other", "not-configured");
    // Legacy explicit-gram provenance belongs to a non-aquatic resident.
    await resident(sql, "field", "rabbit");
    // These legacy rows predate the species gate and are already in the manual queue.
    for (const [id, pet, grams] of [
      ["unknown-old", "other", null],
      ["field-old", "field", null],
      ["explicit", "field", 24],
    ] as const) {
      const due = g.now + (id === "explicit" ? 60000 : 0);
      await insertMeal(sql, id, pet, grams, due);
      const slot = await one(sql, "select * from slots where id=$1", [id]);
      await createJob(sql, slot, due, g.now, []);
      await sql("update jobs set state='manual' where id=$1", [id]);
    }
    await sql(
      "insert into farm_verified_residents values('field','field-home',$1,'tester','fixture')",
      [g.now - 1],
    );
  });
  for (const route of ["jobs", "todayCare"] as const) {
    const list = (await g.api("keeper", route)).items as { id: string }[];
    assert.ok(
      list.some((r) => r.id === "explicit"),
      route,
    );
    assert.ok(
      !list.some((r) => r.id === "unknown-old" || r.id === "field-old"),
      route,
    );
  }
  for (const id of ["unknown-old", "field-old"]) {
    const r = await g.api("keeper", "manualFeed", id, proof, 404);
    assert.equal(r.error.code, "NOT_FOUND");
  }
  assert.deepEqual(attempts, []);
  assert.deepEqual(await g.rows("select job from manual_proofs"), []);
  assert.deepEqual(
    await g.rows("select job from ledger where kind='served'"),
    [],
  );
  await g.api("keeper", "manualFeed", "explicit", proof);
  assert.deepEqual(attempts, ["explicit"]);
  assert.deepEqual(await g.rows("select job from ledger where kind='served'"), [
    { job: "explicit" },
  ]);
});
