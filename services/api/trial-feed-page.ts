import { z } from "zod";
import { deny } from "./base";
import type { SQL } from "./db";

const position = z.tuple([
  z.union([z.literal(0), z.literal(1)]),
  z.int(),
  z.string().min(1).max(100),
]);
type Position = z.infer<typeof position>;
type CardKey = { section: 0 | 1; rank: number; id: string; pet: string };
export type TrialFeedSelection = {
  rows: Pick<CardKey, "section" | "pet" | "id">[];
  nextCursor?: string | null;
  publicationRevision?: string;
  catalogMode?: "patch";
};

export async function publicationRevision(sql: SQL): Promise<string> {
  const [row] = await sql("select revision::text from gh_trial_publication where singleton");
  return row.revision;
}

export async function trialFeedPatch(
  sql: SQL,
  group?: string,
  kind?: string,
): Promise<TrialFeedSelection> {
  const rows: TrialFeedSelection["rows"] = [];
  if (group) {
    const [work] = await sql(
      "select v.pet_id from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id where v.id=$1 and v.published and p.published",
      [group],
    );
    const pet = work?.pet_id ?? group;
    rows.push({ section: 0, id: pet, pet });
    if (kind === "follow" || kind === "unfollow") {
      // Return every public parent card so already-loaded works inherit the
      // same follow state, including pages outside the current feed window.
      const siblings = await sql<{ id: string }>(
        `select p.id from gh_trial_pet_units a join gh_trial_pet_units b using(kit_id)
         join gh_trial_pets p on p.id=b.pet_id where a.pet_id=$1 and p.id<>$1 and p.published
         order by p.sort_order,p.id`, [pet],
      );
      for (const { id } of siblings) rows.push({ section: 0, id, pet: id });
    }
    if (work) rows.push({ section: 1, id: group, pet });
  }
  return { rows, catalogMode: "patch" };
}

export async function trialFeedPage(
  sql: SQL,
  rawLimit: unknown,
  after: unknown,
) {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(rawLimit ?? 24);
  let cursor: Position | null = null;
  if (after !== undefined) {
    try {
      const token = z
        .string()
        .min(1)
        .max(320)
        .regex(/^[\w-]+$/)
        .parse(after);
      cursor = position.parse(
        JSON.parse(Buffer.from(token, "base64url").toString("utf8")),
      );
    } catch {
      deny(422, "INPUT");
    }
  }
  const revision = await publicationRevision(sql);
  const rows: CardKey[] = [];
  if (!cursor || cursor[0] === 0) {
    const previous = cursor ? [cursor[1], cursor[2]] : [];
    rows.push(
      ...(await sql<CardKey>(
        `select 0 as section,sort_order as rank,id,id as pet from gh_trial_pets
       where published ${cursor ? "and (sort_order,id)>($2,$3)" : ""}
       order by sort_order,id limit $1`,
        [limit + 1, ...previous],
      )),
    );
  }
  if (rows.length <= limit) {
    const inVideos = cursor?.[0] === 1;
    rows.push(
      ...(await sql<CardKey>(
        `select 1 as section,v.created_ms::float8 as rank,v.id,v.pet_id as pet
       from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id
       where v.published and p.published ${inVideos ? "and (v.created_ms,v.id)>($2,$3)" : ""}
       order by v.created_ms,v.id limit $1`,
        [
          limit + 1 - rows.length,
          ...(inVideos ? [cursor![1], cursor![2]] : []),
        ],
      )),
    );
  }
  const last = rows[limit - 1];
  const nextCursor =
    rows.length > limit
      ? Buffer.from(
          JSON.stringify([last.section, last.rank, last.id]),
        ).toString("base64url")
      : null;
  return { rows: rows.slice(0, limit), nextCursor, publicationRevision: revision };
}
