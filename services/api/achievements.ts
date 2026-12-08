import type { Op } from "../../packages/contracts/registry";
import { type Context, day, deny, one } from "./base";
import { awardActivityGoal, questProgress, validGrowthEvent } from "./growth";

const desk = `select d.id,d.target,d.position,d.enabled,d.configurable,
  (select count(*)::int from growth_badges b where b.kind=d.id) earned_count
  from achievement_definitions d`;

export async function achievements(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    body: b,
  } = c;
  if (op === "achievementDesk") {
    return {
      items: await sql(
        desk + " where d.id<>'wish_fulfilled' order by d.position,d.id",
      ),
    };
  }
  if (op === "updateAchievement") {
    const prior = await one(
      sql,
      "select * from achievement_definitions where id=$1 and id<>'wish_fulfilled' for update",
      [id],
    );
    if (!prior.configurable && (b.target !== prior.target || !b.enabled))
      deny(422, "FIXED_ACHIEVEMENT");
    await sql(
      "update achievement_definitions set target=$2,enabled=$3,position=$4 where id=$1",
      [id, b.target, b.enabled, b.position],
    );
    // Lowering a goal credits qualifying members without another visit. The
    // unique badge ledger preserves every earlier award and its original goal.
    if (
      prior.configurable &&
      b.enabled &&
      (!prior.enabled || b.target < prior.target)
    )
      await awardActivityGoal(sql, null, id, now);
    return one(sql, desk + " where d.id=$1", [id]);
  }
  if (op !== "achievements") return;
  const user = c.user!.id;
  const definitions = await sql(
    `select d.id,coalesce(b.target_at_unlock,d.target) target,
      b.ts::float8 earned_ms from achievement_definitions d
      left join growth_badges b on b.kind=d.id and b.user_id=$1
      where d.id<>'wish_fulfilled' and (d.enabled or b.user_id is not null) order by d.position,d.id`,
    [user],
  );
  // Only confirmed watch tickets enter this ledger. Each contributes 30s,
  // irrespective of a delayed HTTP acknowledgement or time in the background.
  const [stats] = await sql(
    `select
       (count(*) filter(where kind='visit')*30)::float8 ten_hours,
       count(*) filter(where kind='treat')::int first_treat,
       count(*) filter(where kind in ('visit','pat','treat') and (ts/3600000)%24 < 5)::int night_owl,
       count(distinct day) filter(where kind in ('visit','pat','treat'))::int care_days,
       count(*) filter(where kind='snapshot')::int snapshot_collection
     from bond_events e where e.user_id=$1 and e.ts<=$2 and ${validGrowthEvent("$2")}`,
    [user, now],
  );
  const tasks = await questProgress(sql, user, day(now));
  stats.all_quests = tasks.filter((t) => t.count === t.target).length;
  const teams = await sql(
    `select distinct on (g.kind) g.kind,p.name,g.progress as count,g.target
      from family_goals g join adoptions a on a.pet=g.pet join pets p on p.id=g.pet
      where a.active and a.user_id=$1 and p.health<>'departed'
        and g.week=date_trunc('week',$2::timestamp)::date::text
        and not exists(select 1 from family_wins w where w.week=g.week and w.pet=g.pet)
      order by g.kind, g.progress::float8/g.target desc, p.id`,
    [user, day(now)],
  );
  return {
    items: definitions.map(({ id, target, earned_ms }) => {
      const team =
        id === "team_pats" ? "pat" : id === "team_treats" ? "treat" : null;
      const goal =
        team && earned_ms == null ? teams.find((t) => t.kind === team) : null;
      return {
        id,
        target,
        earned_ms,
        count:
          earned_ms != null ? target : Math.min(target, Number(stats[id] ?? 0)),
        team: goal
          ? { name: goal.name, count: goal.count, target: goal.target }
          : null,
      };
    }),
  };
}
