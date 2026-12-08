import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, ok, one, sha, day } from "./base";
import type { SQL, Row } from "./db";

// The inventory projection and a safety check share one transaction clock.
// The triggers also protect writers which do not use this service.
export async function assertAquaticChange(
  sql: SQL,
  habitats: (string | null | undefined)[],
  now: number,
) {
  const ids = [...new Set(habitats.filter(Boolean))];
  if (!ids.length) return;
  await sql("select set_config('gh.aquatic_now',$1,true)", [String(now)]);
  const [unsafe] = await sql(
    "select room from unnest($1::text[]) room where gh_aquatic_must_stop(room,$2) limit 1",
    [ids, now],
  );
  if (unsafe) deny(409, "AQUATIC_STOP_REQUIRED");
}

export async function checkAquaticAsset(
  sql: SQL,
  habitat: string,
  now: number,
) {
  if (
    (await sql("select 1 from aquatic_guarded where habitat_id=$1", [habitat]))
      .length
  )
    await assertAquaticChange(sql, [habitat], now);
}

const rooms = `select t.*,h.zone_id,p.id pet,p.species category,p.health,g.id gateway_id,g.version gateway_version,
  g.ack_version,g.online,g.last_seen_ms::float8,fd.air is not null mapped,
  fd.revision dependency_revision,d.id device_id,d.revision device_revision,
  eq.fingerprint equipment_fingerprint,eq.valid_until_ms::float8,
  (eq.device_id is null or coalesce(eq.gateway_id=g.id and (eq.tank_id is null or eq.tank_id=t.id)
      and eq.valid_until_ms>$1 and eq.fingerprint is not null,false)) equipment_ready,
  exists(select from fleet_blocked fb where fb.habitat_id=h.id) stopped,
  gh_aquatic_must_stop(h.id,$1) stop_required,
  a.id authorization_id,a.approved_ms::float8,a.menu,a.calibration,a.binding_id,
  (select jsonb_build_object('reason',l.reason,'at_ms',l.revoked_ms) from aquatic_authorizations l
    where l.tank=t.id and l.revoked_ms is not null order by l.revoked_ms desc limit 1) previous,
  (select jsonb_build_object('detail',o.detail,'unsafe',o.unsafe,'observed_ms',o.observed_ms,'actor',o.actor)
   from aquatic_observations o where o.tank=t.id and o.revision=t.revision order by o.observed_ms desc,o.unsafe desc,o.recorded_ms desc limit 1) observation,
  coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'name',tm.name,'meals',tm.meals,'effective_day',m.effective_day) order by m.effective_day)
    from meal_bindings m join meal_templates tm on tm.id=m.template_id
    where m.pet=p.id and tm.species='turtle' and t.kind='turtle' and tm.snacks='[]'::jsonb
      and not exists(select from meal_bindings later where later.pet=p.id and later.effective_day>m.effective_day and later.effective_day<=$2)
      and not exists(select from jsonb_array_elements(tm.meals) e where not exists(
        select from feed_products f join feed_grants gr on gr.product_id=f.id where gr.pet=p.id and gr.allowed
        and f.kind='meal' and f.species='turtle' and f.listed and f.id=e->>'product_id'))),'[]'::jsonb) bindings
 from aquatic_tanks t left join habitats h on h.id=t.habitat_id left join pets p on p.habitat=h.id
 left join gateways g on g.habitat_id=h.id left join fleet_dependencies fd on fd.gateway_id=g.id
 left join devices d on d.gateway_id=g.id and d.habitat_id=h.id and d.type='feeder' and d.capabilities ? 'feed.dispense'
 left join aquatic_equipment_gate eq on eq.device_id=d.id left join aquatic_current a on a.tank=t.id`;

function unsafeObservation(b: Row) {
  return (
    b.sensor_fault ||
    b.water_level !== "ok" ||
    b.leak !== "clear" ||
    b.water_a_c == null ||
    b.water_b_c == null ||
    (b.kind === "fish" && b.flow !== "verified")
  );
}
function hold(r: Row) {
  if (!r.quantity) return "empty";
  if (!r.pet || r.category !== r.kind || !r.device_id || !r.mapped)
    return "unmapped";
  if (!r.equipment_ready) return "equipment";
  if (r.stopped || r.health !== "active") return "stopped";
  if (!r.observation || r.observation.unsafe) return "inspect";
  if (!r.authorization_id) return "unapproved";
  return r.kind === "fish" ? "manual" : "authorized";
}
export async function aquaticCare(op: Op, c: Context) {
  if (
    ![
      "aquaticCareDesk",
      "approveAquaticCare",
      "revokeAquaticCare",
      "recordAquaticObservation",
    ].includes(op)
  )
    return;
  const {
      sql,
      now,
      params: { id },
      body: b,
    } = c,
    actor = c.staff?.actor;
  if (
    !actor ||
    (actor !== "admin" &&
      actor !== "vet" &&
      !(actor === "keeper" && op !== "approveAquaticCare") &&
      !(actor === "operations" && op === "aquaticCareDesk"))
  )
    deny(403, "FORBIDDEN");
  if (op === "aquaticCareDesk") {
    const items = await sql(rooms + " where t.mode=$3 order by t.name,t.id", [
      now,
      day(now),
      c.env.local ? "simulation" : "real",
    ]);
    return { items: items.map((r) => ({ ...r, status: hold(r) })) };
  }
  const t = await one(
    sql,
    "select * from aquatic_tanks where id=$1 for update",
    [id],
  );
  if ((t.mode === "simulation") !== c.env.local) deny(403, "FORBIDDEN");
  if (op === "revokeAquaticCare") {
    const current = await one(
      sql,
      "select * from aquatic_authorizations where tank=$1 and id=$2",
      [id, b.authorization_id],
    );
    if (current.revoked_ms != null) return ok;
    await sql("select gh_invalidate_aquatic($1,$2,$3)", [
      current.habitat_id,
      b.reason,
      now,
    ]);
    return ok;
  }
  const observation = op === "recordAquaticObservation";
  const fingerprint = sha(JSON.stringify([op, id, actor, b]));
  const [past] = await sql(
    "select fingerprint from " +
      (observation ? "aquatic_observations" : "aquatic_authorizations") +
      " where id=$1",
    [b.request_id],
  );
  if (past) {
    if (past.fingerprint !== fingerprint) deny(409, "IDEMPOTENCY_CONFLICT");
    return ok;
  }
  if (t.revision !== b.revision || t.kind !== b.kind)
    deny(409, "AQUATIC_CHANGED");
  if (observation) {
    if (b.observed_ms > now) deny(422, "INVALID_OBSERVATION_TIME");
    const unsafe = unsafeObservation(b);
    await sql(
      "insert into aquatic_observations(id,tank,revision,kind,observed_ms,recorded_ms,actor,detail,unsafe,fingerprint) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        b.request_id,
        id,
        b.revision,
        b.kind,
        b.observed_ms,
        now,
        actor,
        JSON.stringify(b),
        unsafe,
        fingerprint,
      ],
    );
    if (unsafe && t.habitat_id)
      await sql("select gh_invalidate_aquatic($1,'unsafe-observation',$2)", [
        t.habitat_id,
        now,
      ]);
    return ok;
  }
  const r = await one(sql, rooms + " where t.id=$3", [now, day(now), id]);
  if (!r.equipment_ready) deny(409, "AQUATIC_EQUIPMENT_REQUIRED");
  if (
    !r.quantity ||
    !r.mapped ||
    !r.pet ||
    r.category !== r.kind ||
    !r.device_id ||
    r.stopped ||
    r.health !== "active" ||
    !r.observation ||
    r.observation.unsafe ||
    !b.calibrated ||
    !b.calibration?.trim() ||
    r.authorization_id ||
    (
      await sql(
        `select from aquatic_cease where gateway_id=$1 and version>$2`,
        [r.gateway_id, r.ack_version],
      )
    ).length
  )
    deny(409, "AQUATIC_NOT_READY");
  for (const key of [
    "species",
    "stage",
    "quantity",
    "device_id",
    "device_revision",
    "gateway_version",
  ])
    if (b[key] !== r[key]) deny(409, "AQUATIC_CHANGED");
  let menu: Row[];
  if (r.kind === "turtle") {
    const binding = r.bindings.find((m: Row) => m.id === b.binding_id);
    if (
      !binding ||
      binding.meals.some(
        (m: Row) => !Number.isInteger(m.grams) || m.grams < 1 || m.grams > 200,
      )
    )
      deny(409, "AQUATIC_BINDING");
    menu = binding.meals;
  } else {
    if (
      !Number.isSafeInteger(b.amount_mg) ||
      b.amount_mg <= 0 ||
      b.grams !== undefined ||
      b.binding_id !== undefined
    )
      deny(422, "AQUATIC_UNIT_REQUIRED");
    menu = [{ time: b.time, amount_mg: b.amount_mg, manual: true }];
  }
  await sql(
    `insert into aquatic_authorizations(id,tank,revision,kind,species,stage,quantity,habitat_id,zone_id,pet,gateway_id,device_id,device_revision,dependency_revision,binding_id,menu,calibration,actor,approved_ms,fingerprint,valid_until_ms,equipment_fingerprint)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [
      b.request_id,
      id,
      r.revision,
      r.kind,
      r.species,
      r.stage,
      r.quantity,
      r.habitat_id,
      r.zone_id,
      r.pet,
      r.gateway_id,
      r.device_id,
      r.device_revision,
      r.dependency_revision,
      b.binding_id ?? null,
      JSON.stringify(menu),
      b.calibration,
      actor,
      now,
      fingerprint,
      r.valid_until_ms,
      r.equipment_fingerprint,
    ],
  );
  await sql("update gateways set version=version+1 where id=$1", [
    r.gateway_id,
  ]);
  return ok;
}
