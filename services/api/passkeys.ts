import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { Context, Failure, deny, ok, one, nonce, sign } from "./base";
import { verify } from "./password";
import type { Op } from "../../packages/contracts/registry";
type Issue = (c: Context, uid: string, email: string) => Promise<unknown>;
const requestFailure = () => new Failure(401, "INVALID_PASSKEY", {}, true);
export async function passkeys(op: Op, c: Context, issue: Issue) {
  if (op === "authMethods") return { passkeys: !!c.env.passkeys };
  if (!op.startsWith("passkey")) return;
  const { sql, body: b, now } = c,
    rp = c.env.passkeys;
  if (op === "passkeyList")
    return {
      items: await sql(
        "select id,name,created_ms,last_used_ms from passkeys where user_id=$1 order by created_ms desc",
        [c.user!.id],
      ),
    };
  if (op === "passkeyDelete") {
    if (!(await verify(c.user!.password_hash, b.password)))
      deny(401, "INVALID_CREDENTIALS");
    await one(
      sql,
      "delete from passkeys where id=$1 and user_id=$2 returning id",
      [c.params.id, c.user!.id],
    );
    await c.env.mail(
      c.user!.email,
      "passkey-removed",
      "A passkey was removed from your account.",
    );
    return ok;
  }
  if (!rp) deny(409, "PASSKEY_UNAVAILABLE");
  if (op === "passkeySetup" || op === "passkeyOptions") {
    const enrolling = op === "passkeySetup",
      user = c.user,
      subject = enrolling ? user!.id : sign(c.env.secret, "passkey-ip:" + c.ip);
    const n = (
      await sql(
        "select count(*)::int n from attempts where kind='passkey' and subject=$1 and ts>$2",
        [subject, now - 60000],
      )
    )[0].n;
    if (n >= 20) deny(429, "RATE_LIMITED", { retry_after: 60 });
    if (enrolling && !(await verify(user!.password_hash, b.password)))
      deny(401, "INVALID_CREDENTIALS");
    const existing = enrolling
      ? await sql("select id from passkeys where user_id=$1", [user!.id])
      : [];
    if (existing.length >= 10) deny(409, "PASSKEY_LIMIT");
    const options = enrolling
      ? await generateRegistrationOptions({
          rpID: rp.rpID,
          rpName: "GrowingHome",
          userName: user!.email,
          userDisplayName: user!.nickname,
          userID: new TextEncoder().encode(user!.id),
          attestationType: "none",
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
            authenticatorAttachment: "platform",
          },
          supportedAlgorithmIDs: [-7, -257],
          excludeCredentials: existing.map((r) => ({ id: r.id })),
          timeout: 120000,
        })
      : await generateAuthenticationOptions({
          rpID: rp.rpID,
          userVerification: "required",
          timeout: 120000,
        });
    await sql("insert into attempts values('passkey',$1,$2)", [subject, now]);
    await sql("delete from passkey_requests where expires_ms<=$1", [now]);
    const rid = nonce();
    await sql("insert into passkey_requests values($1,$2,$3,$4,$5,$6)", [
      rid,
      enrolling ? "register" : "login",
      user?.id ?? null,
      user?.session_id ?? null,
      options.challenge,
      now + 120000,
    ]);
    return { request_id: rid, options };
  }
  const add = op === "passkeyAdd";
  const challenge = (
    await sql(
      "delete from passkey_requests where id=$1 and kind=$2 and expires_ms>$3 and ($4::text is null or (session_id=$4 and user_id=$5)) returning challenge,expires_ms",
      [
        b.request_id,
        add ? "register" : "login",
        now,
        add ? c.user!.session_id : null,
        add ? c.user!.id : null,
      ],
    )
  )[0];
  if (!challenge) deny(401, "PASSKEY_REQUEST_EXPIRED");
  const expected = {
    expectedChallenge: challenge.challenge,
    expectedOrigin: rp.origin,
    expectedRPID: rp.rpID,
    requireUserVerification: true,
  };
  if (add) {
    const registration = await verifyRegistrationResponse({
      ...expected,
      response: b.credential as RegistrationResponseJSON,
      supportedAlgorithmIDs: [-7, -257],
    }).catch(() => {
      throw requestFailure();
    });
    if (!registration.verified || !registration.registrationInfo)
      throw requestFailure();
    const k = registration.registrationInfo.credential;
    const added = await sql(
      "insert into passkeys values($1,$2,$3,$4,$5,$6,null) on conflict(id) do nothing returning id",
      [
        k.id,
        c.user!.id,
        Buffer.from(k.publicKey).toString("base64url"),
        k.counter,
        b.name,
        now,
      ],
    );
    if (!added.length)
      throw new Failure(409, "PASSKEY_ALREADY_EXISTS", {}, true);
    await c.env.mail(
      c.user!.email,
      "passkey-added",
      "A new passkey was added to your account.",
    );
    return ok;
  }
  const response = b.credential as AuthenticationResponseJSON;
  if (typeof response.id !== "string" || response.id.length > 2048)
    throw requestFailure();
  const row = (
    await sql(
      // Discoverable login challenges have no account until the credential
      // arrives. Reject a pre-revocation challenge for this account only.
      `select p.*,u.email from passkeys p join users u on p.user_id=u.id where p.id=$1 and not u.guest
       and not exists(select 1 from customer_revocations r where r.user_id=p.user_id and r.revoked_ms>=$2)`,
      [response.id, Number(challenge.expires_ms) - 120000],
    )
  )[0];
  if (
    !row ||
    response.response?.userHandle !==
      Buffer.from(row.user_id).toString("base64url")
  )
    throw requestFailure();
  const v = await verifyAuthenticationResponse({
    ...expected,
    response,
    credential: {
      id: row.id,
      publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")),
      counter: Number(row.counter),
    },
  }).catch(() => {
    throw requestFailure();
  });
  if (!v.verified) throw requestFailure();
  await sql("update passkeys set counter=$1,last_used_ms=$2 where id=$3", [
    v.authenticationInfo.newCounter,
    now,
    row.id,
  ]);
  return issue(c, row.user_id, row.email);
}
