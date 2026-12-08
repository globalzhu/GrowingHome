import type { Op } from "../../packages/contracts/registry";
import { type Context, day, deny, log, one, uuid } from "./base";
import type { SQL, Row } from "./db";
import { reconcileMaintenance } from "./fleet-data";
import { ensureWeightSlot, weightChanged } from "./vet-health";

// Dates and end-of-day deadlines use the same UTC calendar as the feeding schedule.
const entries = `select t.id,t.kind as type,t.pet,p.name,p.health,p.maintenance,
    t.day::text as day,t.state,
    (extract(epoch from ((t.day+1)::timestamp at time zone 'UTC'))*1000-1)::float8 as due_ms,
    t.scheduled_ms::float8,t.scheduled_by,t.started_ms::float8,t.started_by,
    t.finished_ms::float8,t.finished_by,t.checked,m.grams,t.milestone_id,
    t.cancelled_ms::float8,t.cancelled_by,t.cancel_reason
    from care_schedule t join pets p on p.id=t.pet
    left join member_resident_milestones m on m.id=t.milestone_id`;

export async function scheduleTasks(sql: SQL, now: number): Promise<Row[]> {
  const results = await sql(
    `${entries} where t.state in ('scheduled','in_progress') and t.day<=$1::date
      and p.health<>'departed' order by t.day,t.pet,t.kind`,
    [day(now)],
  );
  return results.map((row) => ({ ...row, overdue: row.due_ms < now }));
}

// Called in the same transaction as the departure. An open task stays in the audit trail.
export async function cancelResidentCare(c: Context, pet: string) {
  const actor = c.staff?.actor ?? "system";
  const cancelled = await c.sql(
    `update care_schedule set state='cancelled',cancelled_ms=$2,cancelled_by=$3,cancel_reason='resident-departed'
     where pet=$1 and state in ('scheduled','in_progress') returning id`,
    [pet, c.now, actor],
  );
  const resident = await one(c.sql, "select habitat from pets where id=$1", [
    pet,
  ]);
  await reconcileMaintenance(c.sql, resident.habitat, c.now);
  for (const row of cancelled) {
    await log(
      c.sql,
      actor,
      "care.cancelled",
      row.id,
      { pet, reason: "resident-departed" },
      c.now,
    );
  }
}

export async function careSchedule(op: Op, c: Context) {
  if (!["careSchedule", "scheduleCare", "startCare", "finishCare"].includes(op))
    return;
  const {
    sql,
    now,
    body: b,
    params: { id },
  } = c;
  const today = day(now);
  const actor = c.staff?.actor;
  if (!["admin", "keeper", "vet"].includes(actor)) deny(403, "FORBIDDEN");
  if (op === "careSchedule") {
    const resident = await one(
      sql,
      "select id as pet,name,health,maintenance from pets where id=$1",
      [id],
    );
    const items = await sql(
      `${entries} where t.pet=$1
      order by case t.state when 'in_progress' then 0 when 'scheduled' then 1 else 2 end,
        case when t.state='scheduled' then t.day end,t.day desc,t.kind`,
      [id],
    );
    return { ...resident, today, items };
  }
  if (op === "scheduleCare") {
    if (actor !== "vet" && actor !== "admin") deny(403, "FORBIDDEN");
    if (b.day < today) deny(422, "CARE_DATE_PAST");
    const pet = await one(
      sql,
      "select health from pets where id=$1 for update",
      [b.pet],
    );
    if (pet.health === "departed") deny(409, "RESIDENT_DEPARTED");
    const [row] = await sql(
      `insert into care_schedule(id,pet,kind,day,scheduled_ms,scheduled_by)
      values($1,$2,$3,$4,$5,$6) on conflict(pet,kind,day) do nothing returning id`,
      [uuid(), b.pet, b.kind, b.day, now, actor],
    );
    if (!row) deny(409, "CARE_ALREADY_SCHEDULED");
    return one(sql, `${entries} where t.id=$1`, [row.id]);
  }

  // Serialize transitions for the same resident, including parallel requests for different tasks.
  const pet = await one(
    sql,
    "select p.* from pets p join care_schedule t on t.pet=p.id where t.id=$1 for update of p",
    [id],
  );
  const task = await one(
    sql,
    "select kind,state,day::text as day from care_schedule where id=$1 for update",
    [id],
  );
  if (pet.health === "departed") deny(409, "RESIDENT_DEPARTED");
  if (op === "startCare") {
    if (task.state !== "scheduled") deny(409, "CARE_STATE_CHANGED");
    if (task.day > today) deny(409, "CARE_NOT_DUE");
    if (
      pet.maintenance ||
      (
        await sql(
          "select id from care_schedule where pet=$1 and state='in_progress'",
          [pet.id],
        )
      ).length
    )
      deny(409, "CARE_IN_PROGRESS");
    if (
      pet.health !== "active" &&
      !(task.kind === "checkup" && pet.health === "resting")
    )
      deny(409, "PET_UNAVAILABLE");
    await sql(
      "update care_schedule set state='in_progress',started_ms=$2,started_by=$3 where id=$1",
      [id, now, actor],
    );
    if (task.kind === "cleaning") {
      await reconcileMaintenance(sql, pet.habitat, now);
    }
  } else {
    if (task.state !== "in_progress") deny(409, "CARE_STATE_CHANGED");
    if (task.kind === "cleaning") {
      if (b.checked !== true || b.grams !== undefined)
        deny(422, "CARE_CHECK_REQUIRED");
      await sql(
        "update care_schedule set state='completed',finished_ms=$2,finished_by=$3,checked=true where id=$1",
        [id, now, actor],
      );
      // A concurrent health change must survive even when the room is no longer active.
      await reconcileMaintenance(sql, pet.habitat, now);
    } else {
      if (
        !Number.isInteger(b.grams) ||
        b.grams < 1 ||
        b.grams > 1000000 ||
        b.checked !== undefined
      )
        deny(422, "CARE_WEIGHT_REQUIRED");
      await ensureWeightSlot(sql, pet.id, now);
      const [point] = await sql(
        `insert into resident_milestones(id,pet,kind,at_ms,grams,recorded_by,recorded_ms)
        values($1,$2,'weigh_in',$3,$4,$5,$3) on conflict do nothing returning id`,
        [uuid(), pet.id, now, b.grams, actor],
      );
      if (!point) deny(409, "MILESTONE_EXISTS");
      await sql(
        `update care_schedule set state='completed',finished_ms=$2,finished_by=$3,grams=$4,milestone_id=$5 where id=$1`,
        [id, now, actor, b.grams, point.id],
      );
      await weightChanged(sql, pet.id, now);
    }
  }
  return one(sql, `${entries} where t.id=$1`, [id]);
}
