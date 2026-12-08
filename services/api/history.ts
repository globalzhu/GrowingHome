import type { Op } from "../../packages/contracts/registry";
import { type Context, day, deny, one, uuid } from "./base";
import { ensureWeightSlot, weightChanged } from "./vet-health";

function period(month: unknown, now: number) {
  if (
    typeof month !== "string" ||
    !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) ||
    month > day(now).slice(0, 7)
  )
    deny(422, "INVALID_MONTH");
  const start = Date.parse(month + "-01T00:00:00Z");
  const next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { start, end: Math.min(next.getTime(), now + 1) };
}

// A free witness and a historic order can refer to the same job. Count it
// once for that viewer, and only after the single serving was confirmed.
const served = `select j.id,j.served_ms,s.kind
 from jobs j join slots s on s.id=j.slot and s.pet=j.pet
 where j.pet=$1 and j.state='served' and j.served_ms is not null and (
   exists(select 1 from meal_witnesses w join ledger l on l.job=j.id
     where w.slot=j.slot and w.user_id=$2 and w.joined_ms<=j.served_ms
     and s.kind='meal' and l.kind='served' and l.units=1)
   or exists(select 1 from job_orders jo join orders o on o.id=jo.order_id
     where jo.job=j.id and o.user_id=$2 and o.slot=j.slot and o.state='served')
 )`;
export async function history(op: Op, c: Context) {
  if (op !== "timeline" && op !== "monthlyReport" && op !== "recordMilestone")
    return;
  const {
    sql,
    now,
    body: b,
    params: { id },
    query,
  } = c;
  const pet = await one(sql, "select id,health from pets where id=$1", [id]);
  if (op === "recordMilestone") {
    if (b.at_ms > now) deny(422, "FUTURE_MILESTONE");
    if ((b.kind === "weigh_in") !== (b.grams != null))
      deny(422, "INVALID_WEIGHT");
    if (b.kind === "arrival") {
      const [invalid] = await sql(
        `select 1 from pets p left join resident_birthdays b on b.pet=p.id
          left join resident_profiles r on r.pet=p.id where p.id=$1
          and greatest(b.birthday,r.birthday_est)>$2::date`,
        [id, day(b.at_ms)],
      );
      if (invalid) deny(422, "INVALID_RESIDENT_DATE");
    }
    if (b.kind === "weigh_in") {
      if (pet.health === "departed") deny(409, "RESIDENT_DEPARTED");
      await ensureWeightSlot(sql, id, b.at_ms);
    }
    const [r] = await sql(
      `insert into resident_milestones(id,pet,kind,at_ms,grams,recorded_by,recorded_ms) values($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`,
      [uuid(), id, b.kind, b.at_ms, b.grams ?? null, c.staff!.actor, now],
    );
    if (!r) deny(409, "MILESTONE_EXISTS");
    if (b.kind === "weigh_in") await weightChanged(sql, id, now);
    return { id: r.id };
  }
  const dates =
    op === "timeline" && query.month === undefined
      ? { start: 0, end: now + 1 }
      : period(query.month, now);
  const args = [id, c.user!.id, dates.start, dates.end];
  if (op === "monthlyReport") {
    const stats = await one(
      sql,
      `with fulfilled as (${served})
     select count(*) filter(where kind='meal')::int meals,
       count(*) filter(where kind='snack')::int snacks,
       (select count(*)::int from snapshots where pet=$1 and user_id=$2 and capture_ms>=$3 and capture_ms<$4) as photos,
       (select coalesce(sum(points),0)::int from bond_events where pet=$1 and user_id=$2 and ts>=$3 and ts<$4) as bond_points,
       (select count(*)::int from diary_reads where pet=$1 and user_id=$2 and read_ms>=$3 and read_ms<$4) as diaries_read
     from fulfilled where served_ms>=$3 and served_ms<$4`,
      args,
    );
    const weights = await sql(
      "select grams,at_ms::float8 as at_ms from member_resident_milestones where pet=$1 and kind='weigh_in' and at_ms>=$2 and at_ms<$3 and recorded_ms<=$4 order by at_ms",
      [id, dates.start, dates.end, now],
    );
    return {
      month: query.month,
      pet: id,
      ...stats,
      measurements: weights.length,
      first_weight: weights[0] ?? null,
      last_weight: weights.at(-1) ?? null,
      weight_change_g:
        weights.length < 2 ? null : weights.at(-1)!.grams - weights[0].grams,
    };
  }
  const cursor = query.before;
  if (
    cursor !== undefined &&
    (typeof cursor !== "string" || !/^\d{1,16}\|[a-z_]{1,28}$/.test(cursor))
  )
    deny(422, "INVALID_CURSOR");
  const [ms, kind] = String(cursor ?? "").split("|");
  const items = await sql(
    `with fulfilled as (${served}),
     events(kind,ts,grams) as (
      select kind,at_ms,grams from member_resident_milestones where pet=$1 and recorded_ms<=$7
      union all select 'adopted',started,null from adoption_periods where pet=$1 and user_id=$2
      union all select 'ended',ended_ms,null from adoption_periods where pet=$1 and user_id=$2 and ended_ms is not null
      union all select 'diary',published_ms,null from diaries where pet=$1 and published_ms is not null
      union all select 'first_photo',min(capture_ms),null from snapshots where pet=$1 and user_id=$2
      union all select 'first_bond',min(ts),null from bond_events where pet=$1 and user_id=$2 and points>0
      union all select 'first_meal',min(served_ms),null from fulfilled where kind='meal'
      union all select 'first_snack',min(served_ms),null from fulfilled where kind='snack'
     )
     select ts::text||'|'||kind as id,kind,ts::float8 as at_ms,max(grams) as grams
       from events where ts>=$3 and ts<$4 and ($5::bigint is null or (ts,kind)<($5::bigint,$6::text))
       group by ts,kind order by ts desc,kind desc limit 60`,
    [...args, cursor === undefined ? null : ms, kind ?? "", now],
  );
  return { items };
}
