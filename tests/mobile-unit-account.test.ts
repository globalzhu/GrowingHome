import assert from "node:assert/strict";
import test from "node:test";
import { mergeUnitAccount } from "../infra/ecs/merge-unit-account";
import { uuid, type Context } from "../services/api/base";
import { trialCards } from "../services/api/mobile-trial";
import { searchTrialCatalogue } from "../services/api/trial-search";
import { garden } from "./companion-fixture";

test("unit migration checks the reviewed catalogue, preserves the channel and merges only real histories", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const kit = uuid(),
    channel = uuid(),
    reel = uuid();
  const members = ["小锦", "青团", "豆沙"],
    name = "小东东们";
  const ids = ["painted-1", "painted-2", "painted-3"];
  const unit = {
    unit: { count: 3, purpose: "occupied", species: "东部锦龟" },
    parts: [],
  };
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    kit,
    JSON.stringify(unit),
  ]);
  await f.rows("insert into equipment_assets values('camera','GH-005','{}')");
  await f.rows("insert into gh_unit_live values($1,'camera',$2,true,4)", [
    kit,
    channel,
  ]);
  await f.rows("insert into gh_app_accounts values('fixture','a')");
  await f.rows(
    "insert into gh_keeper_reels values($1,$2,'camera','day',42,$3,'{1,1}',true)",
    [reel, kit, ids],
  );
  for (const [i, pet] of ids.entries()) {
    await f.rows("insert into gh_unit_live_pages values($1,$2)", [pet, kit]);
    await f.rows("insert into gh_trial_marks values('a',$1,'follow')", [pet]);
    await f.rows("insert into gh_trial_adoptions values('a',$1,$2)", [
      pet,
      100 + i,
    ]);
    await f.rows(
      "insert into gh_keeper_memory values($1,$2,'telemetry','temperature','hour',$3,'{}')",
      [pet, kit, 20 + i],
    );
  }
  await f.rows(
    "insert into gh_keeper_memory values('painted-2','','individual','认养人记录','a',40,'{}')",
  );
  const plan = {
    name,
    pets: Object.fromEntries([...ids, "guppy", "razor"].map((id) => [id, 1])),
    videos: {},
    primary: {
      title: name,
      intro: "同缸日常",
      format: "live",
      clip: "",
      liveNote: "暂未开播",
      pages: [{ image: "dawn", text: name }],
    },
    works: [],
  };
  const run = (input: typeof plan) =>
    f.db.tx((sql) =>
      mergeUnitAccount(
        {
          sql,
          env: f.env,
          now: f.now,
          body: {},
          params: {},
          query: {},
          ip: "",
          headers: {},
          raw: "",
          staff: { actor: "admin" },
        } satisfies Context,
        "",
        input,
      ),
    );
  await assert.rejects(run({ ...plan, videos: { unexpected: 1 } }));
  await assert.rejects(
    run({ ...plan, primary: { ...plan.primary, title: "" } }),
  );
  assert.equal((await f.rows("select 1 from gh_unit_live_pages")).length, 3);
  assert.equal((await f.rows("select 1 from gh_trial_pets")).length, 5);
  const id = await run(plan);
  const [card] = await f.db.tx((sql) => trialCards(sql, "a"));
  assert.equal(card.id, id);
  assert.equal(card.following, true);
  assert.equal(card.adoptedAt, 100);
  assert.equal(card.count, 3);
  assert.equal(card.adoptable, true);
  assert.equal(card.capability, null);
  assert.deepEqual(card.members, members);
  assert.deepEqual(
    await f.rows(
      "select channel,revision,pet_id from gh_unit_live join gh_unit_live_pages using(kit_id)",
    ),
    [{ channel, revision: 4, pet_id: id }],
  );
  assert.deepEqual((await f.rows("select pets from gh_keeper_reels"))[0].pets, [
    id,
  ]);
  assert.deepEqual(
    await f.rows(
      "select observed_ms::int as stamp,detail from gh_keeper_memory order by stamp",
    ),
    [
      { stamp: 22, detail: {} },
      { stamp: 40, detail: { member: "青团" } },
    ],
  );
  for (const q of [...members, name]) {
    const found = await f.db.tx((sql) =>
      searchTrialCatalogue(sql, "a", "fixture", { q }),
    );
    assert.deepEqual(
      found.pets.map((p) => p.id),
      [id],
    );
  }
  const live = await f.api("admin", "unitLiveRead", kit);
  assert.deepEqual(live.choices, [{ name, id }]);
  assert.equal(live.memberCount, 3);
  await f.api("admin", "unitPetCreate", kit, { name, members }, 409);
  await f.api(
    "admin",
    "unitPetCreate",
    kit,
    { name, members: ["a", "a", "a"] },
    422,
  );
  const another = uuid();
  await f.rows("insert into gh_unit_kits values($1,1,$2)", [
    another,
    JSON.stringify(unit),
  ]);
  assert.deepEqual((await f.api("admin", "unitLiveRead", another)).choices, []);
  await f.api("admin", "unitPetCreate", another, { name: "另一缸", members });
  await f.api("admin", "unitPetCreate", another, { name, members }, 409);
  assert.equal(
    (await f.db.tx((sql) => trialCards(sql, ""))).length,
    1,
    "draft stays private",
  );
});
