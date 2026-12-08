import { aquaticFixture } from "./aquatic-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { database, type SQL, type Row } from "../services/api/db";
import { type Context, uuid, one } from "../services/api/base";
import { seed } from "../services/api/welfare";
import { routes, type Op } from "../packages/contracts/registry";
import {
  aquaticCompanion,
  syncAquaticFollows,
} from "../services/api/aquatic-companion";
import { companion } from "../services/api/companion";
import { companionReport } from "../services/api/companion-report";
import { product } from "../services/api/product";
import { dispatchNotifications } from "../services/api/notifications";

const now = Date.parse("2027-02-01T15:59:00Z"),
  due = now + 60000;
async function fixture(sql: SQL) {
  await seed(sql, now);
  await sql(
    "insert into users(id,nickname,guest,created_ms) select x,x,false,$1 from unnest(array['alpha','beta','delta']) x",
    [now],
  );
  await aquaticFixture(sql, now);
  const run = async (
    op: Op,
    id = "moss",
    body: Row = {},
    at = now,
    user = "alpha",
    actor = "keeper",
  ) => {
    const c = {
      sql,
      now: at,
      body: routes[op].body.parse(body),
      env: { local: true },
      staff: { actor },
      params: { id, token: id },
      user: { id: user },
    } as unknown as Context;
    const r =
      (await aquaticCompanion(op, c)) ??
      (await companion(op, c)) ??
      (await companionReport(op, c)) ??
      (await product(op, c));
    return routes[op].response.parse(r) as Row;
  };
  return run;
}
test("personal observation consent follows identities, partial sale stays open and lineage changes require opt-in", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const run = await fixture(sql);
    const original = (await run("aquaticSubjects")).items;
    assert.equal(original.length, 2);
    assert.doesNotMatch(
      JSON.stringify(original),
      /private|original|quantity|buyer|tank_id|habitat/,
    );
    const group = original.find((x: Row) => x.kind === "fish_group");
    const tagged = original.find((x: Row) => x.kind === "fish");
    await run("setAquaticFollow", group.id, { pet: "moss", following: true });
    await run("setAquaticFollow", tagged.id, { pet: "moss", following: true });
    await sql("update aquatic_groups set quantity=7 where id='original'");
    await syncAquaticFollows(sql, now + 1);
    assert.deepEqual(
      await sql("select * from notices where kind like 'aquatic.%'"),
      [],
    );
    await sql("update aquatic_groups set quantity=6 where id='original'");
    await sql(
      "update aquatic_tanks set quantity=1,revision=2 where id='second'",
    );
    await sql(
      "insert into aquatic_groups values('child','second',1,null,'original','active')",
    );
    await sql("insert into aquatic_group_links values('original','child')");
    await syncAquaticFollows(sql, now + 2);
    await syncAquaticFollows(sql, now + 3);
    const split = (await run("aquaticFollows")).items.find(
      (r: Row) => r.id === group.id,
    );
    assert.equal(split.active, true);
    assert.equal(split.change, "split");
    assert.equal(split.choices.length, 1);
    assert.equal(split.choices[0].following, false);
    assert.equal(
      (await sql("select from notices where kind='aquatic.changed'")).length,
      1,
    );
    assert.equal(
      (await sql("select from companionship_reminders where pet='clover'"))
        .length,
      0,
    );
    await run("setAquaticFollow", split.choices[0].id, {
      pet: "clover",
      following: true,
    });
    await sql("update aquatic_groups set tank_id='second' where id='one'");
    await syncAquaticFollows(sql, now + 4);
    const moved = (await run("aquaticFollows")).items.find(
      (r: Row) => r.id === tagged.id,
    );
    assert.equal(moved.change, "moved");
    assert.equal(moved.active, false);
    assert.equal(moved.choices[0].following, false);
    await assert.rejects(
      run("setAquaticFollow", tagged.id, { pet: "moss", following: true }),
      { code: "NOT_FOUND" },
    );
    await sql(
      "update aquatic_groups set state='sold',quantity=0 where id='one'",
    );
    await syncAquaticFollows(sql, now + 5);
    assert.equal(
      (await run("aquaticFollows")).items.find((r: Row) => r.id === tagged.id)
        .change,
      "ended",
    );
    assert.equal(
      (await run("aquaticFollows", "moss", {}, now, "beta")).items.length,
      0,
    );
  });
});
test("manual group plan cannot dispense or issue individual proof; evidence, links, notices and departure remain scoped", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    const run = await fixture(sql);
    const [fish] = (await run("aquaticSubjects")).items;
    await run("setAquaticFollow", fish.id, { following: true, pet: "moss" });
    const m = (await run("watchMeals")).items.find(
      (x: Row) => x.due_ms === due,
    );
    assert.ok(m?.group_observation);
    assert.equal(m.can_join, true);
    await dispatchNotifications(sql, now);
    assert.equal(
      (
        await sql(
          "select from notices where user_id='alpha' and kind='meal.soon'",
        )
      ).length,
      1,
    );
    await run("joinMeal", m.id);
    await run("joinMeal", m.id);
    assert.equal(
      (await run("joinMeal", m.id, {}, now, "beta")).participants,
      2,
    );
    assert.equal((await run("receipts")).items.length, 0);
    await assert.rejects(
      run("fishMealDesk", "private", {}, due, "alpha", "operations"),
      { code: "FORBIDDEN" },
    );
    assert.equal(
      (await run("watchMeals", "moss", {}, due)).items[0].state,
      "unknown",
    );
    await assert.rejects(run("joinMeal", m.id, {}, due, "delta"), {
      code: "MEAL_OBSERVE_ONLY",
    });
    const proof = {
      group_observed: true,
      reviewed: true,
      evidence_ref: "Private-Evidence",
      observed_ms: due,
      request_id: uuid(),
    };
    assert.equal(
      routes.reviewFishMeal.body.safeParse({
        ...proof,
        evidence_ref: "https://example.com/x",
      }).success,
      false,
    );
    await assert.rejects(
      run("reviewFishMeal", m.id, { ...proof, observed_ms: now }, due),
      { code: "FISH_REVIEW_TIME" },
    );
    await assert.rejects(
      run("reviewFishMeal", m.id, { ...proof, observed_ms: due + 1 }, due),
      { code: "FISH_REVIEW_TIME" },
    );
    assert.equal(
      (await run("fishMealDesk", "private", {}, due)).items[0].reviewed,
      false,
    );
    await run("reviewFishMeal", m.id, proof, due);
    await run("reviewFishMeal", m.id, proof, due);
    await assert.rejects(
      run("reviewFishMeal", m.id, { ...proof, request_id: uuid() }, due),
      { code: "FISH_REVIEW_CONFLICT" },
    );
    assert.equal((await sql("select * from jobs")).length, 0);
    assert.equal((await sql("select * from ledger")).length, 0);
    assert.equal((await sql("select * from meal_witnesses")).length, 0);
    const receipt = (await run("receipts", "", {}, due)).items[0];
    assert.equal(receipt.kind, "group_observation");
    assert.equal(receipt.participants, 2);
    assert.deepEqual(receipt.media, {});
    assert.doesNotMatch(
      JSON.stringify(receipt),
      /quantity|tag|buyer|Evidence|private|cost|tank_id|device|location|amount_mg/,
    );
    assert.equal((await run("receipts", "", {}, due, "delta")).items.length, 0);
    const week = await run("companionWeek", "moss", {}, due);
    assert.ok(
      week.items.some(
        (r: Row) => r.outcome === "group_observed" && r.kind === "receipt",
      ),
    );
    const { token } = await run("share", "", { receipt_id: m.id }, due);
    const other = await run("share", "", { receipt_id: m.id }, due, "beta");
    await sql(
      "update aquatic_tanks set revision=2,quantity=0 where id='private'",
    );
    await sql("update aquatic_groups set quantity=0,state='sold'");
    await syncAquaticFollows(sql, due + 1);
    assert.deepEqual((await run("aquaticSubjects")).items, []);
    assert.equal(
      (await sql("select from current_companion_inbox where kind='meal.soon'"))
        .length,
      0,
    );
    for (const op of [
      "pat",
      "capture",
      "visitStart",
      "visitFinish",
      "say",
    ] as const) {
      const context = {
        sql,
        now: due + 1,
        params: { id: op === "say" ? "pond" : "moss" },
      } as unknown as Context;
      await assert.rejects(aquaticCompanion(op, context), {
        code: "PET_UNAVAILABLE",
      });
    }
    assert.equal((await run("pet", "moss", {}, due + 1)).available, false);
    assert.equal(
      (await run("shared", token, {}, due + 1, "delta")).kind,
      "group_observation",
    );
    await run("revokeReceiptShare", m.id, {}, due + 1);
    await assert.rejects(run("shared", token, {}, due + 1, "delta"), {
      code: "NOT_FOUND",
    });
    assert.equal(
      (await run("shared", other.token, {}, due + 1, "delta")).id,
      m.id,
    );
    assert.equal((await run("receipts", "", {}, due + 1)).items.length, 1);
    assert.equal(
      (await one(sql, "select count(*)::int n from companionship_reminders")).n,
      0,
    );
  });
});

test("turtles keep their public identity on a move; old consent cannot follow a replacement, even after moving back", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await seed(sql, now);
    await sql(
      "insert into users(id,nickname,guest,created_ms) values('keeper-fan','fan',false,$1)",
      [now],
    );
    await sql(
      "insert into adoptions(user_id,pet,active,certificate,started) values('keeper-fan','moss',true,'history',$1)",
      [now - 5000],
    );
    await sql(
      "insert into farm_batches(id,mode,name,species,source,started_ms,recorded_ms) values('turtle-origin','simulation','turtle-origin','turtle','private-breeder',$1,$1)",
      [now],
    );
    await sql(
      "insert into farm_animals(id,batch_id,tag,source,started_ms,recorded_ms) select x,'turtle-origin',x,'private-breeder',$1,$1 from unnest(array['turtle-A','turtle-B']) x",
      [now],
    );
    await sql("update pets set species='turtle' where id='clover'");
    await sql(
      "insert into aquatic_tanks values('tankA','simulation','privateA','turtle','pond','turtle','juvenile',1,1),('tankB','simulation','privateB','turtle','meadow','turtle','juvenile',0,1)",
    );
    await sql("insert into aquatic_turtles values('turtle-A','tankA')");
    const call = async (op: Op, id = "moss", body: Row = {}) =>
      (await aquaticCompanion(op, {
        sql,
        now,
        body,
        params: { id },
        user: { id: "keeper-fan" },
      } as unknown as Context)) as Row;
    const [a] = (await call("aquaticSubjects")).items;
    assert.equal(a.kind, "turtle");
    assert.equal(a.following, false);
    assert.deepEqual(await sql("select * from companionship_reminders"), []);
    await call("setAquaticFollow", a.id, { pet: "moss", following: true });
    await sql(
      "update aquatic_tanks set quantity=1,revision=2 where id='tankB'",
    );
    await sql(
      "update aquatic_turtles set tank_id='tankB' where animal_id='turtle-A'",
    );
    await sql("insert into aquatic_turtles values('turtle-B','tankA')");
    await syncAquaticFollows(sql, now + 1);
    assert.equal((await call("aquaticSubjects")).items[0].following, false);
    const [moved] = (await call("aquaticFollows")).items;
    assert.equal(moved.active, false);
    assert.equal(moved.choices[0].id, a.id);
    assert.equal(moved.choices[0].pet, "clover");
    await sql("delete from aquatic_turtles where animal_id='turtle-B'");
    await sql("update aquatic_turtles set tank_id='tankA'");
    await syncAquaticFollows(sql, now + 2);
    assert.deepEqual(await sql("select * from companionship_reminders"), []);
    assert.equal((await call("aquaticSubjects")).items[0].following, false);
    await call("setAquaticFollow", a.id, { pet: "moss", following: true });
    assert.equal(
      (await sql("select * from companionship_reminders")).length,
      1,
    );
    assert.equal(
      (await sql("select * from adoptions where certificate='history'")).length,
      1,
    );
  });
});
