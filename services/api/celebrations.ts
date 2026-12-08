import type { Op } from "../../packages/contracts/registry";
import type { SQL } from "./db";
import { receiptAccess, receiptFrom } from "./product";
import { type Context, day, deny, ok, one, uuid } from "./base";

// The execution, not an order or a receipt, is the only source for new
// meal credit. Never replay a legacy award for the same person and job.
export async function witnessedAt(
  sql: SQL,
  user: string,
  pet: string,
  job: string,
  now: number,
): Promise<number | null> {
  const [row] = await sql(
    `select j.served_ms from jobs j
       join slots s on s.id=j.slot and s.pet=j.pet and s.kind='meal'
       join meal_witnesses w on w.slot=s.id and w.user_id=$2 and w.joined_ms<=j.served_ms
       join users u on u.id=w.user_id and u.deletion_ms is null
       join ledger l on l.job=j.id and l.kind='served' and l.units=1 and l.ts<=$4
     where j.id=$1 and j.pet=$3 and j.state='served' and j.served_ms<=$4
       and not exists(select 1 from customer_bans b where b.user_id=u.id)
       and not exists (
          select 1 from job_orders jo join orders o on o.id=jo.order_id and o.user_id=w.user_id
          where jo.job=j.id and (exists(select 1 from bond_events e where e.user_id=w.user_id and e.kind='treat' and e.ref=o.id)
                         or exists(select 1 from celebrations c where c.user_id=w.user_id and c.order_id=o.id))
       )`,
    [job, user, pet, now],
  );
  return row ? Number(row.served_ms) : null;
}

// Called inside recordGrowth's transaction only for new, deduplicated events.
// A public room broadcast never identifies a participant or grants a celebration.
export async function recordCelebration(
  sql: SQL,
  user: string,
  pet: string,
  kind: string,
  source: string,
  now: number,
  points: number,
  before: number,
  after: number,
  completedToday: boolean,
) {
  const treat = kind === "treat";
  const level = after > before ? after : null;
  if (!treat && !level && !completedToday) return;
  if (treat) {
    const served = await witnessedAt(sql, user, pet, source, now);
    if (served == null) return;
    now = served;
  }
  const d = day(now);
  const [history] = await sql(
    `select bool_or(treat) as treat, bool_or(quests) as quests, bool_or(level is not null) as leveled
      from celebrations where user_id=$1 and day=$2`,
    [user, d],
  );
  const quests = !!completedToday && !history.quests;
  if (!treat && !level && !quests) return;
  const compact =
    !quests && (!treat || !!history.treat) && (!level || !!history.leveled);
  await sql(
    `insert into celebrations
    (id,user_id,pet,day,ts,order_id,treat,quests,level,points,days,hearts,compact,witness_job)
    select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
      (select count(distinct day)::int from activity where user_id=$2 and kind in ('visit','pat','treat')),
      (select coalesce(sum(points),0) from awards where owner_id=$2) +
      (select coalesce(sum(hearts),0) from chest_rewards where owner_id=$2) -
      (select coalesce(sum(cost),0) from heart_purchases where user_id=$2),$11,$12
    on conflict do nothing`,
    [
      uuid(),
      user,
      pet,
      d,
      now,
      null,
      treat,
      quests,
      level,
      points,
      compact,
      treat ? source : null,
    ],
  );
}

export async function celebrations(op: Op, c: Context) {
  if (op === "celebrateSeen") {
    await one(
      c.sql,
      "update celebrations set seen=true where user_id=$1 and id=$2 returning id",
      [c.user!.id, c.params.id],
    );
    return ok;
  }
  if (op !== "celebrations") return;
  const order = c.query.order_id;
  if (
    order !== undefined &&
    (typeof order !== "string" || order.length < 1 || order.length > 180)
  )
    deny(422, "INVALID_INPUT");
  // A member can explicitly retrieve an archived order celebration. The
  // normal feed never replays an old purchase as a new observation.
  const rows = await c.sql(
    `select c.id,c.pet,p.name,c.day,c.treat,c.quests,c.level,c.points,c.days,c.hearts,c.compact,c.order_id,
      (select r.id from ${receiptFrom} where j.id=coalesce(c.witness_job,jo.job) and j.pet=c.pet and ${receiptAccess("$1", "$4")}) as receipt_id
    from celebrations c join pets p on p.id=c.pet
    left join job_orders jo on jo.order_id=c.order_id
    where c.user_id=$1 and (($2::text is null and c.order_id is null and c.day=$3 and not c.seen) or c.order_id=$2)
    order by c.ts,c.id limit 20`,
    [c.user!.id, order ?? null, day(c.now), c.now],
  );
  return { items: rows };
}
