import { day, DAY, deny, one, ok, type Context } from "./base";
import { goal, validGrowthEvent } from "./growth";
import type { SQL, Row } from "./db";
import type { Op } from "../../packages/contracts/registry";

// All circle-owned identity lists respect either direction of a block.
const visible = `not exists(select 1 from hidden_authors h where
 (h.user_id=$2 and h.author=u.id) or (h.user_id=u.id and h.author=$2))`;
const preference = `coalesce(pref.visibility,case when u.settings->>'anonymous'='true' then 'anonymous' else 'named' end)`;
async function roster(sql: SQL, pet: string, user: string) {
  return sql(
    `select u.id,u.nickname,(u.id=$2) as mine,
   exists(select 1 from follows where owner_id=$2 and other_id=u.id) as following,
   exists(select 1 from follows where other_id=$2 and owner_id=u.id) as follows_me,
   period.started::float8 as joined_ms
   from adoptions a join users u on u.id=a.user_id
   left join adoption_periods period on period.certificate=a.certificate
   where a.pet=$1 and a.active and u.deletion_ms is null and not u.guest and ${visible}
   order by a.started desc,u.id`,
    [pet, user],
  );
}
async function leaderboard(
  sql: SQL,
  pet: string,
  viewer: string | null,
  week: string,
  now: number,
) {
  // Credit a claimed daily task to the resident involved when its threshold was met.
  // Old order references stay in bond history but cannot appear on the weekly board.
  const rows = await sql(
    `with contributions_this_week as (
    select e.user_id,e.pet,e.day,e.kind,e.was_family,e.ts,
      row_number() over(partition by e.user_id,e.day,e.kind order by e.ts,e.ref) as occurrence
    from bond_events e where e.day>=$3 and e.day<$4 and e.ts<=$5
    and exists(select 1 from adoptions a where a.pet=$1 and a.active and a.user_id=e.user_id)
    and ${validGrowthEvent("$5")}
  ), points as (
    select e.user_id,
      count(*) filter(where e.kind='visit')::int as visits,
      count(*) filter(where e.kind='treat')::int as treats,
      count(*) filter(where e.kind in ('pat','play','message','chat','snapshot','voice','diary'))::int as interactions,
      count(w.kind)::int as tasks
    from contributions_this_week e left join awards w
      on w.owner_id=e.user_id and w.day=e.day and w.kind=e.kind
      and e.occurrence=(case when e.kind='pat' then 10 else 1 end)
    where e.pet=$1 and e.was_family group by e.user_id
  )
  select ${preference} as visibility,
    case when ${preference}='named' then u.nickname else null end nickname,
    p.visits,p.treats,p.interactions,p.tasks,(visits+treats+interactions+tasks)::int as score
  from points p join users u on u.id=p.user_id
  left join circle_preferences pref on pref.user_id=u.id and pref.pet=$1
  where u.deletion_ms is null and not u.guest and ${visible} and ${preference}<>'off'
  order by score desc,visibility,nickname`,
    [pet, viewer, week, day(Date.parse(week + "T00:00:00Z") + 7 * DAY), now],
  );
  let rank = 0;
  return rows.map((r, i) => {
    if (i === 0 || r.score !== rows[i - 1].score) rank = i + 1;
    return r.visibility === "anonymous"
      ? { rank, nickname: null, score: r.score }
      : {
          rank,
          nickname: r.nickname,
          score: r.score,
          visits: r.visits,
          treats: r.treats,
          interactions: r.interactions,
          tasks: r.tasks,
        };
  });
}
async function announcement(sql: SQL, pet: string) {
  return (
    (
      await sql(
        "select body,actor,updated_ms::float8 as updated_ms from circle_announcements where pet=$1",
        [pet],
      )
    )[0] ?? null
  );
}
async function broadcast(sql: SQL, pet: string, ts: number) {
  await sql(
    `insert into event_outbox(channel,kind,detail,ts)
  select 'user:'||a.user_id,'family.changed',jsonb_build_object('pet',a.pet),$2
  from adoptions a join users u on u.id=a.user_id where a.active and a.pet=$1 and u.deletion_ms is null`,
    [pet, ts],
  );
}
function quietHours(pet: Row) {
  const { quiet_start: a = 0, quiet_end: b = 0 } = pet.policy;
  return Array.from({ length: 24 }, (_, h) => h).filter(
    (h) => a !== b && (a < b ? h >= a && h < b : h >= a || h < b),
  );
}
async function editableGoal(sql: SQL, pet: Row, now: number, next: boolean) {
  const info = await goal(sql, pet.id, now + (next ? 7 * DAY : 0));
  const today = Date.parse(day(now) + "T00:00:00Z");
  const start = Date.parse(info.week + "T00:00:00Z");
  // Count planned meals once per day or template entry. A snack, a
  // participant and a former order never increase this weekly ceiling.
  const fullDays = next ? 7 : Math.max(0, (start + 7 * DAY - today) / DAY - 1);
  const dates = Array.from({ length: fullDays }, (_, i) =>
    day((next ? start : today + DAY) + i * DAY),
  );
  const quiet = quietHours(pet);
  const budgets = await sql(
    `select d, t.id,
    (select count(*)::int from jsonb_array_elements(t.meals) m
       join feed_products f on f.id=m->>'product_id' and f.species=$3 and f.kind='meal'
       join feed_grants g on g.product_id=f.id and g.pet=$1 and g.allowed
       where not (split_part(m->>'time',':',1)::int=any($4::int[]))) meals
    from unnest($2::text[]) d left join lateral
      (select template_id from meal_bindings where pet=$1 and effective_day<=d order by effective_day desc limit 1) b on true
      left join meal_templates t on t.id=b.template_id`,
    [pet.id, dates, pet.species, quiet],
  );
  const allowed =
    pet.policy.allow_meal !== false &&
    !pet.policy.onboarding_hold &&
    pet.health !== "departed";
  let maxTreats = 0;
  if (allowed)
    for (const b of budgets)
      maxTreats += b.id ? b.meals : Number(!quiet.includes(18));
  if (allowed && !next) {
    const [todayBudget] = await sql(
      `select count(*)::int as meals from slots s
        join feeding_slot_access a on a.id=s.id and a.can_dispatch
        where s.pet=$1 and s.day=$2 and s.kind='meal' and s.due_ms>$3
        and not (((s.due_ms/3600000)%24)::int=any($4::int[]))
        and not exists(select 1 from jobs j where j.slot=s.id and j.state in ('served','refunded'))`,
      [pet.id, day(now), now, quiet],
    );
    maxTreats += todayBudget.meals;
  }
  return {
    ...info,
    locked: info.completed || info.count > 0,
    max_treats: maxTreats,
  };
}
export async function circle(op: Op, c: Context) {
  const {
    sql,
    params: { id },
    user,
    now,
    body,
  } = c;
  if (op === "circleFriends") {
    const accounts = await sql(
      `select u.id,u.nickname,
    coalesce((select json_agg(a.pet order by a.pet) from adoptions a where a.user_id=u.id and a.active
       and (u.garden_visible or exists(select 1 from adoptions mine where mine.user_id=$2 and mine.active and mine.pet=a.pet))),'[]'::json) pets
    from follows f join users u on u.id=f.other_id where f.owner_id=$1 and not u.guest and u.deletion_ms is null and ${visible}
    order by u.nickname,u.id`,
      [user!.id, user!.id],
    );
    return { items: accounts };
  }
  if (op === "setCircleGoal") {
    const p = await one(
      sql,
      "select id,policy,species,health from pets where id=$1",
      [id],
    );
    const current = await editableGoal(sql, p, now, false);
    const selected =
      body.week === current.week
        ? current
        : await editableGoal(sql, p, now, true);
    if (body.week !== selected.week) deny(422, "GOAL_WEEK_INVALID");
    if (selected.locked) deny(409, "GOAL_ALREADY_STARTED");
    if (body.kind === "treat" && body.target > selected.max_treats)
      deny(422, "GOAL_EXCEEDS_WELFARE_LIMIT", {
        max_treats: selected.max_treats,
      });
    const [saved] = await sql(
      `insert into family_goals(pet,week,kind,target,actor,updated_ms) values($1,$2,$3,$4,$5,$6)
       on conflict(pet,week) do update set kind=excluded.kind,target=excluded.target,actor=excluded.actor,updated_ms=excluded.updated_ms
       where family_goals.progress=0 returning pet`,
      [id, body.week, body.kind, body.target, c.staff!.actor, now],
    );
    if (!saved) deny(409, "GOAL_ALREADY_STARTED");
    if (body.week === current.week) await broadcast(sql, id, now);
    return ok;
  }
  if (op === "circleDesk") {
    const items: Row[] = [];
    for (const p of await sql(
      "select id,name,policy,species,health from pets order by name",
    )) {
      const weekly = await editableGoal(sql, p, now, false);
      const members = await one(
        sql,
        "select count(*)::int as n from adoptions a join users u on u.id=a.user_id where a.pet=$1 and a.active and u.deletion_ms is null",
        [p.id],
      );
      items.push({
        id: p.id,
        name: p.name,
        count: members.n,
        goal: weekly,
        next_goal: await editableGoal(sql, p, now, true),
        announcement: await announcement(sql, p.id),
        board: await leaderboard(sql, p.id, null, weekly.week, now),
      });
    }
    return { items };
  }
  if (op === "pinCircle" || op === "clearCircle") {
    await one(sql, "select id from pets where id=$1", [id]);
    if (op === "pinCircle")
      await sql(
        "insert into circle_announcements values($1,$2,$3,$4) on conflict(pet) do update set body=excluded.body,actor=excluded.actor,updated_ms=excluded.updated_ms",
        [id, body.body, c.staff!.actor, now],
      );
    else await sql("delete from circle_announcements where pet=$1", [id]);
    await broadcast(sql, id, now);
    return ok;
  }
  if (!["circle", "circlePrivacy", "circleLeaderboard"].includes(op)) return;
  const member = await one(
    sql,
    `select ${preference} as visibility from adoptions a join users u on u.id=a.user_id
   left join circle_preferences pref on pref.user_id=a.user_id and pref.pet=a.pet
   where a.pet=$1 and a.user_id=$2 and a.active and u.deletion_ms is null`,
    [id, user!.id],
  );
  if (op === "circlePrivacy") {
    await sql(
      "insert into circle_preferences values($1,$2,$3) on conflict(user_id,pet) do update set visibility=excluded.visibility",
      [user!.id, id, body.visibility],
    );
    await broadcast(sql, id, now);
    return ok;
  }
  const weekly = await goal(sql, id, now);
  if (op === "circleLeaderboard")
    return {
      week: weekly.week,
      visibility: member.visibility,
      items: await leaderboard(sql, id, user!.id, weekly.week, now),
    };
  const members = await roster(sql, id, user!.id);
  return {
    members,
    announcement: await announcement(sql, id),
    goal: {
      ...weekly,
      friends: members
        .filter((m) => m.following || m.follows_me)
        .map((m) => ({ id: m.id, nickname: m.nickname })),
    },
    welcomes: members
      .filter((m) => m.joined_ms != null && m.joined_ms >= now - 7 * DAY)
      .slice(0, 10)
      .map((m) => ({ nickname: m.nickname, joined_ms: m.joined_ms })),
  };
}
