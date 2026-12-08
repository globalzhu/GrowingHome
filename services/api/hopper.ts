import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, deny, ok, one, uuid } from "./base";
import { storeCarePhoto } from "./care-photos";
import type { SQL, Row } from "./db";

// Simulator portions describe stock consumption only. The welfare engine
// decides whether an action is allowed and the signed gateway confirms it.
const portion = (slot: Row): number => {
  const meal = slot.kind === "meal";
  const grams = slot.grams ?? (meal ? 20 : 5);
  if (!Number.isSafeInteger(grams) || grams < 1 || grams > (meal ? 200 : 50))
    deny(409, "INVALID_PORTION");
  return grams;
};

async function bin(sql: SQL, pet: string) {
  await sql(
    "insert into hoppers(pet) select id from pets where id=$1 on conflict do nothing",
    [pet],
  );
  return one(
    sql,
    "select h.*,p.health from hoppers h join pets p on p.id=h.pet where h.pet=$1 for update of h",
    [pet],
  );
}

async function openIfLow(sql: SQL, h: Row, now: number) {
  if (h.remaining_g * 5 >= h.capacity_g) return;
  await sql(
    `insert into hopper_refills(id,pet,created_ms,due_ms) values($1,$2,$3,$4)
     on conflict (pet) where completed_ms is null do nothing`,
    [uuid(), h.pet, now, Date.parse(day(now) + "T00:00:00Z") + DAY - 1],
  );
}

// Called in the same worker transaction as dispatch and recordDispense.
export async function canDispense(sql: SQL, job: string, now: number) {
  const j = await one(
    sql,
    "select j.pet,s.kind,s.grams,s.retired from jobs j join slots s on s.id=j.slot where j.id=$1",
    [job],
  );
  const h = await bin(sql, j.pet);
  if (h.health === "departed" || j.retired) return false;
  if (h.remaining_g >= portion(j)) return true;
  await openIfLow(sql, h, now);
  return false;
}

export async function recordDispense(sql: SQL, job: string, now: number) {
  // The confirmed gateway action is the unit of consumption, never a sponsor,
  // a retry, an on-site feeding, a reward, or a clip generation attempt.
  const [j] = await sql(
    `select j.pet,s.kind,s.grams from jobs j join slots s on s.id=j.slot
     join ledger l on l.job=j.id and l.kind='served' and l.units=1
     where j.id=$1 and j.state='served' and j.cause is distinct from 'manual-evidence'
     and not exists(select 1 from manual_proofs m where m.job=j.id)`,
    [job],
  );
  if (!j) return;
  const grams = portion(j);
  await bin(sql, j.pet);
  const [inserted] = await sql(
    `insert into hopper_dispenses(job,pet,grams,ts) values($1,$2,$3,$4)
     on conflict(job) do nothing returning job`,
    [job, j.pet, grams, now],
  );
  if (!inserted) return;
  const h = await one(
    sql,
    "update hoppers set remaining_g=remaining_g-$1,version=version+1,stock_ms=$3,stock_source='estimate' where pet=$2 returning *",
    [grams, j.pet, now],
  );
  await openIfLow(sql, h, now);
}

async function rows(sql: SQL, now: number, tasksOnly: boolean) {
  // Read the default full state for a new habitat without mutating it on GET.
  const data = await sql(
    `select p.id pet,p.name,p.habitat,p.fault,
      coalesce(h.capacity_g,1000) capacity_g,coalesce(h.remaining_g,1000) remaining_g,
      coalesce(h.stock_source,'estimate') stock_source, h.observed_ms::float8, h.reading_device,
      (select d.id from devices d where d.habitat_id=p.habitat and d.capabilities ? 'hopper.level') device_id,
      coalesce(h.version,0) version,t.id task_id,t.created_ms,t.due_ms,
      d.job last_job,d.grams last_dispense_g,d.ts last_dispense_ms,
      r.grams refill_g,r.completed_ms,r.photo_id
     from pets p left join hoppers h on h.pet=p.id
     left join hopper_refills t on t.pet=p.id and t.completed_ms is null
     left join lateral (select job,grams,ts from hopper_dispenses
      where pet=p.id order by ts desc,job limit 1) d on true
     left join lateral (select grams,completed_ms,photo_id from hopper_refills
      where pet=p.id and completed_ms is not null order by completed_ms desc,id limit 1) r on true
     where p.health<>'departed' and (not $1::boolean or t.id is not null)
     order by t.due_ms nulls last,p.id`,
    [tasksOnly],
  );
  return data.map((r) => ({
    ...r,
    id: tasksOnly ? r.task_id : r.pet,
    photo_id: tasksOnly ? null : r.photo_id,
    pet: r.pet,
    task_id: r.task_id,
    name: r.name,
    type: tasksOnly ? "refill" : "hopper",
    task_state: r.task_id ? "open" : r.completed_ms != null ? "done" : "idle",
    due_ms: r.due_ms == null ? null : Number(r.due_ms),
    created_ms: r.created_ms == null ? null : Number(r.created_ms),
    completed_ms: r.completed_ms == null ? null : Number(r.completed_ms),
    last_dispense_ms:
      r.last_dispense_ms == null ? null : Number(r.last_dispense_ms),
    overdue: r.due_ms != null && now > Number(r.due_ms),
    simulation: true,
  }));
}

export const hopperTasks = (sql: SQL, now: number) => rows(sql, now, true);

export async function hopper(op: Op, c: Context) {
  const {
    sql,
    now,
    body: b,
    params: { id },
  } = c;
  switch (op) {
    case "hopperDesk": {
      const items = await rows(sql, now, false);
      if (c.staff!.actor === "operations")
        for (const row of items) row.photo_id = null;
      return { items };
    }
    case "setHopper": {
      const h = await bin(sql, id);
      if (h.health === "departed") deny(409, "RESIDENT_DEPARTED");
      if (h.version !== b.version) deny(409, "HOPPER_CHANGED");
      if (b.remaining_g > b.capacity_g) deny(422, "HOPPER_OVERFLOW");
      if (b.remaining_g > h.remaining_g) deny(409, "REFILL_PROOF_REQUIRED");
      // A capacity edit must not dismiss a pending task without its evidence.
      if (h.remaining_g * 5 < h.capacity_g && b.remaining_g * 5 >= b.capacity_g)
        deny(409, "REFILL_PROOF_REQUIRED");
      const changed = await one(
        sql,
        "update hoppers set capacity_g=$1,remaining_g=$2,version=version+1,stock_ms=$4,stock_source='simulation' where pet=$3 returning *",
        [b.capacity_g, b.remaining_g, id, now],
      );
      await openIfLow(sql, changed, now);
      return ok;
    }
    case "refillHopper": {
      const task = await one(
        sql,
        "select * from hopper_refills where id=$1 for update",
        [id],
      );
      if (task.completed_ms != null) deny(409, "REFILL_COMPLETED");
      const h = await bin(sql, task.pet);
      if (h.health === "departed") deny(409, "RESIDENT_DEPARTED");
      if (h.version !== b.version) deny(409, "HOPPER_CHANGED");
      const after = h.remaining_g + b.grams;
      if (after > h.capacity_g) deny(422, "HOPPER_OVERFLOW");
      if (after * 5 < h.capacity_g) deny(422, "REFILL_TOO_SMALL");
      const photo = await storeCarePhoto(c, b.photo_base64, task.pet, "refill");
      await sql(
        "update hoppers set remaining_g=$1,version=version+1,stock_ms=$3,stock_source='refill' where pet=$2",
        [after, task.pet, now],
      );
      await sql(
        "update hopper_refills set completed_ms=$1,grams=$2,photo_id=$3,actor=$4 where id=$5",
        [now, b.grams, photo, c.staff!.actor, id],
      );
      return ok;
    }
  }
}

// The signed simulator mirrors cloud stock. Only an independent scale reading
// can replace an estimate, and a rise across the refill threshold needs proof.
export async function observeHopper(
  sql: SQL,
  device: string,
  reading: Row,
  ts: number,
  now: number,
  mirror: boolean,
) {
  const [p] = await sql(
    `select p.id from devices d join pets p on p.habitat=d.habitat_id
    where d.id=$1 and d.capabilities ? 'hopper.level' and p.health<>'departed'`,
    [device],
  );
  if (!p) return;
  const h = await bin(sql, p.id);
  const grams = reading.remaining_g;
  if (
    ts <= Number(h.stock_ms ?? -1) ||
    ts <= Number(h.observed_ms ?? -1) ||
    !Number.isInteger(grams) ||
    grams < 0 ||
    grams > h.capacity_g ||
    reading.capacity_g !== h.capacity_g
  )
    return;
  if (mirror) {
    if (grams === h.remaining_g)
      await sql(
        "update hoppers set observed_ms=$1,reading_device=$2 where pet=$3",
        [ts, device, p.id],
      );
    return;
  }
  if (grams > h.remaining_g) return;
  const fresh = await one(
    sql,
    `update hoppers set observed_ms=$1,reading_device=$2,remaining_g=$3,stock_ms=$1,stock_source='scale',
    version=version+case when remaining_g<>$3 then 1 else 0 end where pet=$4 returning *`,
    [ts, device, grams, p.id],
  );
  await openIfLow(sql, fresh, now);
}
