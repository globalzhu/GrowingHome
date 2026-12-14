import { z } from "zod";
import { trialInteraction } from "../../packages/contracts/mobile-trial";
import { deny, uuid } from "./base";
import type { SQL } from "./db";
import { textFlags } from "./room-chat";
import { activeProfiles } from "./trial-people";

const group = trialInteraction.shape.group;
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const message = z
  .string()
  .trim()
  .normalize()
  .min(1)
  .max(2048)
  .regex(/^[\p{L}\p{N}\p{M}\p{P}\p{S} \u200d]+$/u)
  .refine((s) =>
    /[\p{L}\p{N}\p{P}\p{S}]/u.test(
      s.replace(/\p{Default_Ignorable_Code_Point}/gu, ""),
    ),
  )
  .refine((s) => Array.from(graphemes.segment(s)).length <= 200);
const create = z.strictObject({ group, text: message, request: z.uuid() });
const target = z.strictObject({ group, id: z.uuid() });
const report = target.extend({
  reason: z.enum(["广告或诈骗", "人身攻击", "泄露隐私", "其他不当内容"]),
});
const read = z.strictObject({
  group,
  before: z
    .string()
    .regex(/^[1-9]\d{0,17}$/)
    .optional(),
});

// Feed counts and the sheet have identical visibility, including pending comments
// (only the author can see them) and comments reported by this viewer.
const visible = `from gh_trial_comments w
  join contributions c on c.id=w.id and c.channel='trial_comment'
  join (${activeProfiles}) p on p.user_id=c.owner_id
  where (c.state='published' or (c.state='pending' and c.owner_id=$1))
  and not exists(select 1 from community_blocks b where b.viewer=$1 and b.hidden=c.owner_id)
  and not exists(select 1 from reports r where r.post=c.id and r.owner_id=$1)`;

export async function visibleCommentCounts(
  sql: SQL,
  uid: string,
  groups: string[],
) {
  if (!groups.length) return new Map<string, number>();
  const totals = await sql<{ work_id: string; n: number }>(
    `select w.work_id,count(*)::int n ${visible} and w.work_id=any($2::text[]) group by w.work_id`,
    [uid, groups],
  );
  return new Map(totals.map((row) => [row.work_id, row.n]));
}

async function add(
  sql: SQL,
  uid: string,
  now: number,
  input: z.infer<typeof create>,
) {
  const [prior] = await sql(
    `select w.work_id,c.body,c.state from gh_trial_comments w join contributions c on c.id=w.id
     where w.user_id=$1 and w.request_id=$2`,
    [uid, input.request],
  );
  if (prior) {
    if (
      prior.work_id !== input.group ||
      prior.body !== input.text ||
      !["published", "pending"].includes(prior.state)
    )
      deny(409, "REQUEST_CONFLICT");
    return;
  }
  if (
    (
      await sql(
        "select 1 from community_mutes where user_id=$1 and until_ms>$2",
        [uid, now],
      )
    ).length
  )
    deny(403, "MUTED");
  const [recent] = await sql(
    `select count(*)::int n, bool_or(ts>$3 or (body=$4 and ts>$5)) as repeat
      from contributions where channel='trial_comment' and owner_id=$1 and ts>$2`,
    [uid, now - 60000, now - 1500, input.text, now - 10000],
  );
  if (recent.n >= 10 || recent.repeat) deny(429, "SLOW_DOWN");
  const state = textFlags(
    input.text.replace(/\p{Default_Ignorable_Code_Point}/gu, ""),
  ).length
    ? "pending"
    : "published";
  const id = uuid();
  await sql(
    `insert into contributions(id,owner_id,channel,body,state,ts) values($1,$2,'trial_comment',$3,$4,$5)`,
    [id, uid, input.text, state, now],
  );
  await sql(
    "insert into gh_trial_comments(id,work_id,user_id,request_id) values($1,$2,$3,$4)",
    [id, input.group, uid, input.request],
  );
}

export async function trialComments(
  sql: SQL,
  uid: string,
  now: number,
  route: string,
  payload: unknown,
) {
  const work = z.object({ group }).parse(payload).group;
  const open = await sql(
    `select 1 from gh_trial_pets where id=$1 and published and content->>'format' in ('album','video')
     union all select 1 from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id
     where v.id=$1 and v.published and not v.retired and p.published
       and coalesce(v.details->>'format','video') in ('album','video')`,
    [work],
  );
  if (!open.length) deny(404, "GROUP_CLOSED");
  let before: string | undefined;
  if (route === "POST /comments") {
    await add(sql, uid, now, create.parse(payload));
  } else if (route === "POST /comments/delete") {
    const { id } = target.parse(payload);
    const rows = await sql(
      `update contributions c set state='removed', body='[removed]' from gh_trial_comments w
       where w.id=c.id and w.work_id=$1 and c.id=$2 and c.owner_id=$3 and c.channel='trial_comment' returning c.id`,
      [work, id, uid],
    );
    if (!rows.length) deny(404, "COMMENT_UNAVAILABLE");
    await sql("delete from reports where post=$1", [id]);
  } else if (route === "POST /comments/report") {
    const { id, reason } = report.parse(payload);
    const [other] = await sql(
      `select c.id ${visible} and w.work_id=$2 and c.id=$3 and c.owner_id<>$1`,
      [uid, work, id],
    );
    if (!other) deny(404, "COMMENT_UNAVAILABLE");
    const [recent] = await sql(
      "select count(*)::int n from reports where owner_id=$1 and ts>$2",
      [uid, now - 60000],
    );
    if (recent.n >= 10) deny(429, "SLOW_DOWN");
    await sql(
      "insert into reports(id,owner_id,post,reason,ts) values($1,$2,$3,$4,$5)",
      [uuid(), uid, id, reason, now],
    );
  } else {
    before = read.parse(payload).before;
  }

  const rows = await sql(
    `select c.id,c.body,c.ts::float8 as time,c.owner_id=$1 as mine,c.state='pending' as pending,
       p.nickname,p.avatar,(select username from gh_app_accounts where user_id=c.owner_id) as username,
       w.ordinal::text as cursor ${visible}
       and w.work_id=$2 and ($3::bigint is null or w.ordinal<$3::bigint)
       order by w.ordinal desc limit 31`,
    [uid, work, before ?? null],
  );
  const total = (await visibleCommentCounts(sql, uid, [work])).get(work) ?? 0;
  const items = rows
    .slice(0, 30)
    .map(({ id, body, time, mine, pending, nickname, avatar, username }) => {
      const normalized = nickname
        .normalize("NFKC")
        .replace(/\p{Default_Ignorable_Code_Point}/gu, "");
      const privateName =
        textFlags(normalized).length ||
        normalized.toLowerCase().includes(username.toLowerCase());
      return {
        id,
        body,
        time,
        mine,
        pending,
        nickname: privateName ? "陪伴者" : nickname,
        ...(avatar && !privateName && { avatar }),
      };
    });
  return {
    items,
    total,
    nextCursor: rows.length > 30 ? rows[29].cursor : undefined,
  };
}
