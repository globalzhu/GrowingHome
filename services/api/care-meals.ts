import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, deny, ok, one } from "./base";
import type { Row, SQL } from "./db";
// A gateway may still run a previously installed automatic schedule while
// disconnected. Its original validity interval survives a later reconnect.
export const offlineGrant = `exists(select 1 from offline_meal_plans reservation
  where reservation.slot=s.id and reservation.issued_ms<=s.due_ms
  and reservation.expires_ms>=s.due_ms-2000)`;
export const mealWindow = 30 * 60_000;
export function mealAnchor(job: Row, slot: Row) {
  return slot.kind === "meal"
    ? Number(slot.due_ms)
    : Math.max(
        Number(job.created_ms),
        Number(slot.due_ms),
        Number(job.deferred_until_ms ?? 0),
      );
}
// The same cutoff applies to listing, paying and transferring. Once a keeper
// can start the meal, its sponsor list must already be closed.
export async function mealClosed(sql: SQL, slot: Row, now: number) {
  if (slot.kind !== "meal") return false;
  const wait = Number(slot.due_ms) - now;
  if (wait <= 120000) return true;
  if (wait > mealWindow) return false;
  return !!(
    await sql(
      "select 1 from meal_preparations where slot=$1 union all select 1 from jobs where slot=$1 limit 1",
      [slot.id],
    )
  ).length;
}
export async function mealPreparation(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
  } = c;
  if (op === "mealPreparation") {
    const items = await sql(
      `select p.id,p.name,jsonb_agg(jsonb_build_object('id',s.id,'day',s.day,'due_ms',s.due_ms,
      'product_id',s.product_id,'product_name',s.product_name,'grams',coalesce(s.grams,20),'capacity',s.capacity,
      'preparation',coalesce(m.preparation,'automatic'),'editable',s.plan_id is null and not ${offlineGrant} and s.due_ms>$1 and not exists(select 1 from jobs where slot=s.id)
       and not exists(select 1 from orders where slot=s.id and state in ('pending','paid'))) order by s.due_ms) meals
      from pets p join slots s on s.pet=p.id join feeding_slot_access a on a.id=s.id and a.can_dispatch left join meal_preparations m on m.slot=s.id
      where p.health<>'departed' and s.day between $2 and $3 and s.kind='meal' group by p.id,p.name order by p.name`,
      [now + mealWindow, day(now), day(now + 7 * DAY)],
    );
    return { items };
  }
  if (op !== "planMeal") return;
  const slot = await one(
    sql,
    `select s.* from slots s join feeding_slot_access a on a.id=s.id and a.can_dispatch join pets p on p.id=s.pet where s.id=$1 and s.kind='meal' and p.health<>'departed'`,
    [id],
  );
  if (
    slot.plan_id != null ||
    Number(slot.due_ms) <= now + mealWindow ||
    (
      await sql(
        `select 1 from jobs where slot=$1 union all select 1 from orders where slot=$1 and state in ('pending','paid') union all select 1 from slots s where s.id=$1 and ${offlineGrant} limit 1`,
        [id],
      )
    ).length
  )
    deny(409, "PREPARATION_LOCKED");
  if (c.body.preparation === "automatic")
    await sql("delete from meal_preparations where slot=$1", [id]);
  else
    await sql(
      `insert into meal_preparations(slot,preparation,updated_ms,actor) values($1,$2,$3,$4)
  on conflict(slot) do update set preparation=excluded.preparation,updated_ms=excluded.updated_ms,actor=excluded.actor`,
      [id, c.body.preparation, now, c.staff!.actor],
    );
  await sql(
    "update gateways set version=version+1 where habitat_id in (select p.habitat from pets p join slots s on s.pet=p.id where s.id=$1)",
    [id],
  );
  return ok;
}
// Recheck legacy tasks against the current plan before listing or acting on them.
export const manualEligible = `j.pet=s.pet and exists(select 1 from feeding_slot_access fa where fa.id=s.id and fa.can_dispatch) and (not ${offlineGrant} or (
   exists(select 1 from care_verifications v where v.job=j.id and v.result='no_dispense' and v.resolved_ms>=s.due_ms)
   and not exists(select 1 from offline_meal_plans f where f.slot=s.id and f.expires_ms>=s.due_ms and f.expires_ms>=(select resolved_ms from care_verifications where job=j.id))
 )) and not exists(select 1 from care_verifications v where v.job=j.id and v.result is distinct from 'no_dispense') and (s.kind='meal' or (
  s.day=$1 and
  (select count(*)=1 and bool_and(o.slot=s.id and o.feed_kind='snack'
     and o.feed_product_id is not distinct from s.product_id and o.feed_grams=coalesce(s.grams,5))
   from job_orders jo join orders o on o.id=jo.order_id where jo.job=j.id and o.state='paid')
  and (j.deferred_meal is null or exists(
     select 1 from slots m join feeding_slot_access a on a.id=m.id and a.can_dispatch
      where m.id=j.deferred_meal and m.kind='meal' and m.pet=j.pet and m.day=s.day and m.due_ms=j.deferred_until_ms
      and not exists(select from jobs anchor where anchor.slot=m.id and anchor.state='refunded')))
))`;
export async function manualTasks(sql: SQL, now: number) {
  const list = await sql(
    `select j.id,j.pet,p.name,j.state,j.cause,j.attempts,j.created_ms,j.deferred_until_ms,s.kind,s.due_ms,s.product_name,s.product_id,s.capacity,coalesce(s.grams,case s.kind when 'meal' then 20 else 5 end) grams,m.preparation,p.maintenance,p.stream_paused,p.health,p.fault
    from jobs j join pets p on p.id=j.pet join slots s on s.id=j.slot left join meal_preparations m on m.slot=s.id
    where j.state='manual' and p.health<>'departed' and ${manualEligible} order by s.due_ms,j.id`,
    [day(now)],
  );
  return list.map((row) => {
    const at = mealAnchor(row, row),
      end = at + mealWindow;
    return {
      ...row,
      id: row.id as string,
      type: "manual",
      created_ms: Number(row.created_ms),
      meal_ms: at,
      due_ms: end,
      refund_ms: at + DAY,
      window: now < at - mealWindow ? "early" : now > end ? "expired" : "open",
      blocked:
        row.maintenance ||
        row.stream_paused ||
        row.health !== "active" ||
        ["leak", "absent", "stream_down"].includes(row.fault),
    };
  });
}
