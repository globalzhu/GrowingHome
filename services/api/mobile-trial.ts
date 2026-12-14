import { resolve } from "node:path";
import { prepareCompact } from "./trial-rendition";
import { readFile } from "node:fs/promises";
import { publicationAudio, soundFile } from "./trial-sound";
import { selectedTrack } from "../../packages/contracts/trial-sound";
import { unitLiveAdmin } from "./unit-live";
import { requireCatalogSection } from "./staff-catalog-page";
import { trialCatalog } from "./trial-catalog";
import { activeProfiles, peopleHome } from "./trial-people";
import { visibleCommentCounts } from "./trial-comments";
import { uploadTrialMedia, requireTrialAssets } from "./trial-media";
import { randomBytes } from "node:crypto";
import type { Op } from "../../packages/contracts/registry";
import type { TrialContent } from "../../packages/contracts/mobile-trial";
import { publicationRevision, type TrialFeedSelection } from "./trial-feed-page";
import { deny, sha, uuid, type Context } from "./base";
import type { SQL } from "./db";

export const inviteDigest = (code: string) =>
  sha("mobile-invite:" + code.trim().toUpperCase());
export async function trialDesk(op: Op, c: Context, media: string) {
  if (op === "unitPetCreate" || op === "unitLiveRead" || op === "unitLiveSave" || op === "unitKeeperPublish") return unitLiveAdmin(op, c);
  if (
    op !== "trialDesk" &&
    op !== "trialEdit" &&
    op !== "trialVideoRemove" && op !== "trialVideoSave" &&
    op !== "trialInvite" &&
    op !== "trialDisable" &&
    op !== "trialMembers" &&
    op !== "trialSoundPreview" && op !== "trialMedia"
  )
    return;
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  if (op === "trialSoundPreview") {
    const name = c.params.id;
    const bytes = await readFile(soundFile(media, name)).catch(() => deny(404, "TRIAL_MEDIA"));
    return { data: bytes.toString("base64"), type: name.endsWith(".mp4") ? "video/mp4" : "audio/mp4" };
  }
  if (op === "trialMembers") {
    const q = String(c.query.q ?? "")
      .trim()
      .slice(0, 80);
    return {
      items: await c.sql(
        `select id,nickname from (${activeProfiles}) p where strpos(id,$1)>0 or strpos(nickname,$1)>0 order by nickname,id limit 60`,
        [q],
      ),
    };
  }
  if (op === "trialDisable") {
    const result = await c.sql(
      "update gh_trial_invites set disabled_ms=$1,remaining=0 where code_id=$2 and used_ms is null and disabled_ms is null returning digest",
      [c.now, c.params.id],
    );
    if (!result.length) deny(409, "TRIAL_STALE");
    return { ok: true };
  }
  if (op === "trialVideoRemove") {
    const rows = await c.sql("update gh_trial_videos set published=false,retired=true,clip='',poster='',sound=null,play_clip=null,revision=revision+1 where id=$1 and revision=$2 and not retired returning id", [c.params.id, c.body.revision]);
    if (!rows.length) deny(409,"TRIAL_STALE");
    return {ok:true};
  }
  if (op === "trialVideoSave") {
    const { petId, title, intro, clip, poster, published, revision } = c.body;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(c.params.id))
      deny(422, "INPUT");
    const format = c.body.format ?? "video";
    const pages = c.body.pages;
    if (format === "video" ? !clip : !!clip) deny(422, "INPUT");
    if (format === "album" && !pages?.length) deny(422, "INPUT");
    if (format === "live" && !c.body.liveNote) deny(422, "INPUT");
    const details = format === "album" ? {format, pages} : format === "live" ? {format, liveNote: c.body.liveNote} : {};
    await requireTrialAssets(media, [clip, poster, ...(format === "album" ? pages.map((p: {image: string}) => p.image) : [])]);
    if (
      !(await c.sql("select 1 from gh_trial_pets where id=$1", [petId])).length
    )
      deny(422, "GROUP_CLOSED");
    const previous = revision > 0 ? (await c.sql("select revision,sound from gh_trial_videos where id=$1 and not retired", [c.params.id]))[0] : null;
    if (revision > 0 && previous?.revision !== revision) deny(409,"TRIAL_STALE");
    const sound = c.body.sound ?? previous?.sound ?? {mode:"original"};
    const mix = await publicationAudio(media, format, clip, sound, published);
    if (mix) await prepareCompact(c.sql, resolve(media, "mobile-trial"), mix);
    const fields = [c.params.id, petId, title, intro, clip, poster, published, JSON.stringify(sound), mix];
    const rows =
      revision === 0
        ? await c.sql(
            "insert into gh_trial_videos(id,pet_id,title,intro,clip,poster,published,sound,play_clip,created_ms,details) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing returning id",
            [...fields, c.now, JSON.stringify(details)],
          )
        : await c.sql(
            "update gh_trial_videos set pet_id=$2,title=$3,intro=$4,clip=$5,poster=$6,published=$7,sound=$8,play_clip=$9,details=$11,revision=revision+1 where id=$1 and revision=$10 and not retired returning id",
            [...fields, revision, JSON.stringify(details)],
          );
    if (!rows.length) deny(409, "TRIAL_STALE");
    return { ok: true };
  }
  if (op === "trialMedia") {
    const result = await uploadTrialMedia(media, c.body.format, c.body.data);
    if (c.body.format === "mp4") await prepareCompact(c.sql, resolve(media, "mobile-trial"), result.name);
    return result;
  }
  if (op === "trialDesk") requireCatalogSection(c);
  if (op === "trialDesk" && c.query.section !== undefined) return trialCatalog(c);
  if (op === "trialDesk")
    return {
      videos: await c.sql(
        `select id,pet_id as "petId",title,intro,clip,poster,coalesce(details->>'format','video') as format,details->'pages' as pages,details->>'liveNote' as "liveNote",coalesce(sound, '{"mode":"original"}'::jsonb) as sound,play_clip as "playClip",published,revision from gh_trial_videos where not retired order by created_ms,id`,
      ),
      invites: await c.sql(
        `select code_id as id,suffix,expires_ms::float8 as expires,used_ms::float8 as used,
        case when used_ms is not null then '已用' when disabled_ms is not null then '已停用' when expires_ms<=$1 then '过期' else '未用' end as state
        from gh_trial_invites order by created_ms desc nulls last,code_id desc`,
        [c.now],
      ),
      items: await c.sql(
        "select id,species,revision,published,content,adoptable,adopter from gh_trial_pets order by sort_order",
      ),
    };
  if (op === "trialInvite") {
    const codes: string[] = [];
    const expires = c.now + c.body.hours * 3600000;
    for (let i = 0; i < c.body.count; i++) {
      const code = randomBytes(8).toString("hex").toUpperCase();
      await c.sql(
        "insert into gh_trial_invites(digest,expires_ms,remaining,code_id,suffix,created_ms) values($1,$2,1,$3,$4,$5)",
        [inviteDigest(code), expires, uuid(), code.slice(-6), c.now],
      );
      codes.push(code);
    }
    return { codes, expires };
  }
  const { content, revision, published } = c.body;
  await requireTrialAssets(media, [
    content.clip,
    ...content.pages.map((p: TrialContent["pages"][number]) => p.image),
  ]);
  if (
    c.body.adopter &&
    !(
      await c.sql(`select 1 from (${activeProfiles}) p where id=$1`, [
        c.body.adopter,
      ])
    ).length
  )
    deny(422, "MEMBER_UNAVAILABLE");
  const existing = (await c.sql("select revision,content,kit_id from gh_trial_pets where id=$1", [c.params.id]))[0];
  if (existing?.revision !== revision) deny(409,"TRIAL_STALE");
  if (existing.kit_id) {
    // Older editors omit members. Do not lose identities or enable demo actions on real units.
    content.members ??= existing.content.members;
    const [unit] = await c.sql("select data from gh_unit_kits where id=$1", [existing.kit_id]);
    if (content.binding !== "none" || content.members?.length !== unit.data.unit.count)
      deny(422, "UNIT_MEMBERS");
  } else if (content.members) deny(422, "UNIT_MEMBERS");
  if (!content.sound && existing.content.format === content.format && existing.content.sound) {
    content.sound = existing.content.sound;
  }
  const mix = await publicationAudio(media, content.format, content.clip, content.sound, published);
  if (mix) await prepareCompact(c.sql, resolve(media, "mobile-trial"), mix);
  const rows = await c.sql(
    "update gh_trial_pets set content=$1,play_clip=$8,published=$2,adoptable=coalesce($5,adoptable),adopter=case when $6 then $7 else adopter end,revision=revision+1 where id=$3 and revision=$4 returning id",
    [
      JSON.stringify(content),
      published,
      c.params.id,
      revision,
      c.body.adoptable ?? null,
      "adopter" in c.body,
      c.body.adopter ?? null,
      mix,
    ],
  );
  if (!rows.length) deny(409, "TRIAL_STALE");
  return { ok: true };
}

function capability(species: string, binding: TrialContent["binding"]) {
  if (
    binding === "feeder" &&
    ["剃刀龟", "东部锦龟", "孔雀鱼"].includes(species)
  )
    return "feed";
  if (binding === "lamp" && ["剃刀龟", "东部锦龟"].includes(species))
    return "light";
  return null;
}
export async function trialCards(sql: SQL, uid: string, page?: TrialFeedSelection) {
  const pets = await sql(
    `select p.id,p.species,p.content,p.play_clip,r.compact,p.adoptable,a.id as owner,a.nickname,
    case when a.avatar is not null and not exists(select 1 from community_blocks where viewer=$1 and hidden=a.user_id)
      then a.avatar end as avatar,
    (select adopted_ms::float8 from gh_trial_adoptions where pet_id=p.id and user_id=$1) adopted,
    (select count(*)::int from gh_trial_marks where pet_id=p.id and kind='heart') hearts,
    (select count(*)::int from gh_trial_marks where pet_id=p.id and kind='save') saves,
    array(select kind from gh_trial_marks where pet_id=p.id and user_id=$1) marks,
    f.user_id is not null as unit_follow
    from gh_trial_pets p left join gh_trial_renditions r on r.master=coalesce(p.play_clip,p.content->>'clip')
    left join (${activeProfiles}) a on a.id=p.adopter
    left join gh_trial_pet_units u on u.pet_id=p.id
    left join gh_unit_follows f on f.kit_id=u.kit_id and f.user_id=$1 where p.published
    ${page ? "and p.id=any($2::text[])" : ""} order by sort_order,p.id`,
    page ? [uid, [...new Set(page.rows.map((row) => row.pet))]] : [uid],
  );
  const videos = await sql(
    `select v.*, r.compact, (select count(*)::int from gh_trial_video_marks where video_id=v.id and kind='heart') hearts,
      (select count(*)::int from gh_trial_video_marks where video_id=v.id and kind='save') saves,
      array(select kind from gh_trial_video_marks where video_id=v.id and user_id=$1) marks
      from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id left join gh_trial_renditions r on r.master=coalesce(v.play_clip,v.clip) where v.published and p.published
      ${page ? "and v.id=any($2::text[])" : ""} order by v.created_ms,v.id`,
    page ? [uid, page.rows.filter((row) => row.section === 1).map((row) => row.id)] : [uid],
  );
  const groups = pets.map(
    ({
      id,
      species,
      content,
      play_clip,
      compact,
      hearts,
      saves,
      marks,
      unit_follow,
      adoptable,
      adopted,
      owner,
      nickname,
      avatar,
    }) => {
      const { binding, sound, ...fields } = content as TrialContent;
      return {
        id,
        species,
        ...fields,
        clip: play_clip ?? fields.clip,
        compactClip: fields.format === "video" ? compact ?? undefined : undefined,
        soundMode: sound?.mode ?? "original",
        audio: fields.format === "album" ? selectedTrack(sound) : undefined,
        portrait: fields.pages[0]?.image,
        adoption: owner || adopted !== null ? "已认养" : adoptable ? "可认养" : "暂不开放",
        adoptable,
        adoptedAt: adopted,
        owner: uid && owner ? { id: owner, nickname, ...(avatar && { avatar }) } : null,
        capability: capability(species, binding),
        hearts,
        saves,
        following: unit_follow || marks.includes("follow"),
        loved: marks.includes("heart"),
        saved: marks.includes("save"),
        age: fields.members?.length ? "同缸日常" : "内测素材",
        count: fields.members?.length ?? 1,
        days: 0,
        greeted: false,
      };
    },
  );
  const byId = new Map(groups.map((group) => [group.id, group]));
  const works = videos.map((v) => ({
    ...byId.get(v.pet_id),
    id: v.id,
    petId: v.pet_id,
    title: v.title,
    intro: v.intro,
    format: v.details?.format ?? "video",
    liveNote: v.details?.liveNote ?? byId.get(v.pet_id)?.liveNote,
    clip: v.play_clip ?? v.clip,
    compactClip: v.compact ?? undefined,
    soundMode: v.sound?.mode ?? "original",
    audio: v.details?.format === "album" ? selectedTrack(v.sound) : undefined,
    pages: v.details?.pages ?? [{ image: v.poster, text: v.title }],
    hearts: v.hearts,
    saves: v.saves,
    loved: v.marks.includes("heart"),
    saved: v.marks.includes("save"),
  }));
  const primaryIds = page && new Set(page.rows.filter((row) => row.section === 0).map((row) => row.id));
  const cards = [...(primaryIds ? groups.filter((g) => primaryIds.has(g.id)) : groups), ...works];
  if (!uid) return cards;
  const counts = await visibleCommentCounts(sql, uid, cards.filter(c => c.format !== "live").map(c => c.id));
  return cards.map(card => card.format === "live" ? card : { ...card, comments: counts.get(card.id) ?? 0 });
}
export async function trialHome(
  sql: SQL,
  uid: string,
  username: string,
  today: string,
  page?: TrialFeedSelection,
) {
  const revision = page?.publicationRevision ?? await publicationRevision(sql);
  const groups = await trialCards(sql, uid, page);
  const messages = uid
    ? await sql(
        `select id,body,created_ms::float8 as time,seen from gh_trial_messages
    where user_id=$1 order by created_ms desc,id limit 80`,
        [uid],
      )
    : [];
  return {
    username,
    today,
    publicationRevision: revision,
    ...(await peopleHome(sql, uid)),
    messages,
    groups,
    ...(page && { nextCursor: page.nextCursor, catalogMode: page.catalogMode }),
  };
}
export async function trialAction(
  sql: SQL,
  uid: string,
  group: string,
  kind: string,
  request: string | undefined,
  today: string,
  now: number,
) {
  const [work] = await sql(
    "select v.pet_id from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id where v.id=$1 and v.published and p.published for share of v",
    [group],
  );
  if (work && ["heart", "unheart", "save", "unsave"].includes(kind)) {
    const remove = kind.startsWith("un");
    await sql(
      remove
        ? "delete from gh_trial_video_marks where user_id=$1 and video_id=$2 and kind=$3"
        : "insert into gh_trial_video_marks(user_id,video_id,kind) values($1,$2,$3) on conflict do nothing",
      [uid, group, remove ? kind.slice(2) : kind],
    );
    return;
  }
  if (work) group = work.pet_id;
  const [pet] = await sql(
    "select species,content,adoptable from gh_trial_pets where id=$1 and published for update",
    [group],
  );
  if (!pet) deny(404, "GROUP_CLOSED");
  const { name, binding } = pet.content as TrialContent;
  // Never change the public keeper, equipment authorization, or independent follow mark.
  if (kind === "unadopt") {
    await sql("delete from gh_trial_adoptions where user_id=$1 and pet_id=$2", [uid, group]);
    return;
  }
  if (kind === "adopt") {
    if (!pet.adoptable) deny(409, "ADOPTION_CLOSED");
    const added = await sql(
      "insert into gh_trial_adoptions(user_id,pet_id,adopted_ms) values($1,$2,$3) on conflict do nothing returning pet_id",
      [uid, group, now],
    );
    if (added.length)
      await sql(
        "insert into gh_trial_messages(id,user_id,pet_id,body,created_ms) values($1,$2,$3,$4,$5)",
        [uuid(), uid, group, "已认养" + name + "，在「我的爱宠」看日常和直播。", now],
      );
    return;
  }
  if (kind === "feed" || kind === "light") {
    if (!request || capability(pet.species, binding) !== kind)
      deny(409, "DISABLED");
    const [already] = await sql(
      "select pet_id,action from gh_trial_messages where user_id=$1 and request_id=$2",
      [uid, request],
    );
    if (already) {
      if (already.pet_id !== group || already.action !== kind)
        deny(409, "REQUEST_CONFLICT");
      return;
    }
    const [used] = await sql(
      "select count(*)::int n from gh_trial_messages where user_id=$1 and pet_id=$2 and action=$3 and day=$4",
      [uid, group, kind, today],
    );
    if (used.n >= 1) deny(429, "QUOTA");
    // Trial bindings only produce inbox receipts. There is no gateway/worker dispatch here.
    await sql(
      "insert into gh_trial_messages(id,user_id,pet_id,body,created_ms,request_id,action,day) values($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        uuid(),
        uid,
        group,
        name +
          " · " +
          (kind === "feed" ? "喂食" : "灯光互动") +
          "演示回执（未执行硬件命令）",
        now,
        request,
        kind,
        today,
      ],
    );
    return;
  }
  await trialPetMark(sql, uid, group, name, kind, now);
}

// Both the regular feed and the authenticated live room resolve the published
// pet first. Only a freshly inserted follow produces a receipt and social event.
export async function trialPetMark(
  sql: SQL, uid: string, group: string, name: string, kind: string, now: number,
  unit?: { kit: string; title: string },
) {
  const remove = kind.startsWith("un");
  const mark = remove ? kind.slice(2) : kind;
  if (mark === "follow" && !unit)
    [unit] = await sql<{ kit: string; title: string }>(
      "select u.kit_id kit,t.title from gh_trial_pet_units u join gh_public_unit_titles t using(kit_id) where pet_id=$1",
      [group],
    );
  if (remove) {
    if (unit) await sql("delete from gh_unit_follows where user_id=$1 and kit_id=$2", [uid, unit.kit]);
    else await sql("delete from gh_trial_marks where user_id=$1 and pet_id=$2 and kind=$3", [uid, group, mark]);
    return;
  }
  const [inserted] = unit
    ? await sql<{ subscription: string }>(
        "insert into gh_unit_follows(user_id,kit_id) values($1,$2) on conflict do nothing returning subscription",
        [uid, unit.kit],
      )
    : await sql<{ subscription: null }>(
        "insert into gh_trial_marks values($1,$2,$3) on conflict do nothing returning null as subscription",
        [uid, group, mark],
      );
  if (mark === "follow" && inserted)
    await sql(
      "insert into gh_trial_messages(id,user_id,pet_id,body,created_ms) values($1,$2,$3,$4,$5)",
      [uuid(), uid, group, "已关注" + (unit?.title ?? name) + "，可以在朋友页找到它。", now],
    );
  return inserted?.subscription;
}
