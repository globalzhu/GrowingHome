import test from "node:test";
import assert from "node:assert/strict";
import { garden } from "./companion-fixture";
import { day } from "../services/api/base";
import { recordGrowth } from "../services/api/growth";
import { recordCelebration } from "../services/api/celebrations";
import { openChest } from "../services/api/rewards";
import { Worker } from "../services/worker/worker";

test("one shared execution gives each free witness one award, regardless of historical orders or clip availability", async (t) => {
  const g = await garden(t);
  const { db, env, api, rows } = g,
    slot = "pip-" + day(g.now) + "-meal";
  for (const member of ["a", "b"]) await api(member, "joinMeal", slot);
  for (const [id, user] of [
    ["old-a", "a"],
    ["old-a2", "a"],
    ["old-c", "c"],
  ]) {
    await rows(
      "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values($1,$2,$3,$1,'paid',150,$4,$4)",
      [id, user, slot, g.now],
    );
  }
  let video = false;
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async (id) => {
      if (!video) throw Error("encoder not ready");
      return { kind: "video", media: { landscape: id + ".mp4" } };
    },
  );
  g.advance(180000);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(
    await rows("select id,state from orders order by id"),
    ["old-a", "old-a2", "old-c"].map((id) => ({ id, state: "served" })),
  );
  assert.equal(
    (await rows("select 1 from job_orders where job=$1", [slot])).length,
    3,
  );
  assert.deepEqual(
    await rows("select units from ledger where job=$1 and kind='served'", [
      slot,
    ]),
    [{ units: 1 }],
  );
  assert.equal((await api("a", "celebrations")).items[0].receipt_id, null);
  assert.equal((await api("c", "celebrations")).items.length, 0);
  await rows(
    "insert into meal_witnesses(slot,user_id,joined_ms) values($1,'visitor',$2)",
    [slot, g.now + 1],
  );
  g.advance(2);
  await db.tx(async (sql) => {
    for (const [user, source] of [
      ["a", "old-a"],
      ["a", "old-a2"],
      ["a", slot],
      ["c", "old-c"],
      ["visitor", slot],
    ]) {
      await recordGrowth(sql, user, "pip", "treat", g.now, source);
      await recordCelebration(
        sql,
        user,
        "pip",
        "treat",
        source,
        g.now,
        10,
        1,
        2,
        false,
      );
    }
  });
  video = true;
  await worker.tick();
  assert.deepEqual(
    await rows(
      "select user_id,ref,points from bond_events where kind='treat' order by user_id",
    ),
    ["a", "b"].map((user_id) => ({ user_id, ref: slot, points: 10 })),
  );
  assert.deepEqual(
    await rows(
      "select user_id,witness_job,order_id from celebrations where treat order by user_id",
    ),
    ["a", "b"].map((user_id) => ({
      user_id,
      witness_job: slot,
      order_id: null,
    })),
  );
  const receipt = (await api("b", "celebrations")).items[0].receipt_id;
  assert.ok(receipt);
  await rows(
    "delete from meal_witnesses where slot=$1 and user_id in ('a','b')",
    [slot],
  );
  assert.equal((await api("b", "celebrations")).items[0].receipt_id, null);
  assert.equal((await api("a", "celebrations")).items[0].receipt_id, receipt);
  await rows("update ledger set units=2 where job=$1 and kind='served'", [
    slot,
  ]);
  assert.equal((await api("a", "celebrations")).items[0].receipt_id, null);
  await rows("update ledger set units=1 where job=$1 and kind='served'", [
    slot,
  ]);
  // A previously earned order celebration remains explicitly available to
  // its owner. Backfilling witness attendance must not credit that job again.
  await rows(
    "insert into celebrations(id,user_id,pet,day,ts,order_id,treat,quests,level,points,days,hearts,compact) values('old-event','c','pip',$1,$2,'old-c',true,false,null,10,1,0,false)",
    [day(g.now), g.now - 2],
  );
  await rows(
    "insert into bond_events(user_id,pet,kind,ref,points,day,ts,was_family) values('c','pip','treat','old-c',10,$1,$2,false)",
    [day(g.now), g.now - 2],
  );
  await rows(
    "insert into meal_witnesses(slot,user_id,joined_ms) values($1,'c',$2)",
    [slot, g.now - 10],
  );
  await worker.tick();
  assert.deepEqual(
    await rows("select ref from bond_events where user_id='c'"),
    [{ ref: "old-c" }],
  );
  assert.equal((await api("c", "celebrations")).items.length, 0);
  const history = (await api("c", "achievements")).items;
  for (const id of ["first_treat", "care_days"])
    assert.equal(
      history.find((badge: { id: string }) => badge.id === id).count,
      0,
    );
  assert.equal(
    (await api("c", "progress")).bonds.find(
      (b: { pet: string }) => b.pet === "pip",
    ).points,
    10,
  );
  const archive = (who: string) =>
    api(who, "celebrations", "", {}, 200, "?order_id=old-c");
  assert.equal((await archive("c")).items[0].receipt_id, receipt);
  assert.equal((await archive("a")).items.length, 0);
});

test("an archived voucher and wish badge cannot be displayed, rerolled or redeemed", async (t) => {
  const g = await garden(t),
    { db, env, rows, api } = g;
  await rows(
    "insert into chest_rewards(id,owner_id,day,source,kind,value,hearts) values('archived','c',$1,'chest','snack','sponsored_snack',0)",
    [day(g.now)],
  );
  await rows(
    "insert into growth_badges(user_id,kind,ts) values('c','wish_fulfilled',$1)",
    [g.now],
  );
  for (const key of ["progress", "growthShop", "achievements"] as const) {
    assert.doesNotMatch(
      JSON.stringify(await api("c", key)),
      /sponsored_snack|wish_fulfilled|archived/,
    );
  }
  await assert.rejects(
    db.tx((sql) => openChest(sql, "c", g.now, env.secret)),
    { status: 410, code: "COMPANION_COMMERCE_RETIRED" },
  );
  assert.deepEqual(
    await rows("select id from chest_rewards where owner_id='c'"),
    [{ id: "archived" }],
  );
  assert.deepEqual(
    await rows("select kind from growth_badges where user_id='c'"),
    [{ kind: "wish_fulfilled" }],
  );
});
