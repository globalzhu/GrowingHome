import { deny, type Context } from "./base";
import { staffCatalogPage, staffSearch } from "./staff-catalog-page";

export async function trialCatalog(c: Context) {
  const section = c.query.section;
  const q = staffSearch(c.query.q);
  const pet = staffSearch(c.query.pet);
  const page = staffCatalogPage(c, "trial/" + section + "/" + pet, q);
  const rows = { items: [], videos: [], invites: [] };
  const after = [page.rank, page.id, q, page.size + 1];
  if (section === "pets") {
    const items = await c.sql(
      `select id,species,revision,published,content,adoptable,adopter,sort_order as rank
       from gh_trial_pets where ($1::bigint is null or (sort_order,id)>($1,$2))
       and ($3='' or strpos(lower(concat_ws(' ',id,species,content->>'name',content->>'members',content->>'title')),lower($3))>0)
       order by sort_order,id limit $4`,
      after,
    );
    return {
      ...rows,
      items: items.slice(0, page.size),
      next_cursor: page.next(items),
    };
  }
  if (section === "videos") {
    if (!pet) deny(422, "INVALID_QUERY");
    const videos = await c.sql(
      `select id,pet_id as "petId",title,intro,clip,poster,coalesce(details->>'format','video') as format,details->'pages' as pages,details->>'liveNote' as "liveNote",coalesce(sound, '{"mode":"original"}'::jsonb) as sound,play_clip as "playClip",published,revision,created_ms::float8 as rank
       from gh_trial_videos where not retired and pet_id=$5 and ($1::bigint is null or (created_ms,id)<($1,$2))
       and ($3='' or strpos(lower(concat_ws(' ',id,title,intro)),lower($3))>0)
       order by created_ms desc,id desc limit $4`,
      [...after, pet],
    );
    return {
      ...rows,
      videos: videos.slice(0, page.size).map(({ rank, ...video }) => video),
      next_cursor: page.next(videos),
    };
  }
  if (section === "invites") {
    const invites = await c.sql(
      `select code_id as id,suffix,expires_ms::float8 as expires,used_ms::float8 as used,
       case when used_ms is not null then '已用' when disabled_ms is not null then '已停用' when expires_ms<=$5 then '过期' else '未用' end as state,
       coalesce(created_ms,-1)::float8 as rank from gh_trial_invites
       where ($1::bigint is null or (coalesce(created_ms,-1),code_id)<($1,$2))
       and ($3='' or strpos(lower(coalesce(suffix,'')),lower($3))>0)
       order by coalesce(created_ms,-1) desc,code_id desc limit $4`,
      [...after, c.now],
    );
    return {
      ...rows,
      invites: invites.slice(0, page.size),
      next_cursor: page.next(invites),
    };
  }
  deny(422, "INVALID_QUERY");
}
