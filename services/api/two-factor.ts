import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { Context, Failure, deny, equal, nonce, ok, sha, sign } from "./base";
import * as argon2 from "./password";
import type { Op } from "../../packages/contracts/registry";

export function base32(bytes: Buffer) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0,
    buffer = 0,
    out = "";
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(buffer >>> bits) & 31];
    }
  }
  if (bits) out += alphabet[(buffer << (5 - bits)) & 31];
  return out;
}
// RFC 6238 SHA-1 is supported by ordinary authenticator apps.
export function totpAt(secret: Buffer, step: number, digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  return (
    (mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff) %
    10 ** digits
  )
    .toString()
    .padStart(digits, "0");
}
function factorsKey(secret: string) {
  return Buffer.from(
    hkdfSync("sha256", secret, "growinghome", "authenticator-seeds-v1", 32),
  );
}
function seal(c: Context, id: string, seed: Buffer) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", factorsKey(c.env.secret), iv);
  cipher.setAAD(Buffer.from(id));
  const bytes = Buffer.concat([cipher.update(seed), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
}
function unseal(c: Context, id: string, box: string) {
  const b = Buffer.from(box, "base64url"),
    cipher = createDecipheriv(
      "aes-256-gcm",
      factorsKey(c.env.secret),
      b.subarray(0, 12),
    );
  cipher.setAAD(Buffer.from(id));
  cipher.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]);
}
const digestCode = (c: Context, id: string, code: string) =>
  sign(
    c.env.secret,
    "recovery|" + id + "|" + code.toUpperCase().replace(/[- ]/g, ""),
  );
async function checkFactor(
  c: Context,
  id: string,
  code: string,
  active: boolean,
  ticket?: string,
) {
  const count = (
    await c.sql(
      "select count(*)::int n from attempts where kind='factor' and subject=$1 and ts>$2",
      [id, c.now - 900000],
    )
  )[0].n;
  if (count >= 5) deny(429, "FACTOR_LOCKED", { retry_after: 900 });
  const row = (
    await c.sql("select * from user_factors where user_id=$1 and active=$2", [
      id,
      active,
    ])
  )[0];
  if (!row || (!active && Number(row.setup_until) <= c.now))
    deny(409, "SETUP_EXPIRED");
  let valid = false;
  if (/^\d{6}$/.test(code)) {
    const seed = unseal(c, id, row.secret_box);
    const step = Math.floor(c.now / 30000);
    for (const t of [step, step - 1, step + 1]) {
      if (t > Number(row.last_step) && equal(totpAt(seed, t), code)) {
        await c.sql("update user_factors set last_step=$1 where user_id=$2", [
          t,
          id,
        ]);
        valid = true;
        break;
      }
    }
  } else if (active) {
    valid =
      (
        await c.sql(
          "delete from recovery_codes where user_id=$1 and digest=$2 returning digest",
          [id, digestCode(c, id, code)],
        )
      ).length === 1;
  }
  if (!valid) {
    await c.sql("insert into attempts values('factor',$1,$2)", [id, c.now]);
    if (ticket)
      await c.sql(
        "update factor_challenges set tries=tries+1 where digest=$1",
        [ticket],
      );
    throw new Failure(401, "INVALID_SECOND_FACTOR", {}, true);
  }
  await c.sql("delete from attempts where kind='factor' and subject=$1", [id]);
}
export async function challengeIfEnabled(c: Context, id: string) {
  if (
    !(
      await c.sql(
        "select user_id from user_factors where user_id=$1 and active",
        [id],
      )
    ).length
  )
    return;
  const ticket = nonce();
  await c.sql(
    "delete from factor_challenges where expires_ms<=$1 or (user_id=$2 and tries>=5)",
    [c.now, id],
  );
  await c.sql(
    "insert into factor_challenges(digest,user_id,expires_ms) values($1,$2,$3)",
    [sha(ticket), id, c.now + 300000],
  );
  // Commit consumption of the primary credential and the ticket, without issuing a session.
  throw new Failure(
    401,
    "SECOND_FACTOR_REQUIRED",
    { ticket, expires_in: 300 },
    true,
  );
}
export async function completeChallenge(c: Context) {
  const key = sha(c.body.ticket),
    row = (
      await c.sql(
        "select user_id from factor_challenges where digest=$1 and expires_ms>$2 and tries<5",
        [key, c.now],
      )
    )[0];
  if (!row) deny(401, "FACTOR_TICKET_EXPIRED");
  await checkFactor(c, row.user_id, c.body.factor, true, key);
  await c.sql("delete from factor_challenges where digest=$1", [key]);
  return row.user_id as string;
}
export async function factors(op: Op, c: Context) {
  if (
    !["factorStatus", "factorSetup", "factorVerify", "factorRemove"].includes(
      op,
    )
  )
    return;
  const u = c.user!;
  if (op === "factorStatus") {
    const r = (
      await c.sql(
        "select active,(select count(*)::int from recovery_codes where user_id=$1) as remaining from user_factors where user_id=$1",
        [u.id],
      )
    )[0];
    return { enabled: !!r?.active, recovery_remaining: r?.remaining ?? 0 };
  }
  if (op === "factorSetup" || op === "factorRemove") {
    if (!(await argon2.verify(u.password_hash, c.body.password)))
      deny(401, "INVALID_CREDENTIALS");
  }
  if (op === "factorSetup") {
    if (
      (
        await c.sql(
          "select user_id from user_factors where user_id=$1 and active",
          [u.id],
        )
      ).length
    )
      deny(409, "FACTOR_ALREADY_ENABLED");
    const raw = randomBytes(20),
      secret = base32(raw);
    await c.sql(
      "insert into user_factors(user_id,secret_box,setup_until) values($1,$2,$3) on conflict(user_id) do update set secret_box=excluded.secret_box,setup_until=excluded.setup_until,last_step=-1",
      [u.id, seal(c, u.id, raw), c.now + 600000],
    );
    return {
      secret,
      uri:
        "otpauth://totp/GrowingHome:" +
        encodeURIComponent(u.email) +
        "?" +
        new URLSearchParams({
          issuer: "GrowingHome",
          secret,
          algorithm: "SHA1",
          digits: "6",
          period: "30",
        }).toString(),
      expires_in: 600,
    };
  }
  if (op === "factorVerify") {
    await checkFactor(c, u.id, c.body.code, false);
    const codes: string[] = [];
    for (let i = 0; i < 10; i++) {
      const code = base32(randomBytes(10)).match(/.{4}/g)!.join("-");
      codes.push(code);
      await c.sql("insert into recovery_codes values($1,$2)", [
        u.id,
        digestCode(c, u.id, code),
      ]);
    }
    await c.sql("update user_factors set active=true where user_id=$1", [u.id]);
    await c.sql("delete from sessions where user_id=$1 and id<>$2", [
      u.id,
      u.session_id,
    ]);
    await c.env.mail(
      u.email,
      "two-factor-enabled",
      "Authenticator protection enabled. Other sign-in sessions have been revoked.",
    );
    return { recovery_codes: codes };
  }
  await checkFactor(c, u.id, c.body.factor, true);
  await c.sql("delete from user_factors where user_id=$1", [u.id]);
  await c.sql("delete from sessions where user_id=$1 and id<>$2", [
    u.id,
    u.session_id,
  ]);
  await c.env.mail(
    u.email,
    "two-factor-disabled",
    "Authenticator protection disabled.",
  );
  return ok;
}
