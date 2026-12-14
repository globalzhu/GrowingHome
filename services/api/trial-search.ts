import { z } from "zod";
import { deny, equal, sign } from "./base";
import type { SQL } from "./db";
import { trialCards } from "./mobile-trial";

const query = z.strictObject({
  q: z
    .string()
    .max(100)
    .trim()
    .refine((s) => !s.includes("\0"))
    .default(""),
  after: z.string().max(1000).optional(),
});
const key = z.tuple([
  z.int(),
  z.union([z.literal(0), z.literal(1)]),
  z.int(),
  z.string().min(1).max(100),
]);
const cursorPair = z.tuple([key.nullable(), key.nullable()]);
type Key = z.infer<typeof key>;
type Ranked = {
  priority: number;
  section: 0 | 1;
  rank: number;
  id: string;
  pet: string;
};
const pageSize = 24;

// Read only IDs/ranks for matching. Hydrate captions, media and this member's marks for the returned page.
const primary = `select 0 as section,p.sort_order::bigint as rank,p.id,p.id as pet,
  lower(p.content->>'name') as name,lower(concat_ws(' ',p.species,p.content->>'members')) as species,
  lower(p.content->>'title') as title,lower(p.content->>'intro') as intro
  from gh_trial_pets p where p.published`;
const videos = `select 1 as section,v.created_ms as rank,v.id,v.pet_id as pet,
  lower(p.content->>'name') as name,lower(concat_ws(' ',p.species,p.content->>'members')) as species,
  lower(v.title) as title,lower(v.intro) as intro from gh_trial_videos v
  join gh_trial_pets p on p.id=v.pet_id where p.published and v.published`;

async function rankedPage(
  sql: SQL,
  term: string,
  works: boolean,
  after: Key | null | undefined,
) {
  if (after === null || (works && !term)) return { rows: [], next: null };
  const matches = `case when name=lower($1) ${works ? "or title=lower($1)" : ""} then 0
    when strpos(name,lower($1))>0 ${works ? "or strpos(title,lower($1))>0" : ""} then 1
    when strpos(species,lower($1))>0 then 2
    ${works ? "when strpos(intro,lower($1))>0 then 3" : ""} end`;
  const rows = await sql<Ranked>(
    `select priority,section,rank::float8 as rank,id,pet from (
       select ${matches} as priority,section,rank,id,pet from (
         ${primary} ${works ? "union all " + videos : ""}
       ) candidates
     ) matched where priority is not null
     ${after ? "and (priority,section,rank,id)>($2::int,$3::int,$4::bigint,$5)" : ""}
     order by priority,section,matched.rank,id limit ${pageSize + 1}`,
    [term, ...(after ?? [])],
  );
  const tail = rows[pageSize - 1];
  const next: Key | null =
    rows.length > pageSize
      ? [tail.priority, tail.section, tail.rank, tail.id]
      : null;
  return { rows: rows.slice(0, pageSize), next };
}

export async function searchTrialCatalogue(
  sql: SQL,
  uid: string,
  secret: string,
  raw: unknown,
) {
  const { q, after } = query.parse(raw);
  const signature = (data: string) =>
    sign(secret, JSON.stringify(["trial-search-v1", uid, q, data]));
  let from: z.infer<typeof cursorPair> | undefined;
  if (after !== undefined) {
    const [data, mac, extra] = after.split(".");
    if (extra !== undefined || !mac || !equal(signature(data), mac))
      deny(422, "INPUT");
    from = cursorPair.parse(
      JSON.parse(Buffer.from(data, "base64url").toString("utf8")),
    );
  }
  const pets = await rankedPage(sql, q, false, from?.[0]);
  const works = await rankedPage(sql, q, true, from?.[1]);
  const hits = [...pets.rows, ...works.rows];
  const cards = new Map(
    (hits.length ? await trialCards(sql, uid, { rows: hits }) : []).map((c) => [
      c.id,
      c,
    ]),
  );
  const collect = (rows: Ranked[]) =>
    rows.flatMap((r) => {
      const c = cards.get(r.id);
      return c ? [c] : [];
    });
  const next =
    pets.next || works.next
      ? Buffer.from(JSON.stringify([pets.next, works.next])).toString(
          "base64url",
        )
      : null;
  return {
    pets: collect(pets.rows),
    works: collect(works.rows),
    nextCursor: next && next + "." + signature(next),
  };
}
