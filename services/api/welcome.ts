import { remaining } from "./feeding-capacity";
import {
  type Context,
  DAY,
  Failure,
  day,
  deny,
  equal,
  one,
  sha,
  sign,
  uuid,
} from "./base";
import type { Op } from "../../packages/contracts/registry";
import type { Row } from "./db";
import { sponsorshipAvailable } from "./rewards";
import { safety, snackLimit } from "./welfare";

const ttl = 5 * 60 * 1000;
const maxAttempts = 3;
const credential = (c: Context, digest: string) =>
  "w1." + digest + "." + sign(c.env.secret, "welcome-device:" + digest);
function device(c: Context, token: unknown) {
  if (!c.env.local) deny(409, "WELCOME_UNAVAILABLE");
  if (
    typeof token !== "string" ||
    !/^w1\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(token)
  )
    deny(403, "WELCOME_DEVICE_REQUIRED");
  const digest = token.split(".")[1];
  if (!equal(token, credential(c, digest)))
    deny(403, "WELCOME_DEVICE_REQUIRED");
  return digest;
}
// Rate limits apply only when minting a new installation identity or challenge.
// A retry of the same offer reuses the original deadline and failed attempts.
async function limit(
  c: Context,
  kind: string,
  subject: string,
  maximum: number,
) {
  const digest = sign(c.env.secret, kind + ":" + subject);
  const [r] = await c.sql(
    "select count(*)::int n from attempts where kind=$1 and subject=$2 and ts>$3",
    [kind, digest, c.now - 3600000],
  );
  if (r.n >= maximum) deny(429, "WELCOME_RATE_LIMIT");
  await c.sql("insert into attempts(kind,subject,ts) values($1,$2,$3)", [
    kind,
    digest,
    c.now,
  ]);
}
// This deliberately simple, accessible challenge is for local QA only.
// Its answer and the raw installation secret are never saved or logged.
function operands(c: Context, id: string) {
  const bytes = Buffer.from(
    sign(c.env.secret, "welcome-question:" + id),
    "hex",
  );
  return { left: 2 + (bytes[0] % 18), right: 2 + (bytes[1] % 18) };
}
const proofHash = (c: Context) =>
  sign(
    c.env.secret,
    JSON.stringify([
      "welcome-proof",
      c.body.welcome.challenge_id,
      c.body.welcome.answer,
    ]),
  );
async function alreadyClaimed(c: Context, digest: string) {
  const [own] = await c.sql(
    `select o.id,o.state,s.pet,s.day from orders o join slots s on s.id=o.slot
      where o.user_id=$1 and o.amount_minor=0 and o.reward_id is null order by o.created_ms limit 1`,
    [c.user!.id],
  );
  if (own)
    return {
      state: "used",
      ...(own.pet === c.params.id
        ? { order_id: own.id, order_state: own.state, day: own.day }
        : {}),
    };
  if (
    (await c.sql("select 1 from welcome_claims where device_hash=$1", [digest]))
      .length
  )
    return { state: "used" };
  return null;
}
export async function welcome(op: Op, c: Context) {
  const {
    sql,
    body: b,
    params: { id },
    now,
    user,
  } = c;
  if (op !== "welcomeDevice" && op !== "welcomeOffer") return;
  if (!c.env.local) deny(409, "WELCOME_UNAVAILABLE");
  if (op === "welcomeDevice") {
    // Stable across sign-out, guest recreation and a registration upgrade.
    const digest = sha("welcome-installation:" + b.installation);
    if (
      !(
        await sql("select 1 from welcome_devices where device_hash=$1", [
          digest,
        ])
      ).length
    ) {
      await limit(c, "welcome.ip", c.ip, 20);
      await limit(c, "welcome.account", user!.id, 6);
      await sql(
        "insert into welcome_devices values($1,$2) on conflict do nothing",
        [digest, now],
      );
    }
    return { device_token: credential(c, digest) };
  }
  const digest = device(c, b.device_token);
  const pet = await one(sql, "select * from pets where id=$1", [id]);
  const claimed = await alreadyClaimed(c, digest);
  if (claimed) return claimed;
  if (safety(pet) || pet.fault !== "none") return { state: "unavailable" };
  await sql("delete from welcome_challenges where expires_ms<=$1", [now]);
  for (const date of [day(now), day(now + DAY)]) {
    if (!(await sponsorshipAvailable(sql, date, true))) continue;
    for (const slot of await sql(
      "select s.* from slots s join feeding_slot_access a on a.id=s.id and a.can_reserve where s.pet=$1 and s.day=$2 and s.kind='snack' order by s.due_ms,s.id",
      [id, date],
    )) {
      if (!(await remaining(sql, slot, now, snackLimit(pet)))) continue;
      let [challenge] = await sql(
        "select * from welcome_challenges where user_id=$1 and device_hash=$2 and slot=$3",
        [user!.id, digest, slot.id],
      );
      if (!challenge) {
        await limit(c, "welcome.challenges.device", digest, 12);
        await limit(c, "welcome.challenges.account", user!.id, 12);
        challenge = await one(
          sql,
          "insert into welcome_challenges(id,user_id,device_hash,slot,expires_ms) values($1,$2,$3,$4,$5) returning *",
          [uuid(), user!.id, digest, slot.id, now + ttl],
        );
      }
      if (challenge.failures >= maxAttempts)
        deny(429, "WELCOME_CHALLENGE_LOCKED");
      return {
        state: "available",
        slot_id: slot.id,
        day: date,
        tomorrow: date !== day(now),
        challenge_id: challenge.id,
        expires_ms: Number(challenge.expires_ms),
        ...operands(c, challenge.id),
      };
    }
  }
  return { state: "full" };
}
export async function verifyWelcome(c: Context, slot: Row) {
  const proof = c.body.welcome;
  if (!proof) deny(403, "WELCOME_CHALLENGE_REQUIRED");
  const digest = device(c, proof.device_token);
  if (await alreadyClaimed(c, digest)) deny(409, "SPONSOR_ALREADY_USED");
  const [challenge] = await c.sql(
    `select * from welcome_challenges where id=$1 and user_id=$2 and device_hash=$3 and slot=$4 for update`,
    [proof.challenge_id, c.user!.id, digest, slot.id],
  );
  if (!challenge || Number(challenge.expires_ms) <= c.now)
    deny(409, "WELCOME_CHALLENGE_EXPIRED");
  if (challenge.failures >= maxAttempts) deny(429, "WELCOME_CHALLENGE_LOCKED");
  const { left, right } = operands(c, challenge.id);
  if (proof.answer !== left + right) {
    await c.sql(
      "update welcome_challenges set failures=failures+1 where id=$1",
      [challenge.id],
    );
    const last = challenge.failures + 1 >= maxAttempts;
    throw new Failure(
      last ? 429 : 422,
      last ? "WELCOME_CHALLENGE_LOCKED" : "WELCOME_ANSWER_INVALID",
      {},
      true,
    );
  }
  return digest;
}
export async function claimWelcome(c: Context, digest: string, order: string) {
  const [r] = await c.sql(
    "insert into welcome_claims(device_hash,order_id,proof_hash,claimed_ms) values($1,$2,$3,$4) on conflict do nothing returning order_id",
    [digest, order, proofHash(c), c.now],
  );
  if (!r) deny(409, "SPONSOR_ALREADY_USED");
  await c.sql(
    "delete from welcome_challenges where device_hash=$1 or user_id=$2",
    [digest, c.user!.id],
  );
}
export async function verifyWelcomeRetry(c: Context, order: string) {
  if (!c.body.welcome) deny(403, "WELCOME_CHALLENGE_REQUIRED");
  const digest = device(c, c.body.welcome.device_token);
  const [prior] = await c.sql(
    "select proof_hash from welcome_claims where device_hash=$1 and order_id=$2",
    [digest, order],
  );
  if (!prior || !equal(prior.proof_hash, proofHash(c)))
    deny(409, "IDEMPOTENCY_CONFLICT");
}
