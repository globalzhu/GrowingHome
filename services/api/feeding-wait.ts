import { DAY, day, log, notice } from "./base";
import type { Row, SQL } from "./db";
import { remaining } from "./feeding-capacity";
import { slotAllowed } from "./feeding-plans";
import { postRefund } from "./payment-ledger";
import { sponsorshipAvailable } from "./rewards";
import { snackLimit } from "./welfare";

export const snackWaitMs = 30 * 60_000;

// The regular meal is only a time anchor. Its shares, whether sponsored or
// not, belong to the resident. The snack uses a separate, authorized portion.
async function nextMeal(sql: SQL, p: Row, now: number) {
  const candidates = await sql(
    `select m.id,m.day,m.due_ms from slots m
   join feeding_slot_access a on a.id=m.id and a.can_dispatch
   where m.pet=$1 and m.kind='meal' and m.due_ms>$2 and m.day<=$3
    and not exists(select from jobs j where j.slot=m.id and j.state in ('refunded','served'))
   order by m.due_ms,m.id`,
    [p.id, now, day(now + 7 * DAY)],
  );
  const { quiet_start: a, quiet_end: b } = p.policy;
  return candidates.find((m) => {
    const h = new Date(Number(m.due_ms)).getUTCHours();
    return a === b || !(a < b ? h >= a && h < b : h >= a || h < b);
  });
}

// Same-day reservations already occupy capacity. Across midnight neither
// price nor a matching legacy label identifies a product: require its exact
// approved code and grams, a live listing and a free resident-day allocation.
async function targetSnack(
  sql: SQL,
  now: number,
  p: Row,
  s: Row,
  o: Row,
  date: string,
) {
  if (date === s.day) return s;
  if (!o.feed_product_id || date < s.day) return;
  const [target] = await sql(
    `select n.* from slots n join feeding_slot_access a on a.id=n.id and a.can_reserve
   where n.pet=$1 and n.day=$2 and n.kind='snack' and n.product_id=$3 and n.grams=$4
   order by n.due_ms,n.id limit 1 for update of n`,
    [p.id, date, o.feed_product_id, o.feed_grams],
  );
  if (!target || !(await remaining(sql, target, now, snackLimit(p)))) return;
  if (
    o.amount_minor === 0 &&
    !(await sponsorshipAvailable(sql, date, o.reward_id == null))
  )
    return;
  return target;
}

// Called inside the same worker transaction as the ordinary dispatch decision.
// Returning true consumes this pass. It never authorizes a device operation.
export async function handleSnackWait(
  sql: SQL,
  now: number,
  j: Row,
  p: Row,
  s: Row,
  orders: Row[],
  reason: string | null,
): Promise<boolean> {
  if (s.kind !== "snack") return false;
  const [job] = await sql("select * from jobs where id=$1 for update", [j.id]);
  if (
    !job ||
    !["scheduled", "queued", "retrying", "waiting_pet"].includes(job.state) ||
    job.slot !== s.id ||
    job.state !== j.state ||
    Number(job.due_ms) > now
  )
    return true;
  // Replaying a stale work list must never dispatch a cancelled or served job.
  const current = await sql(
    `select o.* from job_orders jo join orders o on o.id=jo.order_id
   where jo.job=$1 and o.state='paid' for update of o`,
    [job.id],
  );
  const finish = async (cause: string) => {
    for (const o of current) await postRefund(sql, o.id, now, cause);
    await sql(
      "update jobs set state='refunded',cause=$2,waiting_since_ms=null where id=$1",
      [job.id, cause],
    );
    return true;
  };
  if (current.length !== 1 || job.pet !== p.id || s.pet !== p.id)
    return finish("snack-order-mismatch");
  const o = current[0];
  if (orders.length !== 1 || orders[0].id !== o.id) return true;
  if (
    o.slot !== s.id ||
    o.feed_kind !== "snack" ||
    o.feed_product_id !== s.product_id ||
    o.feed_grams !== (s.grams ?? 5)
  )
    return finish("snack-order-mismatch");
  if (!snackLimit(p) || !(await slotAllowed(sql, s, "dispatch")))
    return finish("PRODUCT_RESTRICTED");
  if (
    ["PET_UNAVAILABLE", "MEAL_SLOT_FULL", "PRODUCT_RESTRICTED"].includes(
      reason ?? "",
    )
  )
    return finish(reason!);
  const today = day(now);
  if (job.deferred_meal != null) {
    const [anchor] = await sql(
      `select 1 from slots m join feeding_slot_access a on a.id=m.id and a.can_dispatch
   where m.id=$1 and m.pet=$2 and m.kind='meal' and m.due_ms=$3 and m.day=$4
   and not exists(select from jobs j where j.slot=m.id and j.state='refunded')`,
      [job.deferred_meal, p.id, job.deferred_until_ms, s.day],
    );
    if (
      !anchor ||
      s.day !== today ||
      now < Number(job.deferred_until_ms) ||
      now >
        Math.max(
          Number(job.deferred_until_ms),
          Number(job.waiting_since_ms ?? 0),
        ) +
          snackWaitMs
    )
      return finish("snack-anchor-unavailable");
  }
  const since =
    job.waiting_since_ms == null ? now : Number(job.waiting_since_ms);
  const deadline = since + snackWaitMs;
  // Absence at the deadline times out. An animal actually present at that
  // instant is still eligible, after all of the regular welfare checks.
  const absent = reason === "WAITING_PET";
  const expired = now > deadline || (absent && now === deadline);
  if (expired) {
    // A dispatch attempt with no definitive acknowledgement may already have
    // delivered the snack. Never move that uncertain command to another time.
    if (
      (reason != null && !absent) ||
      o.timeout_action !== "next_meal" ||
      job.deferred_meal != null ||
      job.attempts > 0
    )
      return finish("snack-timeout");
    const meal = await nextMeal(sql, p, now);
    if (!meal) return finish("snack-no-meal");
    const target = await targetSnack(sql, now, p, s, o, meal.day);
    if (!target) return finish("snack-no-capacity");
    await sql("update orders set slot=$2 where id=$1", [o.id, target.id]);
    await sql(
      `update jobs set state='scheduled',cause='next-meal',waiting_since_ms=null,
     slot=$2,due_ms=$3,deferred_until_ms=$3,deferred_meal=$4 where id=$1`,
      [job.id, target.id, meal.due_ms, meal.id],
    );
    await log(
      sql,
      "worker",
      "snack.deferred",
      job.id,
      {
        from_slot: s.id,
        slot: target.id,
        meal: meal.id,
        due_ms: Number(meal.due_ms),
      },
      now,
    );
    await notice(
      sql,
      o.user_id,
      "order.deferred",
      o.id,
      now,
      p.id,
      "snack-wait:" + job.id,
    );
    return true;
  }
  if (s.day !== today) {
    // A wait started shortly before midnight. Transfer the hold before
    // dispatch, then let a fresh worker pass evaluate the new slot itself.
    const target =
      job.attempts === 0 && (await targetSnack(sql, now, p, s, o, today));
    if (!target) return finish("snack-day-expired");
    await sql("update orders set slot=$2 where id=$1", [o.id, target.id]);
    await sql(
      `update jobs set slot=$2,due_ms=$3,waiting_since_ms=$4,state=$5,cause=$6 where id=$1`,
      [
        job.id,
        target.id,
        now,
        absent ? since : null,
        absent ? "waiting_pet" : "queued",
        absent ? "WAITING_PET" : "day-transfer",
      ],
    );
    await log(
      sql,
      "worker",
      "snack.day-transfer",
      job.id,
      { from_slot: s.id, slot: target.id },
      now,
    );
    return true;
  }
  if (absent) {
    await sql(
      `update jobs set waiting_since_ms=$2,due_ms=$3,state='waiting_pet',cause='WAITING_PET' where id=$1`,
      [job.id, since, Math.min(now + 2000, deadline)],
    );
    return true;
  }
  // Cooldown, maintenance and quiet hours are distinct from waiting for an
  // absent resident. A fresh absence after an interruption gets its own timer.
  if (job.waiting_since_ms != null)
    await sql("update jobs set waiting_since_ms=null where id=$1", [job.id]);
  return false;
}
