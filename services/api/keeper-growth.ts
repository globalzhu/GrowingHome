import {
  growthQuery,
  type KeeperGrowthView,
} from "../../packages/contracts/keeper-plan";
import { deny, type Context } from "./base";
import type { SQL } from "./db";
import { keeperArchive, growthTrack } from "./keeper-archive";
import { activeProfiles } from "./trial-people";

export async function adminGrowth(
  op: string,
  c: Context,
): Promise<KeeperGrowthView | undefined> {
  if (op !== "keeperGrowth" && op !== "keeperPetGrowth") return;
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const q = growthQuery.parse(c.body);
  const pets = await c.sql<{ id: string; name: string }>(
    op === "keeperPetGrowth"
      ? "select id,content->>'name' name from gh_trial_pets where id=$1"
      : `select p.id,p.content->>'name' name from gh_trial_pet_units u
    join gh_trial_pets p on p.id=u.pet_id where u.kit_id=$1
    order by (p.kit_id is not null) desc,p.published desc,p.sort_order,p.id`,
    [c.params.id],
  );
  const pet = q.pet ?? pets[0]?.id;
  if (!pet)
    return {
      pets,
      pet: null,
      archive: null,
      entries: [],
      series: [],
      next: null,
    };
  if (!pets.some((p) => p.id === pet)) deny(404, "NOT_FOUND");
  const archive = await keeperArchive(c.sql, pet, c.now);
  return {
    pets,
    pet,
    archive,
    series: (await growthTrack(c.sql, pet, undefined, q.member, false, true))
      .entries,
    ...(await growthTrack(c.sql, pet, q.before, q.member, false)),
  };
}

export async function mobileGrowth(
  sql: SQL,
  user: string,
  raw: unknown,
  now: number,
) {
  const { pet, before, member } = growthQuery
    .required({ pet: true })
    .parse(raw);
  const [p] = await sql(
    `select m.id=p.adopter as owner from gh_trial_pets p
    join (${activeProfiles}) m on m.user_id=$2 where p.id=$1 and p.published and
    (p.adopter=m.id or exists(select 1 from gh_trial_adoptions a where a.pet_id=p.id and a.user_id=$2))`,
    [pet, user],
  );
  if (!p) return { archive: null, entries: [], series: [], next: null };
  const full = await keeperArchive(sql, pet, now);
  const archive = p.owner
    ? full
    : {
        name: full.name,
        species: full.species,
        age: full.age,
        waterC: full.waterC,
        waterAt: full.waterAt,
        people: full.people.map((x) => ({
          name: x.name,
          member: x.member,
          trait: null,
          traitAt: null,
          grams: x.grams,
          firstGrams: x.firstGrams,
          massAt: x.massAt,
          cm: x.cm,
          firstCm: x.firstCm,
          lengthAt: x.lengthAt,
          meal: x.meal,
          mealAt: x.mealAt,
          eaten: x.eaten,
          refused: x.refused,
          meals: x.meals,
          masses: x.masses,
          lengths: x.lengths,
        })),
        count:
          full.people.reduce((n, x) => n + x.meals + x.masses + x.lengths, 0) +
          full.telemetry,
        since: null,
        telemetry: full.telemetry,
        reels: 0,
        videos: 0,
        reviews: 0,
        plans: 0,
        executions: 0,
      };
  return {
    archive,
    series: (await growthTrack(sql, pet, undefined, member, !p.owner, true))
      .entries,
    ...(await growthTrack(sql, pet, before, member, !p.owner)),
  };
}
