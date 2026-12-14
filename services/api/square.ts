import type { Op } from "../../packages/contracts/registry";
import { type Context, one, deny, notice, ok, uuid, sign, equal } from "./base";
import type { SQL, Row } from "./db";
import { recordGrowth } from "./growth";
import { publishChat, textFlags } from "./room-chat";
import { mediaURL } from "./stream";
import {
  validPostReceipt,
  publicReceiptMedia,
  receiptAccess,
  receiptFrom,
} from "./product";
const allowedAttachment = `(c.receipt_id is null or ${validPostReceipt})`;

const notBlocked = (field: string, viewer: string) =>
  `not exists(select 1 from community_blocks b where b.viewer=${viewer} and b.hidden=${field})`;

// Fetch the resource in the viewer's scope before any interaction, including reports.
// Knowing a private group message's UUID confers no access.
async function visible(sql: SQL, user: string | null, id: string) {
  return one(
    sql,
    `select c.* from visible_contributions c where c.id=$1 and c.channel<>'trial_comment' and ${allowedAttachment}
    and ${notBlocked("c.owner_id", "$2")}
    and (c.channel<>'family' or exists(select 1 from adoptions a where a.user_id=$2 and a.pet=c.pet and active))
    and (c.parent is null or exists(select 1 from visible_contributions p where p.id=c.parent and (p.receipt_id is null or exists(select 1 from authorized_post_receipts a where a.post_id=p.id)) and ${notBlocked("p.owner_id", "$2")}))`,
    [id, user],
  );
}
async function publishedPost(c: Context, id: string) {
  const post = await visible(c.sql, c.user?.id ?? null, id);
  if (post.channel !== "post") deny(404, "NOT_FOUND");
  return post;
}

function choice(v: unknown) {
  if (v == null) return null;
  if (typeof v !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(v))
    deny(422, "INVALID_FILTER");
  return v;
}
function video(c: Context, id: string) {
  return c.env.mediaBase + "/post/" + encodeURIComponent(id) + ".mp4";
}
const identity =
  "coalesce(u.nickname,case c.official when 'keeper' then 'GrowingHome · Keeper' when 'vet' then 'GrowingHome · Vet' else 'GrowingHome' end)";
async function page(
  c: Context,
  channel: "post" | "comment" | "family" | "chat",
  parent?: string,
  petId?: string,
  exact?: string,
) {
  const { sql, query: q, user: u } = c,
    viewer = u?.id ?? null;
  const scope =
    channel === "post" && !exact ? (choice(q.scope) ?? "all") : "all";
  if (!["all", "official", "following", "mine"].includes(scope))
    deny(422, "INVALID_FILTER");
  if (!viewer && ["following", "mine"].includes(scope))
    deny(401, "LOGIN_REQUIRED");
  const cursor = q.cursor;
  if (
    cursor != null &&
    (typeof cursor !== "string" || !/^\d{1,16}\|[a-f0-9-]{36}$/.test(cursor))
  )
    deny(422, "INVALID_CURSOR");
  const [ms, cid] = String(cursor ?? "").split("|");
  const limit = channel === "family" || channel === "chat" ? 80 : 25;
  const rows = await sql(
    `select c.id,c.pet,p.zone,p.name as resident,p.health='departed' as departed,c.body,c.state,c.ts::float8 as ts,
      ${identity} as nickname,c.official,c.category,
      case when $1::text is not null and $1<>c.owner_id then c.owner_id end as author_id,
      coalesce(c.owner_id=$1,false) as mine,
      exists(select 1 from likes where owner_id=$1 and post=c.id) as liked,
      exists(select 1 from follows where owner_id=$1 and other_id=c.owner_id) as following,
      (select count(*)::int from likes l where l.post=c.id and ${notBlocked("l.owner_id", "$1")}) as likes,
      (select count(*)::int from visible_contributions m where m.parent=c.id and ${notBlocked("m.owner_id", "$1")}) as comments,
      case when c.photo_id is not null then 'photo' when c.receipt_id is not null then 'video' end as attachment
    from ${scope === "mine" ? "contributions" : "visible_contributions"} c join pets p on p.id=c.pet left join users u on u.id=c.owner_id
    where c.channel=$2 and ${allowedAttachment} and ${notBlocked("c.owner_id", "$1")}
      and ($3::text is null or c.parent=$3)
      and ($4::text is null or c.pet=$4) and ($5::text is null or p.zone=$5)
      and ($6::bigint is null or (c.ts,c.id)<($6::bigint,$7::text))
      and ($8::text is null or c.id=$8)
      and ($9::text='all' or ($9='official' and c.official is not null)
        or ($9='following' and exists(select 1 from follows where owner_id=$1 and other_id=c.owner_id))
        or ($9='mine' and c.owner_id=$1 and c.state<>'removed'))
    order by c.ts desc,c.id desc limit $10`,
    [
      viewer,
      channel,
      parent ?? null,
      petId ?? choice(q.pet),
      choice(q.zone),
      cursor == null ? null : ms,
      cid ?? "",
      exact ?? null,
      scope,
      limit + 1,
    ],
  );
  const items = rows.slice(0, limit).map((row): Row => ({
    ...row,
    video_url:
      row.attachment === "video" && row.state === "published"
        ? video(c, row.id)
        : null,
  }));
  const last = items.at(-1);
  return {
    items,
    next_cursor: rows.length > limit && last ? last.ts + "|" + last.id : null,
  };
}
async function familyChanged(c: Context, pet: string, author: string) {
  await c.sql(
    `insert into event_outbox(channel,kind,detail,ts)
    select 'user:'||a.user_id,'family.changed',jsonb_build_object('pet',a.pet),$2 from adoptions a
    where a.pet=$1 and a.active and ${notBlocked("$3", "a.user_id")}`,
    [pet, c.now, author],
  );
}
// Bind the preview to this staff session and moderation round. A preview from
// another operator or an earlier pending/published state cannot be reused.
function previewKey(c: Context, row: Row, expires: number) {
  return (
    expires +
    "." +
    sign(
      c.env.secret,
      JSON.stringify([
        "community-preview",
        c.staff!.token,
        row.id,
        row.state,
        row.photo_id,
        row.receipt_id,
        expires,
      ]),
    )
  );
}
async function review(c: Context, id: string, decision: string) {
  const { sql, now } = c;
  const r = await one(
    sql,
    `select c.* from contributions c where c.id=$1 and (c.state='pending' or
     (c.state='published' and exists(select 1 from reports where post=c.id)))`,
    [id],
  );
  if (decision === "published" && r.receipt_id)
    await one(
      sql,
      `select c.id from contributions c where c.id=$1 and ${validPostReceipt}`,
      [id],
    );
  if (decision === "published" && (r.photo_id || r.receipt_id)) {
    const key = c.body.preview_key ?? "",
      expires = Number(key.split(".")[0]);
    if (
      !Number.isSafeInteger(expires) ||
      expires <= now ||
      !equal(key, previewKey(c, r, expires))
    )
      deny(409, "PREVIEW_REQUIRED");
  }
  if (decision === "published" && r.parent) await publishedPost(c, r.parent);
  if (decision === "published" && r.owner_id) {
    await one(
      sql,
      "select id from users where id=$1 and deletion_ms is null and not guest",
      [r.owner_id],
    );
  }
  await sql("update contributions set state=$1 where id=$2", [decision, id]);
  if (r.channel === "chat")
    await publishChat(sql, { ...r, state: decision }, now);
  else if (decision === "published" && r.owner_id && r.pet)
    await recordGrowth(sql, r.owner_id, r.pet, "message", now, id);
  if (r.channel === "family") await familyChanged(c, r.pet, r.owner_id);
  await sql("delete from reports where post=$1", [id]);
  if (r.owner_id)
    await notice(sql, r.owner_id, "moderation." + decision, id, now);
  return ok;
}
export async function social(op: Op, c: Context) {
  const {
    sql,
    user: u,
    params: { id },
    now,
    body: b,
  } = c;
  const family = () =>
    one(
      sql,
      "select pet from adoptions where active and user_id=$1 and pet=$2",
      [u!.id, id],
    );
  switch (op) {
    case "feed":
    case "memberFeed":
      return page(c, "post");
    case "comments":
    case "memberComments":
      await publishedPost(c, id);
      return page(c, "comment", id);
    case "publicPost": {
      const found = (await page(c, "post", undefined, undefined, id)).items[0];
      if (!found) deny(404, "NOT_FOUND");
      return found;
    }
    case "postImage":
      return one(
        sql,
        `select s.image as png_base64 from visible_contributions c join snapshots s on s.id=c.photo_id
        where c.id=$1 and c.channel='post' and c.owner_id=s.user_id and c.pet=s.pet`,
        [id],
      );
    case "familyMessages":
      await family();
      return page(c, "family", undefined, id);
    case "chat":
      return page(
        c,
        "chat",
        undefined,
        (await one(sql, "select id from pets where habitat=$1", [id])).id,
      );
    case "post":
    case "comment":
    case "familyMessage": {
      if (op === "familyMessage") await family();
      const parent = op === "comment" ? await publishedPost(c, id) : null;
      const pet = parent?.pet ?? b.pet ?? id;
      const channel =
        op === "post" ? "post" : op === "comment" ? "comment" : "family";
      await one(sql, "select id from pets where id=$1", [pet]);
      if (b.photo_id)
        await one(
          sql,
          "select id from snapshots where id=$1 and user_id=$2 and pet=$3",
          [b.photo_id, u!.id, pet],
        );
      if (b.receipt_id)
        await one(
          sql,
          `select r.id from ${receiptFrom} where r.id=$1 and j.pet=$2
           and ${receiptAccess("$3", "$4")} and ${publicReceiptMedia}
           and r.kind='video' and r.media->>'landscape' ~ '^[a-zA-Z0-9-]+[.]mp4$'`,
          [b.receipt_id, pet, u!.id, now],
        );
      const state =
        channel === "family" && !textFlags(b.body).length
          ? "published"
          : "pending";
      const row = await one(
        sql,
        `insert into contributions(id,owner_id,pet,channel,parent,body,state,ts,photo_id,receipt_id)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id,state`,
        [
          uuid(),
          u!.id,
          pet,
          channel,
          parent?.id ?? null,
          b.body,
          state,
          now,
          b.photo_id ?? null,
          b.receipt_id ?? null,
        ],
      );
      if (state === "published") {
        await recordGrowth(sql, u!.id, pet, "message", now, row.id);
        await familyChanged(c, pet, u!.id);
      }
      return row;
    }
    case "removePost": {
      await one(
        sql,
        `update contributions set state='removed',body='[removed]',photo_id=null,receipt_id=null
        where id=$1 and owner_id=$2 and channel in ('comment','post') and state<>'removed' returning id`,
        [id, u!.id],
      );
      await sql("delete from reports where post=$1", [id]);
      return ok;
    }
    case "like":
    case "unlike":
      await publishedPost(c, id);
      await sql(
        op === "like"
          ? "insert into likes values($1,$2) on conflict do nothing"
          : "delete from likes where owner_id=$1 and post=$2",
        [u!.id, id],
      );
      return ok;
    case "gardenPrivacy":
      return { visible: u!.garden_visible };
    case "setGardenPrivacy":
      return one(
        sql,
        "update users set garden_visible=$1 where id=$2 returning garden_visible as visible",
        [b.visible, u!.id],
      );
    case "userGarden":
    case "followUser": {
      if (id === u!.id) deny(422, "SELF_FOLLOW");
      const person = await one(
        sql,
        `select nickname,garden_visible,exists(select 1 from follows where owner_id=$2 and other_id=$1) as following
        from users where id=$1 and not guest and deletion_ms is null and ${notBlocked("$1", "$2")}`,
        [id, u!.id],
      );
      if (op === "followUser") {
        await sql("insert into follows values($1,$2) on conflict do nothing", [
          u!.id,
          id,
        ]);
        return ok;
      }
      return {
        nickname: person.nickname,
        following: person.following,
        items: person.garden_visible
          ? await sql(
              "select p.id,p.name from adoptions a join pets p on p.id=a.pet where a.user_id=$1 and active order by p.id",
              [id],
            )
          : [],
      };
    }
    case "unfollowUser":
      await sql("delete from follows where owner_id=$1 and other_id=$2", [
        u!.id,
        id,
      ]);
      return ok;
    case "hideAuthor":
    case "report": {
      const target = await visible(
        sql,
        u!.id,
        op === "report" ? b.post_id : id,
      );
      if (op === "report") {
        if (
          !(
            await sql("select 1 from reports where post=$1 and owner_id=$2", [
              target.id,
              u!.id,
            ])
          ).length
        )
          await sql("insert into reports values($1,$2,$3,$4,$5)", [
            uuid(),
            u!.id,
            target.id,
            b.reason,
            now,
          ]);
      } else {
        if (!target.owner_id || target.owner_id === u!.id)
          deny(409, "CANNOT_BLOCK_SELF");
        await sql(
          "insert into hidden_authors values($1,$2) on conflict do nothing",
          [u!.id, target.owner_id],
        );
        await sql(
          "delete from follows where (owner_id=$1 and other_id=$2) or (owner_id=$2 and other_id=$1)",
          [u!.id, target.owner_id],
        );
      }
      return ok;
    }
    case "officialPosts":
      return {
        items: await sql(
          "select p.id,p.name,coalesce((select json_agg(json_build_object('id',c.id,'body',c.body,'official',c.official,'category',c.category) order by ts desc) from visible_contributions c where pet=p.id and official is not null),'[]'::json) as posts from pets p order by p.id",
        ),
      };
    case "officialPost":
      await one(sql, "select id from pets where id=$1", [b.pet]);
      if (textFlags(b.body).length) deny(422, "REVIEW_OFFICIAL_TEXT");
      return one(
        sql,
        `insert into contributions(id,pet,channel,body,state,ts,official,category)
        values($1,$2,'post',$3,'published',$4,$5,$6) returning id,state`,
        [uuid(), b.pet, b.body, now, c.staff!.actor, b.category],
      );
    case "withdrawOfficial":
      await one(
        sql,
        `update contributions set state='removed' where id=$1 and official is not null and state='published' and ($2 in ('admin','operations') or official=$2) returning id`,
        [id, c.staff!.actor],
      );
      return ok;
    case "moderation": {
      const rows = await sql(
        `select c.id,case when w.id is null then c.channel else 'comment' end as channel,
        case when w.id is null then c.pet else '懒阳窝 · ' || coalesce(v.title,p.content->>'title','已下架作品') end as pet,
        c.body,c.state,c.ts,c.owner_id,c.official,coalesce(a.nickname,${identity}) as nickname,
        case when c.photo_id is not null then 'photo' when c.receipt_id is not null then 'video' end as attachment,
        (select json_agg(reason) from reports where post=c.id) as reports,
        (select until_ms::float8 from community_mutes where user_id=c.owner_id and until_ms>$1) as muted_until
        from contributions c left join users u on u.id=c.owner_id
        left join gh_trial_comments w on w.id=c.id
        left join gh_trial_videos v on v.id=w.work_id
        left join gh_trial_pets p on p.id=w.work_id
        left join gh_trial_profiles a on a.user_id=w.user_id where
        (c.state='pending' or (c.state='published' and exists(select 1 from reports where post=c.id)))
        and (c.parent is null or exists(select 1 from visible_contributions where id=c.parent))
        order by c.ts,c.id limit 100`,
        [now],
      );
      return { items: rows.map((r) => ({ ...r, flags: textFlags(r.body) })) };
    }
    case "reviewAttachment": {
      const r = await one(
        sql,
        `select c.id,c.state,c.photo_id,c.receipt_id,s.image,r.media->>'landscape' as file from contributions c left join snapshots s on s.id=c.photo_id
        left join receipts r on r.id=c.receipt_id where c.id=$1 and ${allowedAttachment} and (c.state='pending' or
          (c.state='published' and exists(select 1 from reports where post=c.id)))`,
        [id],
      );
      const preview_key = previewKey(c, r, now + 600000);
      if (r.image) return { preview_key, png_base64: r.image };
      if (r.file)
        return { preview_key, video_url: mediaURL(c.env, now, r.file, 120000) };
      deny(404, "NOT_FOUND");
    }
    case "moderate":
      return review(c, id, b.decision);
    case "activeMutes":
      return {
        items: await sql(
          `select u.id,u.nickname,m.until_ms::float8 as until_ms,m.reason from community_mutes m join users u on u.id=m.user_id where m.until_ms>$1 order by m.until_ms`,
          [now],
        ),
      };
    case "muteMember":
      await one(
        sql,
        "select id from users where id=$1 and not guest and deletion_ms is null",
        [id],
      );
      await sql(
        `insert into community_mutes values($1,$2,$3,$4,$5) on conflict(user_id) do update set until_ms=excluded.until_ms,reason=excluded.reason,actor=excluded.actor,created_ms=excluded.created_ms`,
        [id, now + b.hours * 3600000, b.reason, c.staff!.actor, now],
      );
      await notice(
        sql,
        id,
        "community.muted",
        String(now + b.hours * 3600000),
        now,
      );
      return ok;
    case "unmuteMember":
      await one(
        sql,
        "delete from community_mutes where user_id=$1 returning user_id",
        [id],
      );
      await notice(sql, id, "community.unmuted", id, now);
      return ok;
  }
}
