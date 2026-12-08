import { type SQL, type Row } from "./db";
import {
  day,
  DAY,
  deny,
  one,
  notice,
  ok,
  sha,
  uuid,
  type Context,
} from "./base";
import type { Op } from "../../packages/contracts/registry";
import { openChest, inventory } from "./rewards";
import { recordCelebration, witnessedAt } from "./celebrations";
const points = {
  visit: 2,
  pat: 1,
  treat: 10,
  diary: 2,
  snapshot: 2,
  chat: 2,
  message: 2,
  play: 3,
  voice: 3,
};
type Action = keyof typeof points;
const thresholds = [0, 10, 30, 60, 100, 150, 220, 320, 450, 600];
const level = (n: number) => thresholds.filter((x) => x <= n).length;
// Local product threshold until the guardian level is set by operations.
export const guardianEligible = (points: number) => level(points) >= 5;
const monday = (now: number) =>
  Date.parse(day(now) + "T00:00:00Z") -
  ((new Date(now).getUTCDay() + 6) % 7) * DAY;
export const keeper = (total: number) =>
  [0, 25, 100, 300, 750].filter((n) => n <= total).length;
export async function badge(sql: SQL, user: string, kind: string, now: number) {
  if (kind === "wish_fulfilled") return;
  const earned = await sql(
    `insert into growth_badges(user_id,kind,ts,target_at_unlock)
      select $1,id,$3,target from achievement_definitions where id=$2 and enabled
      on conflict do nothing returning kind`,
    [user, kind, now],
  );
  if (earned.length) await notice(sql, user, "badge.earned", kind, now);
}
export async function goal(sql: SQL, pet: string, now: number) {
  const week = day(monday(now));
  const [g] = await sql(
    `select g.kind,g.target,g.progress,exists(select 1 from family_wins where pet=$1 and week=$2) as completed
       from (values(1)) singleton(n) left join family_goals g on g.pet=$1 and g.week=$2`,
    [pet, week],
  );
  return {
    week,
    kind: g.kind ?? "pat",
    target: g.target ?? 10000,
    count: g.progress ?? 0,
    completed: g.completed,
  };
}
async function contribute(
  sql: SQL,
  pet: string,
  user: string,
  kind: "pat" | "treat",
  source: string,
  now: number,
) {
  const week = day(monday(now));
  if (kind === "treat") {
    // All witnesses share a single unit of progress for the execution.
    const [credit] = await sql(
      `with accepted as (
        insert into family_goal_jobs(job,pet,week)
        select j.id,g.pet,g.week from family_goals g
          join jobs j on j.pet=g.pet and j.state='served' and j.served_ms>=$5 and j.served_ms<$6
          join meal_witnesses w on w.slot=j.slot and w.user_id=$3 and w.joined_ms<=j.served_ms
          join ledger l on l.job=j.id and l.kind='served' and l.units=1
        where g.pet=$1 and g.week=$2 and g.kind='treat' and j.id=$4
          and j.served_ms>=g.updated_ms and j.served_ms<=$7
        on conflict(job) do nothing returning pet,week
      ) update family_goals g set progress=g.progress+1 from accepted a
        where g.pet=a.pet and g.week=a.week returning g.progress`,
      [pet, week, user, source, monday(now), monday(now) + 7 * DAY, now],
    );
    if (!credit) return;
  }
  const [win] = await sql(
    `insert into family_wins(pet,week,ts)
       select pet,week,$3 from family_goals where pet=$1 and week=$2 and kind=$4 and progress>=target
       on conflict do nothing returning pet`,
    [pet, week, now, kind],
  );
  if (!win) return;
  for (const f of await sql(
    "select a.user_id from adoptions a join users u on u.id=a.user_id where a.active and a.pet=$1 and not u.guest and u.deletion_ms is null",
    [pet],
  )) {
    await badge(
      sql,
      f.user_id,
      kind === "pat" ? "team_pats" : "team_treats",
      now,
    );
  }
}
export async function recordGrowth(
  sql: SQL,
  user: string,
  pet: string,
  kind: Action,
  now: number,
  ref?: string,
) {
  const recordedAt = now;
  if (kind === "treat") {
    if (!ref) return;
    const served = await witnessedAt(sql, user, pet, ref, now);
    if (served == null) return;
    now = served;
  }
  const d = day(now),
    source = ref ?? (kind === "diary" ? pet + ":" + d : uuid());
  const [previous] = await sql(
    "select points from bonds where user_id=$1 and pet=$2",
    [user, pet],
  );
  const old = previous?.points ?? 0;
  const [e] = await sql(
    "insert into bond_events values($1,$2,$3,$4,$5,$6,$7,exists(select 1 from adoptions where user_id=$1 and pet=$2 and active)) on conflict do nothing returning points,was_family",
    [user, pet, kind, source, points[kind], d, now],
  );
  if (!e) return;
  await sql("insert into activity values($1,$2,$3) on conflict do nothing", [
    user,
    d,
    kind,
  ]);
  if (level(old + e.points) > level(old))
    await notice(sql, user, "bond.level", pet, now);
  if (kind === "treat") await badge(sql, user, "first_treat", now);
  if (
    ["visit", "pat", "treat"].includes(kind) &&
    new Date(now).getUTCHours() < 5
  )
    await badge(sql, user, "night_owl", now);
  if (
    kind === "visit" &&
    (
      await sql(
        "select count(*)::int n from bond_events where user_id=$1 and kind='visit'",
        [user],
      )
    )[0].n >= 1200
  )
    await badge(sql, user, "ten_hours", now);
  if (e.was_family && (kind === "pat" || kind === "treat"))
    await contribute(sql, pet, user, kind, source, now);
  if (kind === "snapshot" || ["visit", "pat", "treat"].includes(kind))
    await awardActivityGoal(
      sql,
      user,
      kind === "snapshot" ? "snapshot_collection" : "care_days",
      now,
      recordedAt,
    );
  const completedToday = await completeQuestDay(sql, user, kind, now);
  await recordCelebration(
    sql,
    user,
    pet,
    kind,
    source,
    recordedAt,
    e.points,
    level(old),
    level(old + e.points),
    completedToday,
  );
  await sql(
    "insert into event_outbox(channel,kind,detail,ts) values($1,'growth.changed',$2,$3)",
    ["user:" + user, JSON.stringify({ pet, kind }), now],
  );
}
const targets = { visit: 1, pat: 10, diary: 1, snapshot: 1, chat: 1 };
export function rotation(user: string, d: string) {
  return (Object.keys(targets) as (keyof typeof targets)[])
    .sort((a, b) =>
      sha(user + ":" + d + ":" + a).localeCompare(
        sha(user + ":" + d + ":" + b),
      ),
    )
    .slice(0, 3);
}
// Earned badges and lifetime bonds are permanent. Unfinished goals and
// rankings count only meal events whose witness and portion still match.
export function validGrowthEvent(asOf: "$2" | "$4" | "$5") {
  return `(e.kind<>'treat' or exists(
      select 1 from jobs j join slots s on s.id=j.slot and s.pet=j.pet and s.kind='meal'
      join meal_witnesses w on w.slot=s.id and w.user_id=e.user_id and w.joined_ms<=j.served_ms
      join ledger l on l.job=j.id and l.kind='served' and l.units=1 and l.ts<=${asOf}
      where j.id=e.ref and j.pet=e.pet and j.state='served' and j.served_ms=e.ts))`;
}
// Keep the same event ledger for operational threshold changes and live earnings.
export async function awardActivityGoal(
  sql: SQL,
  user: string | null,
  kind: string,
  now: number,
  recordedAt = now,
) {
  if (kind !== "care_days" && kind !== "snapshot_collection") return;
  const metric = kind === "care_days" ? "count(distinct e.day)" : "count(*)";
  const condition =
    kind === "care_days"
      ? `e.kind in ('visit','pat','treat') and ${validGrowthEvent("$4")}`
      : "e.kind='snapshot'";
  const earned = await sql(
    `insert into growth_badges(user_id,kind,ts,target_at_unlock)
      select u.id,d.id,$3,d.target from achievement_definitions d
      join users u on u.deletion_ms is null and ($1::text is null or u.id=$1)
      where d.id=$2 and d.enabled
        and not exists(select 1 from growth_badges b where b.user_id=u.id and b.kind=d.id)
        and (select ${metric} from bond_events e where e.user_id=u.id and e.ts<=$4 and ${condition})>=d.target
      on conflict do nothing returning user_id`,
    [user, kind, now, recordedAt],
  );
  for (const row of earned)
    await notice(sql, row.user_id, "badge.earned", kind, now);
  return earned.length;
}

export async function questProgress(sql: SQL, user: string, d: string) {
  const selected = rotation(user, d);
  // Each lookup stops at its threshold, even on days with thousands of taps.
  const counts = await sql(
    `select q.kind,(select count(*)::int from (
       select 1 from bond_events e where e.user_id=$1 and e.day=$2 and e.kind=q.kind
       limit (case when q.kind='pat' then 10 else 1 end)
     ) counted) as n from unnest($3::text[]) q(kind)`,
    [user, d, selected],
  );
  return selected.map((id) => ({
    id,
    count: counts.find((c) => c.kind === id)?.n ?? 0,
    target: targets[id],
  }));
}
async function completeQuestDay(
  sql: SQL,
  user: string,
  kind: Action,
  now: number,
) {
  if (!Object.hasOwn(targets, kind)) return false;
  const d = day(now);
  if (!rotation(user, d).some((id) => id === kind)) return false;
  if (
    (
      await sql("select 1 from growth_quest_days where user_id=$1 and day=$2", [
        user,
        d,
      ])
    ).length
  )
    return false;
  const progress = await questProgress(sql, user, d);
  if (!progress.every((q) => q.count === q.target)) return false;
  const [first] = await sql(
    "insert into growth_quest_days(user_id,day,completed_ms) values($1,$2,$3) on conflict do nothing returning day",
    [user, d, now],
  );
  if (!first) return false;
  await badge(sql, user, "all_quests", now);
  return true;
}
async function quests(sql: SQL, user: string, d: string) {
  const progress = await questProgress(sql, user, d);
  const awards = await sql(
    "select kind from awards where owner_id=$1 and day=$2",
    [user, d],
  );
  return progress.map((q) => ({
    ...q,
    claimed: awards.some((a) => a.kind === q.id),
  }));
}
async function hearts(sql: SQL, user: string) {
  return Number(
    (
      await sql(
        "select (select coalesce(sum(points),0) from awards where owner_id=$1)+(select coalesce(sum(hearts),0) from chest_rewards where owner_id=$1)-(select coalesce(sum(cost),0) from heart_purchases where user_id=$1) as total",
        [user],
      )
    )[0].total,
  );
}
const catalog = [
  ["sticker", "star", 2, 0],
  ["sticker", "flower", 2, 0],
  ["frame", "lavender", 3, 0],
  ["frame", "honey", 3, 0],
  ["avatar_frame", "mint", 3, 2],
  ["avatar_frame", "coral", 4, 4],
  ["certificate", "meadow", 4, 3],
  ["certificate", "gold", 6, 5],
] as const;
export async function shop(sql: SQL, user: string) {
  const rewards = await inventory(sql, user),
    purchases = await sql("select sku from heart_purchases where user_id=$1", [
      user,
    ]),
    chosen = await sql(
      "select kind,value from member_cosmetics where user_id=$1",
      [user],
    );
  const tier = keeper(
    Number(
      (
        await sql(
          "select coalesce(sum(points),0) n from bonds where user_id=$1",
          [user],
        )
      )[0].n,
    ),
  );
  return catalog.map(([kind, value, cost, unlock]) => {
    const sku = kind + "." + value;
    return {
      sku,
      kind,
      value,
      cost,
      owned:
        (unlock !== 0 && tier >= unlock) ||
        purchases.some((r) => r.sku === sku) ||
        rewards.some((r) => r.kind === kind && r.value === value),
      selected: chosen.some((r) => r.kind === kind && r.value === value),
    };
  });
}
export async function growth(op: Op, c: Context) {
  const {
      sql,
      now,
      user: u,
      params: { id },
      body: b,
    } = c,
    d = day(now);
  if (op === "visitStart") {
    const p = await one(
      sql,
      "select health,fault,maintenance,stream_paused from pets where id=$1",
      [id],
    );
    if (
      p.maintenance ||
      p.stream_paused ||
      p.health !== "active" ||
      ["offline", "stream_down"].includes(p.fault)
    )
      deny(409, "STREAM_OFFLINE");
    const ticket = uuid();
    await sql(
      "insert into watch_tickets values($1,$2,$3,$4,false) on conflict(user_id) do update set pet=$2,ticket=$3,started_ms=$4,used=false",
      [u!.id, id, ticket, now],
    );
    return { ticket };
  }
  if (op === "visitFinish") {
    const r = await one(
      sql,
      "select w.*,p.health,p.fault,p.maintenance,p.stream_paused from watch_tickets w join pets p on p.id=w.pet where user_id=$1 and pet=$2 and ticket=$3",
      [u!.id, id, b.ticket],
    );
    if (r.used) return ok;
    if (now - Number(r.started_ms) < 30000) deny(409, "VISIT_TOO_SHORT");
    if (
      now - Number(r.started_ms) > 120000 ||
      r.maintenance ||
      r.stream_paused ||
      r.health !== "active" ||
      ["offline", "stream_down"].includes(r.fault)
    )
      deny(409, "VISIT_EXPIRED");
    await sql("update watch_tickets set used=true where ticket=$1", [r.ticket]);
    await recordGrowth(sql, u!.id, id, "visit", now, r.ticket);
    return ok;
  }
  if (op === "pat" || op === "patTotal") {
    const p = await one(
      sql,
      "select habitat,health,maintenance from pets where id=$1",
      [id],
    );
    if (op === "pat" && p.maintenance) deny(409, "HABITAT_MAINTENANCE");
    if (op === "pat" && p.health === "departed") deny(409, "PET_UNAVAILABLE");
    if (op === "pat")
      await recordGrowth(
        sql,
        u!.id,
        id,
        "pat",
        now,
        c.headers["idempotency-key"]
          ? id + ":" + sha(c.headers["idempotency-key"])
          : undefined,
      );
    const count = (
      await sql(
        "select count(*)::int n from bond_events where pet=$1 and day=$2 and kind='pat'",
        [id, d],
      )
    )[0].n;
    if (op === "pat")
      await sql(
        "insert into event_outbox(channel,kind,detail,ts) values($1,'pat.count',$2,$3)",
        ["habitat:" + p.habitat, JSON.stringify({ pet: id, count }), now],
      );
    return { ok: true, count };
  }
  if (op === "familyGoal") {
    await one(
      sql,
      "select pet from adoptions where pet=$1 and user_id=$2 and active",
      [id, u!.id],
    );
    return goal(sql, id, now);
  }
  if (op === "progress") {
    const acts = await sql("select day,kind from activity where user_id=$1", [
      u!.id,
    ]);
    const days = new Set(
      acts
        .filter((a) => ["pat", "visit", "treat"].includes(a.kind))
        .map((a) => a.day),
    );
    const bonds = (
      await sql(
        "select p.id pet,coalesce(b.points,0) points,coalesce(a.active,false) active from pets p left join bonds b on p.id=b.pet and b.user_id=$1 left join adoptions a on a.pet=p.id and a.user_id=$1 where b.user_id is not null or a.user_id is not null order by p.id",
        [u!.id],
      )
    ).map((r) => ({
      ...r,
      points: Number(r.points),
      level: level(r.points),
      next_points: thresholds[level(r.points)] ?? null,
    }));
    const rewards = await inventory(sql, u!.id);
    const avatar =
      (
        await sql(
          "select value from member_cosmetics where user_id=$1 and kind='avatar_frame'",
          [u!.id],
        )
      )[0]?.value ?? null;
    return {
      avatar_frame: avatar,
      day: d,
      days: days.size,
      hearts: await hearts(sql, u!.id),
      today: acts.filter((a) => a.day === d).map((a) => a.kind),
      week: Array.from({ length: 7 }, (_, i) =>
        days.has(day(monday(now) + i * DAY)),
      ),
      keeper_level: keeper(bonds.reduce((n, r) => n + r.points, 0)),
      quests: await quests(sql, u!.id, d),
      chest_open: !!(
        await sql(
          "select id from chest_rewards where owner_id=$1 and day=$2 and source='chest'",
          [u!.id, d],
        )
      ).length,
      bonds,
      rewards,
      badges: (
        await sql(
          "select kind from growth_badges where user_id=$1 and kind<>'wish_fulfilled' order by ts,kind",
          [u!.id],
        )
      ).map((r) => r.kind),
    };
  }
  if (op === "claim" || op === "chest") {
    const tasks = await quests(sql, u!.id, d);
    const selected = op === "claim" ? tasks.filter((q) => q.id === id) : tasks;
    if (!selected.length || selected.some((q) => q.count < q.target))
      deny(409, "QUEST_INCOMPLETE");
    for (const q of selected)
      await sql(
        "insert into awards values($1,$2,$3,1) on conflict do nothing",
        [u!.id, d, q.id],
      );
    if (op === "chest") return openChest(sql, u!.id, now, c.env.secret);
    return { kind: id, points: 1 };
  }
  if (op === "growthShop") return { items: await shop(sql, u!.id) };
  if (op === "exchange" || op === "wear") {
    const option =
      (await shop(sql, u!.id)).find((o) => o.sku === b.sku) ??
      deny(422, "UNKNOWN_ITEM");
    if (op === "wear") {
      if (!option.owned) deny(409, "ITEM_NOT_OWNED");
      if (!b.enabled)
        await sql("delete from member_cosmetics where user_id=$1 and kind=$2", [
          u!.id,
          option.kind,
        ]);
      else
        await sql(
          "insert into member_cosmetics values($1,$2,$3) on conflict(user_id,kind) do update set value=$3",
          [u!.id, option.kind, option.value],
        );
      return ok;
    }
    const key = c.headers["idempotency-key"];
    if (!key || key.length > 180) deny(422, "IDEMPOTENCY_KEY_REQUIRED");
    const [prior] = await sql(
      "select sku from heart_purchases where user_id=$1 and idem=$2",
      [u!.id, key],
    );
    if (prior && prior.sku !== option.sku) deny(409, "IDEMPOTENCY_CONFLICT");
    if (!prior) {
      if (option.owned) deny(409, "ALREADY_OWNED");
      if ((await hearts(sql, u!.id)) < option.cost)
        deny(409, "INSUFFICIENT_HEARTS");
      await sql("insert into heart_purchases values($1,$2,$3,$4,$5)", [
        u!.id,
        key,
        option.sku,
        option.cost,
        now,
      ]);
    }
    return { sku: option.sku, hearts: await hearts(sql, u!.id) };
  }
}
