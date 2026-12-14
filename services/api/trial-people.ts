import { z } from "zod";
import { deny, uuid } from "./base";
import type { SQL } from "./db";
export const activeProfiles = `select p.public_id as id,p.nickname,p.user_id,a.avatar
 from gh_trial_profiles p join users u on u.id=p.user_id left join gh_mobile_avatars a on a.user_id=p.user_id
 where u.deletion_ms is null and not exists(select 1 from customer_bans b where b.user_id=p.user_id)`;
export async function memberProfile(sql: SQL, uid: string) {
  const [me] = await sql<{ id: string; nickname: string; avatar: string | null }>(
    `select id,nickname,avatar from (${activeProfiles}) p where user_id=$1`, [uid],
  );
  return me && { id: me.id, nickname: me.nickname, ...(me.avatar && { avatar: me.avatar }) };
}
export async function ensureProfile(sql: SQL, uid: string) {
  await sql(
    "insert into gh_trial_profiles(user_id,nickname) values($1,$2) on conflict(user_id) do nothing",
    [uid, "陪伴者·" + uuid().slice(0, 6)],
  );
}
export async function peopleHome(sql: SQL, uid: string) {
  if (!uid) return { me: null, threads: [] };
  const me = await memberProfile(sql, uid);
  if (!me) return { me: null, threads: [] };
  const threads = await sql(
    `select id,nickname,avatar,body,seen from (select distinct on (p.id) p.id,p.nickname,p.avatar,d.body,(d.seen or d.sender=$1) as seen,d.created_ms,d.ordinal
 from gh_trial_dm d join (${activeProfiles}) p on p.id=case when d.sender=$1 then d.recipient else d.sender end
 where (d.sender=$1 or d.recipient=$1) and not exists(select 1 from community_blocks where viewer=$2 and hidden=p.user_id)
 order by p.id,d.created_ms desc,d.ordinal desc) recents order by created_ms desc,ordinal desc limit 100`,
    [me.id, uid],
  );
  return { me, threads: threads.map(({ avatar, ...thread }) => avatar ? { ...thread, avatar } : thread) };
}
export async function conversation(
  sql: SQL,
  uid: string,
  body: unknown,
  send: boolean,
  now: number,
) {
  const message = send
    ? z
        .strictObject({
          peer: z.uuid(),
          text: z.string().trim().min(1).max(1000),
          request: z.uuid(),
        })
        .parse(body)
    : null;
  const input = message ?? z.strictObject({ peer: z.uuid() }).parse(body);
  const [me] = await sql(
    "select public_id as id from gh_trial_profiles where user_id=$1",
    [uid],
  );
  const [peer] = await sql(
    `select id,nickname,avatar from (${activeProfiles}) p where id=$2 and id<>$1
 and not exists(select 1 from community_blocks where viewer=$3 and hidden=p.user_id) and (
 exists(select 1 from gh_trial_pets where published and adopter=p.id) or exists(select 1 from gh_trial_dm where (sender=$1 and recipient=$2) or (sender=$2 and recipient=$1)))`,
    [me?.id, input.peer, uid],
  );
  if (!peer || !me) deny(404, "MEMBER_UNAVAILABLE");
  if (message) {
    const prior = await sql(
      "select body,recipient from gh_trial_dm where sender=$1 and request_id=$2",
      [me.id, message.request],
    );
    if (
      prior[0] &&
      (prior[0].body !== message.text || prior[0].recipient !== peer.id)
    )
      deny(409, "REQUEST_CONFLICT");
    if (!prior.length) {
      const [used] = await sql(
        "select count(*)::int n from gh_trial_dm where sender=$1 and created_ms>$2",
        [me.id, now - 60000],
      );
      if (used.n >= 15) deny(429, "SLOW_DOWN");
      await sql(
        "insert into gh_trial_dm(id,sender,recipient,body,created_ms,request_id) values($1,$2,$3,$4,$5,$6)",
        [uuid(), me.id, peer.id, message.text, now, message.request],
      );
    }
  }
  await sql(
    "update gh_trial_dm set seen=true where recipient=$1 and sender=$2 and not seen",
    [me.id, peer.id],
  );
  const items = await sql(
    `select id,body,mine,time from (select id,body,sender=$1 as mine,created_ms::float8 as time,ordinal from gh_trial_dm where (sender=$1 and recipient=$2) or (recipient=$1 and sender=$2) order by created_ms desc,ordinal desc limit 100) page order by time,ordinal`,
    [me.id, peer.id],
  );
  const { avatar, ...identity } = peer;
  return { peer: avatar ? { ...identity, avatar } : identity, items };
}
