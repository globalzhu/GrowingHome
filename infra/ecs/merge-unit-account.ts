import assert from "node:assert/strict";
import { log, uuid, type Context } from "../../services/api/base";
import { trialDesk } from "../../services/api/mobile-trial";
import { routes } from "../../packages/contracts/registry";

// Offline maintenance only. Run inside the exclusive writer transaction after a verified
// backup. Never mount this as a route or run it automatically at application startup.
export type Conversion = {
  pets: Record<string, number>;
  videos: Record<string, number>;
  name: string;
  primary: unknown;
  works: unknown[];
};

export async function mergeUnitAccount(
  c: Context,
  media: string,
  plan: Conversion,
) {
  assert.equal(c.staff?.actor, "admin");
  const { sql } = c;
  const residents = ["painted-1", "painted-2", "painted-3"];
  const old = [...residents, "razor", "guppy"];
  const pets = await sql(
    "select id,content->>'name' name,species,revision,adopter,kit_id from gh_trial_pets where id=any($1) order by sort_order for update",
    [old],
  );
  const revisions = (rows: { id: string; revision: number }[]) =>
    Object.fromEntries(rows.map((r) => [r.id, r.revision]));
  assert.deepEqual(
    revisions(pets as { id: string; revision: number }[]),
    plan.pets,
  );
  assert.equal(pets.length, old.length);
  assert(
    pets.every((p) => !p.adopter && !p.kit_id),
    "Existing account assignment requires separate review",
  );
  const members = residents.map((id) => pets.find((p) => p.id === id)!.name);
  assert.deepEqual(members, ["小锦", "青团", "豆沙"]);
  const links = await sql(
    "select pet_id,kit_id from gh_unit_live_pages where pet_id=any($1) order by pet_id",
    [old],
  );
  assert.deepEqual(
    links.map((r) => r.pet_id),
    residents,
  );
  const kit = links[0].kit_id;
  assert(links.every((r) => r.kit_id === kit));
  const [unit] = await sql(
    "select k.data from gh_unit_kits k join gh_unit_live l on k.id=l.kit_id where k.id=$1 and l.enabled and l.asset_id is not null",
    [kit],
  );
  assert.equal(unit.data.unit.species, "东部锦龟");
  assert.equal(unit.data.unit.count, members.length);
  const works = await sql<{ id: string; revision: number }>(
    "select id,revision from gh_trial_videos where pet_id=any($1) and not retired for update",
    [old],
  );
  assert.deepEqual(
    revisions(works),
    plan.videos,
    "Catalogue changed since review",
  );
  for (const table of [
    "gh_keeper_memory",
    "gh_keeper_dialogue",
    "gh_trial_adoptions",
  ]) {
    assert.equal(
      (
        await sql("select 1 from " + table + " where pet_id=any($1) limit 1", [
          ["guppy", "razor"],
        ])
      ).length,
      0,
    );
  }
  await sql("delete from gh_unit_live_pages where pet_id=any($1)", [residents]);
  const draft = await trialDesk(
    "unitPetCreate",
    {
      ...c,
      params: { id: kit },
      body: routes.unitPetCreate.body.parse({ name: plan.name, members }),
    },
    media,
  );
  const { id } = routes.unitPetCreate.response.parse(draft) as { id: string };
  await sql("insert into gh_unit_live_pages(pet_id,kit_id) values($1,$2)", [
    id,
    kit,
  ]);
  await sql(
    "update gh_keeper_reels set pets=array[$2::text] where kit_id=$1 and pets && $3::text[] and pets <@ $3::text[]",
    [kit, id, residents],
  );
  assert.equal(
    (
      await sql(
        "select 1 from gh_keeper_reels where pets && $1::text[] limit 1",
        [old],
      )
    ).length,
    0,
  );
  // One camera produces the same hourly observation for each old page. Keep the latest
  // observation in each slot and attach the original member name to individual records.
  await sql(
    `insert into gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
     select distinct on (m.kit_id,m.kind,m.source,m.slot) $1,m.kit_id,m.kind,m.source,m.slot,m.observed_ms,
       case when m.kind='individual' then m.detail || jsonb_build_object('member',p.content->>'name') else m.detail end
     from gh_keeper_memory m join gh_trial_pets p on p.id=m.pet_id where m.pet_id=any($2)
     order by m.kit_id,m.kind,m.source,m.slot,m.observed_ms desc,m.memory_id desc`,
    [id, residents],
  );
  await sql("update gh_keeper_dialogue set pet_id=$1 where pet_id=any($2)", [
    id,
    residents,
  ]);
  await sql(
    "insert into gh_trial_marks select distinct user_id,$1,'follow' from gh_trial_marks where pet_id=any($2) and kind='follow'",
    [id, residents],
  );
  await sql(
    "insert into gh_trial_adoptions select user_id,$1,min(adopted_ms) from gh_trial_adoptions where pet_id=any($2) group by user_id",
    [id, residents],
  );
  await sql(
    "update gh_trial_messages set pet_id=$1 where pet_id=any($2) and action is null",
    [id, residents],
  );
  // Likes, saves, and simulated device receipts referred to the retired works.
  await sql("delete from gh_trial_messages where pet_id=any($1)", [old]);
  await sql("delete from gh_trial_marks where pet_id=any($1)", [old]);
  await sql("delete from gh_trial_videos where pet_id=any($1)", [old]);
  await sql("delete from gh_trial_pets where id=any($1)", [old]);
  const content = routes.trialEdit.body.parse({
    revision: 1,
    published: true,
    adoptable: true,
    content: {
      ...(plan.primary as object),
      name: plan.name,
      members,
      binding: "none",
    },
  });
  await trialDesk("trialEdit", { ...c, params: { id }, body: content }, media);
  for (const [i, work] of plan.works.entries()) {
    const body = routes.trialVideoSave.body.parse({
      ...(work as object),
      petId: id,
      published: true,
      revision: 0,
    });
    await trialDesk(
      "trialVideoSave",
      { ...c, params: { id: uuid() }, body, now: c.now + i + 1 },
      media,
    );
  }
  await log(
    sql,
    "admin",
    "merge_unit_pet",
    id,
    { members, retired: old, works: plan.works.length + 1 },
    c.now,
  );
  return id;
}
