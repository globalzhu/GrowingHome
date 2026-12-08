import { DAY, day, log, uuid } from "./base";
import { mealWindow } from "./care-meals";
import type { SQL, Row } from "./db";
import { canDispense, recordDispense } from "./hopper";
import { createJob } from "./orders";

const horizon = 3 * DAY;
const tolerance = 2000;
const validTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// The caller has authenticated the successful installation, not just the
// generation, of this schedule. Renewals for a slot overlap at its due time.
export async function rememberOfflinePlan(sql: SQL, plan: Row): Promise<void> {
  if (
    !validTime(plan.issued_ms) ||
    !validTime(plan.expires_ms) ||
    plan.expires_ms <= plan.issued_ms ||
    plan.expires_ms - plan.issued_ms > 2 * DAY ||
    !Array.isArray(plan.meals) ||
    plan.topic !== "gh/" + plan.site_id + "/" + plan.gateway_id + "/schedule"
  )
    return;
  for (const meal of plan.meals) {
    if (
      meal?.preparation !== "automatic" ||
      (meal.grams !== undefined &&
        (!Number.isSafeInteger(meal.grams) ||
          meal.grams < 1 ||
          meal.grams > 200)) ||
      !validTime(meal.due_ms) ||
      meal.due_ms < plan.issued_ms ||
      meal.due_ms >= plan.expires_ms
    )
      continue;
    await sql(
      `insert into offline_meal_plans(slot,device_id,gateway_id,version,issued_ms,expires_ms,grams,aquatic_authorization)
      select s.id,d.id,g.id,g.version,$1,$2,s.grams,
      (select aq.id from aquatic_current aq where aq.pet=p.id and aq.kind='turtle' and aq.binding_id=s.plan_id) from slots s join pets p on p.id=s.pet
      join feeding_slot_access a on a.id=s.id and a.can_dispatch
      join habitats h on h.id=p.habitat join gateways g on g.habitat_id=h.id
      join devices d on d.gateway_id=g.id and d.habitat_id=h.id
      where s.id=$3 and s.kind='meal' and s.pet=$4 and s.day=$5 and s.due_ms=$6 and g.id=$7
        and g.site_id=$8 and g.version=$9 and d.id=$10 and d.capabilities ? 'feed.dispense'
        and not s.retired and s.grams is not distinct from $11::int
        and not h.manual and not p.maintenance and p.health='active'
        and not exists(select 1 from environment_locks l where l.habitat_id=h.id
          and (l.leak or l.low_water or l.interlock))
        and not exists(select 1 from meal_preparations where slot=s.id)
      on conflict(slot,device_id,gateway_id,version) do update
        set issued_ms=least(offline_meal_plans.issued_ms,excluded.issued_ms),
            expires_ms=greatest(offline_meal_plans.expires_ms,excluded.expires_ms)
      where excluded.grams is not distinct from offline_meal_plans.grams
        and excluded.aquatic_authorization is not distinct from offline_meal_plans.aquatic_authorization
        and (excluded.issued_ms<offline_meal_plans.issued_ms or excluded.expires_ms>offline_meal_plans.expires_ms)`,
      [
        plan.issued_ms,
        plan.expires_ms,
        meal.id,
        meal.pet,
        meal.day,
        meal.due_ms,
        plan.gateway_id,
        plan.site_id,
        plan.version,
        meal.device_id,
        meal.grams ?? null,
      ],
    );
  }
}

type Result = "served" | "duplicate" | "rejected";
type Stock = "applied" | "newer_stock" | "insufficient";

// A delayed observation is evidence, never an instruction to feed. A newer
// refill or scale measurement already supersedes the old stock estimate.
async function inventory(
  sql: SQL,
  job: string,
  pet: string,
  grams: number,
  at: number,
  now: number,
): Promise<Stock> {
  const [stock] = await sql(
    `select h.*,exists(select 1 from hopper_refills r where r.pet=h.pet and r.completed_ms>=$2) newer_refill
    from hoppers h where h.pet=$1 for update`,
    [pet, at],
  );
  const replaced =
    stock &&
    (stock.newer_refill ||
      (stock.stock_source !== "estimate" &&
        Number(stock.stock_ms ?? -1) >= at));
  if (!replaced && (await canDispense(sql, job, now))) {
    await recordDispense(sql, job, now);
    await sql("update hopper_dispenses set ts=$2 where job=$1", [job, at]);
    return "applied";
  }
  // Record the physical serving once, without overwriting a newer measurement
  // or decrementing insufficient stock below zero.
  await sql(
    "insert into hopper_dispenses(job,pet,grams,ts) values($1,$2,$3,$4) on conflict do nothing",
    [job, pet, grams, at],
  );
  return replaced ? "newer_stock" : "insufficient";
}

export async function reconcileOfflineMeal(
  sql: SQL,
  device: string,
  msg: Row,
  now: number,
): Promise<Result> {
  const at = validTime(msg.served_ms) ? msg.served_ms : -1;
  const id =
    typeof msg.command_id === "string" &&
    /^[A-Za-z0-9_-]{1,180}$/.test(msg.command_id)
      ? msg.command_id
      : "";
  async function note(
    reason: string,
    stock: Stock | null = null,
  ): Promise<Result> {
    const [saved] = await sql(
      `insert into offline_meal_reports(device_id,command_id,served_ms,received_ms,reason,stock)
      values($1,$2,$3,$4,$5,$6) on conflict do nothing returning reason`,
      [device, id, at, now, reason, stock],
    );
    if (!saved) return "duplicate";
    await log(
      sql,
      "gateway",
      stock ? "offline_meal.served" : "offline_meal.rejected",
      id || device,
      {
        device,
        reason,
        stock,
        served_ms: at,
        cross_day: at >= 0 && at <= now + tolerance && day(at) !== day(now),
        late: at >= 0 && now - at > mealWindow,
      },
      now,
    );
    return stock ? "served" : "rejected";
  }
  if (
    !id ||
    msg.kind !== "offline_meal" ||
    msg.units !== 1 ||
    !Number.isSafeInteger(msg.seq) ||
    msg.seq < 1 ||
    !Number.isSafeInteger(msg.version) ||
    msg.version < 1
  )
    return note("invalid_event");
  if (
    at < 0 ||
    !validTime(msg.ts_ms) ||
    msg.ts_ms > now + tolerance ||
    at > now + tolerance ||
    at > msg.ts_ms + tolerance ||
    now - at >= horizon
  )
    return note("invalid_time");

  const [slot] = await sql(
    `select s.*,p.health,exit.departed_ms,g.id gateway_id,g.site_id,g.version,
    (p.species not in ('dog','rabbit') and not (p.id='moss' and p.species='turtle' and p.habitat='pond')
     or exists(select from aquatic_guarded q where q.habitat_id=p.habitat)) protected_room,
    exists(select 1 from meal_preparations m where m.slot=s.id) manual
    from slots s join pets p on p.id=s.pet join devices d on d.habitat_id=p.habitat
    join gateways g on g.id=d.gateway_id and g.habitat_id=p.habitat
    left join resident_departures exit on exit.pet=p.id
    where d.id=$1 and d.capabilities ? 'feed.dispense' and s.kind='meal' and s.id=$2 for update of s`,
    [device, id],
  );
  if (
    !slot ||
    slot.retired ||
    msg.topic !==
      "gh/" + slot.site_id + "/" + slot.gateway_id + "/" + device + "/event" ||
    msg.version > slot.version
  )
    return note("wrong_binding");
  if (msg.grams !== (slot.grams ?? undefined)) return note("portion_mismatch");
  if (
    at < Number(slot.due_ms) ||
    at >= Number(slot.due_ms) + mealWindow ||
    day(at) !== slot.day
  )
    return note("outside_meal_window");
  if (slot.manual) return note("manual_meal");
  const [plan] = await sql(
    `select 1 from offline_meal_plans where slot=$1 and device_id=$2 and gateway_id=$3
    and version<=$4 and issued_ms<=$5 and expires_ms>$5 and grams is not distinct from $6::int
    and (not $7::boolean or exists(select from aquatic_authorizations a
      where a.id=offline_meal_plans.aquatic_authorization and a.kind='turtle' and a.pet=$8
       and a.device_id=$2 and a.gateway_id=$3 and a.binding_id=$9 and a.approved_ms<=issued_ms
       and (a.valid_until_ms is null or a.valid_until_ms>$5) and (a.revoked_ms is null or a.revoked_ms>$5)))
    limit 1`,
    [
      id,
      device,
      slot.gateway_id,
      msg.version,
      at,
      slot.grams,
      slot.protected_room,
      slot.pet,
      slot.plan_id,
    ],
  );
  if (!plan) return note("no_authorization");
  const [prior] = await sql(
    "select device_id,served_ms from offline_meal_reports where command_id=$1 and reason='served'",
    [id],
  );
  if (prior)
    return prior.device_id === device && Number(prior.served_ms) === at
      ? "duplicate"
      : note("conflicting_replay");
  // A previously authorised serving may arrive only after the resident left.
  // Record the physical event, never reopen or move a settled transaction.
  const departed = slot.health === "departed" || slot.departed_ms != null;
  if (departed && (slot.departed_ms == null || at >= Number(slot.departed_ms)))
    return note("resident_departed");
  const [job] = await sql(
    `select j.*,exists(select 1 from manual_proofs m where m.job=j.id) proof,
    exists(select 1 from ledger l where l.job=j.id and l.kind='served') counted
    from jobs j where j.slot=$1 or j.id=$1 for update`,
    [id],
  );
  if (job) {
    if (job.id !== id || job.slot !== id || job.pet !== slot.pet)
      return note("job_conflict");
    if (
      job.proof ||
      job.cause === "manual-evidence" ||
      job.cause?.startsWith("planned-")
    )
      return note("manual_meal");
    const cancelledOnExit =
      departed && job.state === "refunded" && job.cause === "resident-departed";
    if (job.state === "refunded" && !cancelledOnExit)
      return note("already_refunded");
    if (job.counted || job.state === "served") return note("already_served");
    if (
      !cancelledOnExit &&
      ![
        "scheduled",
        "retrying",
        "manual",
        "queued",
        "waiting_pet",
        "dispatching",
      ].includes(job.state)
    )
      return note("job_conflict");
  }
  const paid = departed
    ? []
    : await sql(
        "select * from orders where slot=$1 and state='paid' for update",
        [id],
      );
  await createJob(sql, slot, Number(slot.due_ms), at, paid);
  await sql(
    "update jobs set state='served',cause='offline-meal',served_ms=$2 where id=$1",
    [id, at],
  );
  await sql("insert into ledger values($1,$2,'served',1,$3)", [uuid(), id, at]);
  const stock = await inventory(sql, id, slot.pet, slot.grams ?? 20, at, now);
  if (!departed)
    await sql(
      `update orders o set state='served' from job_orders jo
    where jo.job=$1 and jo.order_id=o.id and o.slot=$1 and o.state='paid'`,
      [id],
    );
  return note("served", stock);
}
