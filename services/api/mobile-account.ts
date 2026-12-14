import {
  changeMobilePassword,
  memberIdentity,
  renameMember,
} from "../../packages/contracts/mobile-account";
import { deny, Failure, sign } from "./base";
import type { SQL } from "./db";
import { hash, verify } from "./password";
import { memberProfile } from "./trial-people";

export function requireMobilePassword(username: string, password: string) {
  if (
    password.toLowerCase() === username ||
    !/\d/.test(password) ||
    !/[a-zA-Z]/.test(password) ||
    /^(password|qwerty|abc123|123456|admin)\d*$/i.test(password)
  )
    deny(422, "WEAK_PASSWORD");
}

export async function updateMobileNickname(
  sql: SQL,
  uid: string,
  body: unknown,
) {
  const { nickname } = renameMember.parse(body);
  await sql("update gh_trial_profiles set nickname=$2 where user_id=$1", [uid, nickname]);
  return updatedMember(sql, uid);
}

export async function updatedMember(sql: SQL, uid: string) {
  const profile = await memberProfile(sql, uid);
  if (!profile) deny(401, "SIGN_IN");
  // Let other signed-in readers refresh a published pet's adopter identity.
  await sql(
    "update gh_trial_publication set revision=revision+1 where singleton and exists (select 1 from gh_trial_pets where published and adopter=$1)",
    [profile.id],
  );
  return memberIdentity.parse(profile);
}

export async function updateMobilePassword(
  sql: SQL,
  user: { id: string; user_id: string; username: string },
  body: unknown,
  now: number,
  secret: string,
) {
  const { currentPassword, newPassword } = changeMobilePassword.parse(body);
  const subject = sign(secret, "mobile-password:" + user.user_id);
  await sql("delete from attempts where kind='mobile-password' and ts <= $1", [
    now - 600000,
  ]);
  const [attempts] = await sql(
    "select count(*)::int n from attempts where kind='mobile-password' and subject=$1",
    [subject],
  );
  if (attempts.n >= 5) deny(429, "SLOW_DOWN");
  const [account] = await sql(
    "select password_hash from users where id=$1 for update",
    [user.user_id],
  );
  if (
    !account?.password_hash ||
    !(await verify(account.password_hash, currentPassword))
  ) {
    await sql(
      "insert into attempts(kind,subject,ts) values('mobile-password',$1,$2)",
      [subject, now],
    );
    // Return the failure so the attempt is committed before the HTTP error is sent.
    return new Failure(403, "CURRENT_PASSWORD");
  }
  if (currentPassword === newPassword) deny(422, "SAME_PASSWORD");
  requireMobilePassword(user.username, newPassword);
  await sql("update users set password_hash=$2 where id=$1", [
    user.user_id,
    await hash(newPassword),
  ]);
  await sql("delete from sessions where user_id=$1 and id<>$2", [
    user.user_id,
    user.id,
  ]);
  await sql(
    "delete from attempts where kind='mobile-password' and subject=$1",
    [subject],
  );
  return { ok: true };
}
