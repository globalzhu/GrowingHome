import { day, deny, sign, uuid } from "./base";
import type { SQL } from "./db";

type Reward = {
  id: string;
  kind: "hearts" | "sticker" | "frame" | "avatar_frame";
  value: string;
  hearts: number;
};
type OwnedReward = Reward & {
  day: string;
  redeemed: boolean;
  source: "chest" | "exchange";
};
export async function inventory(sql: SQL, user: string) {
  return sql<OwnedReward>(
    `select id,kind,value,hearts,day,source,false as redeemed
     from chest_rewards where owner_id=$1 and kind<>'snack' and value<>'sponsored_snack'
     order by day desc,source,id`,
    [user],
  );
}

// Historical redirects and old welcome handlers must not schedule another
// snack, including after a deferral to a later day.
export async function sponsorshipAvailable(
  _sql: SQL,
  _day: string,
  _issuing: boolean,
) {
  return false;
}
async function give(
  sql: SQL,
  user: string,
  d: string,
  source: OwnedReward["source"],
  kind: Reward["kind"],
  value: string,
) {
  const [r] = await sql<Reward>(
    `insert into chest_rewards(id,owner_id,day,source,kind,value,hearts)
     values($1,$2,$3,$4,$5,$6,$7) returning id,kind,value,hearts`,
    [
      uuid(),
      user,
      d,
      source,
      kind,
      value,
      kind === "hearts" ? Number(value) : 0,
    ],
  );
  return r;
}
export async function openChest(
  sql: SQL,
  user: string,
  now: number,
  secret: string,
) {
  const d = day(now);
  const [previous] = await sql<
    Omit<Reward, "kind"> & { kind: Reward["kind"] | "snack" }
  >(
    "select id,kind,value,hearts from chest_rewards where owner_id=$1 and day=$2 and source='chest'",
    [user, d],
  );
  if (previous?.kind === "snack" || previous?.value === "sponsored_snack")
    deny(410, "COMPANION_COMMERCE_RETIRED");
  if (previous) return previous;
  // Each user and UTC day has one server-keyed draw. A lost response cannot reroll it.
  const digest = Buffer.from(
    sign(secret, JSON.stringify(["chest-v1", user, d])),
    "hex",
  );
  const draw = digest.readUInt32BE(0) / 2 ** 32;
  const variant = digest[4] % 2;
  if (draw < 0.35)
    return give(
      sql,
      user,
      d,
      "chest",
      "hearts",
      ["3", "5", "8"][digest[5] % 3],
    );
  if (draw < 0.6)
    return give(sql, user, d, "chest", "sticker", ["star", "flower"][variant]);
  if (draw < 0.85)
    return give(sql, user, d, "chest", "frame", ["lavender", "honey"][variant]);
  return give(
    sql,
    user,
    d,
    "chest",
    "avatar_frame",
    ["mint", "coral"][variant],
  );
}
