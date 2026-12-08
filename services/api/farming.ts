import { syncTurtle } from "./aquatic";
import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, one, sha, uuid } from "./base";
import { closeResident } from "./departures";
import {
  farmingDesk,
  farmingReport,
  farmRule,
  farmStages,
} from "./farming-report";
import { residentOrigin, selectedSample } from "./farming-samples";

async function verifyResident(c: Context, mode: string, pet: string) {
  if (
    (mode === "simulation") !== c.env.local ||
    !(
      await c.sql(
        `select p.id from pets p where p.id=$3 and p.health<>'departed' and ${residentOrigin} for update of p`,
        [mode, c.now, pet],
      )
    ).length
  )
    deny(409, "FARM_PET_UNAVAILABLE");
}

export async function createBatch({ sql, body: b, now }: Context, id: string) {
  if (b.started_ms > now) deny(422, "FARM_TIME");
  const [row] = await sql(
    `insert into farm_batches(id,mode,name,species,source,started_ms,recorded_ms)
    values($1,$2,$3,$4,$5,$6,$7) on conflict(mode,name) do nothing returning id`,
    [id, b.mode, b.name, b.species, b.source, b.started_ms, now],
  );
  if (!row) deny(409, "FARM_DUPLICATE");
}
export async function createAnimal(c: Context, id: string) {
  const { sql, params, body: b, now } = c;
  const batch = await one(
    sql,
    "select * from farm_batches where id=$1 for update",
    [params.id],
  );
  if (b.started_ms > now || b.started_ms < Number(batch.started_ms))
    deny(422, "FARM_TIME");
  if (b.pet) await verifyResident(c, batch.mode, b.pet);
  const [row] = await sql(
    `insert into farm_animals(id,batch_id,tag,pet,source,started_ms,recorded_ms)
    values($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`,
    [id, params.id, b.tag, b.pet ?? null, b.source, b.started_ms, now],
  );
  if (!row) deny(409, "FARM_DUPLICATE");
}

async function recordEvent(c: Context, id: string) {
  const { sql, params, now, body: b } = c;
  const a = await one(
    sql,
    `select a.*,b.mode,b.species,p.habitat,p.health from farm_animals a
    join farm_batches b on b.id=a.batch_id left join pets p on p.id=a.pet
    where a.id=$1 for update of a`,
    [params.id],
  );
  if (b.kind === "disposition" && c.staff!.actor !== "admin")
    deny(403, "FORBIDDEN");
  const classification = b.classification ?? "fact";
  if (
    (b.carapace_mm != null || b.scale_mm != null) &&
    (!b.carapace_mm || !b.scale_mm || !b.evidence_ref)
  )
    deny(422, "FARM_SCALE_REQUIRED");
  if (
    classification === "ai"
      ? !b.model_version || !b.evidence_ref
      : b.model_version != null
  )
    deny(422, "FARM_AI_EVIDENCE");
  let original;
  if (b.corrects) {
    [original] = await sql(
      `select e.* from farm_events e where e.id=$1 and e.animal_id=$2 and kind=$3 and classification=$4
      and not exists(select 1 from farm_events n where n.corrects=e.id) for update`,
      [b.corrects, a.id, b.kind, classification],
    );
    if (!original) deny(409, "FARM_CORRECTION");
  } else {
    if (a.state !== "active" || a.health === "departed")
      deny(409, "FARM_INACTIVE");
    if (a.pet) await verifyResident(c, a.mode, a.pet);
  }
  const at = original ? Number(original.at_ms) : b.at_ms;
  if (at > now || at < Number(a.started_ms)) deny(422, "FARM_TIME");
  const rule = await farmRule(sql, a.mode, a.species, now);
  const currentStandard = rule.standard_version;
  const standard = original?.standard_version ?? currentStandard;
  let stage = a.stage;
  let next: string | null = null;
  const terminal = b.kind === "sale" || b.kind === "loss";
  const transition = b.kind === "stage" || b.kind === "adult";
  const manual = b.kind === "grade" && classification === "fact";
  const disposition = b.kind === "disposition";
  if (!original && (transition || disposition || terminal || manual)) {
    const later = await sql(
      `select 1 from farm_events where animal_id=$1 and at_ms>$2
      and ($3 or kind in ('stage','adult','disposition') or (kind='grade' and classification='fact')) limit 1`,
      [a.id, at, terminal || transition],
    );
    if (later.length) deny(422, "FARM_TIME");
  }
  if (transition) {
    stage = b.kind === "adult" ? "adult" : b.stage;
    if (b.kind === "adult" && a.adult_ms != null) deny(409, "FARM_DUPLICATE");
    if (
      !rule.stages.includes(stage) ||
      farmStages.indexOf(stage) <= farmStages.indexOf(a.stage)
    )
      deny(409, "FARM_STAGE");
    next = "growing";
    await sql(
      `update farm_animals set stage=$2,adult_ms=case when $2='adult' then $3::bigint else null end,
      grade=null,graded_ms=null,grade_event_id=null,disposition='growing' where id=$1`,
      [a.id, stage, at],
    );
  } else if (original) stage = original.stage;
  else if (!manual && !disposition && !terminal) {
    const [phase] = await sql(
      "select stage from farm_events where animal_id=$1 and kind in ('adult','stage') and at_ms<=$2 order by at_ms desc,sequence_no desc limit 1",
      [a.id, at],
    );
    stage = phase?.stage ?? "hatchling";
  }
  if (disposition || b.kind === "sale") {
    const target = disposition ? b.disposition : "for_sale";
    if (a.disposition === "breeding" && target !== "growing")
      deny(409, "FARM_BREEDING_RELEASE");
    if (target === "breeding" && stage !== "adult")
      deny(409, "FARM_ADULT_REQUIRED");
    if (target !== "growing") {
      if (
        !a.grade_event_id ||
        !(
          await sql(
            "select 1 from farm_events where id=$1 and animal_id=$2 and standard_version=$3 and stage=$4 and classification='fact' and kind='grade'",
            [a.grade_event_id, a.id, currentStandard, stage],
          )
        ).length
      )
        deny(409, "FARM_GRADE_REQUIRED");
      if (target === "premium_hold" && a.grade !== "premium")
        deny(409, "FARM_PREMIUM_REQUIRED");
      if (target === "for_sale" && !rule.sale_stages.includes(stage))
        deny(409, "FARM_SALE_STAGE");
    }
    if (disposition) {
      next = target;
      await sql("update farm_animals set disposition=$2 where id=$1", [
        a.id,
        target,
      ]);
    } else if (a.disposition !== "for_sale") deny(409, "FARM_NOT_FOR_SALE");
  }
  const device =
    b.device_id || b.observation_token
      ? await selectedSample({ ...c, body: { ...b, at_ms: at } }, a)
      : undefined;
  if (terminal) {
    if (
      (
        await sql(
          `select 1 from farm_allocations l join farm_costs f on f.id=l.cost_id
      where l.animal_id=$1 and f.basis='actual' and f.at_ms>$2 limit 1`,
          [a.id, at],
        )
      ).length
    )
      deny(422, "FARM_TIME");
    await sql(
      "update farm_animals set state=$2,ended_ms=$3,departed_ms=$4 where id=$1",
      [a.id, b.kind === "sale" ? "sold" : "lost", at, now],
    );
    if (a.pet)
      await closeResident(
        c,
        a.pet,
        b.kind === "sale" ? "sold" : "died",
        b.kind === "sale"
          ? "谢谢你陪伴它长大，愿它在新家安好。"
          : "谢谢你陪它走过这段时光。",
      );
  }
  await sql(
    `insert into farm_events(id,animal_id,kind,at_ms,recorded_ms,actor,source,note,weight_g,grade,
    habitat_id,device_id,gateway_id,readings,observed_ms,stage,disposition,classification,evidence_ref,model_version,standard_version,corrects)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [
      id,
      a.id,
      b.kind,
      at,
      now,
      c.staff!.actor,
      b.source,
      b.note,
      b.weight_g ?? null,
      b.grade ?? null,
      original?.habitat_id ?? a.habitat ?? null,
      device?.id ?? null,
      device?.gateway_id ?? null,
      device ? JSON.stringify(device.readings) : null,
      device?.last_seen_ms ?? null,
      stage,
      next,
      classification,
      b.evidence_ref ?? null,
      b.model_version ?? null,
      standard,
      b.corrects ?? null,
    ],
  );
  if (b.carapace_mm != null)
    await sql("update farm_events set carapace_mm=$2,scale_mm=$3 where id=$1", [
      id,
      b.carapace_mm,
      b.scale_mm,
    ]);
  if (terminal || transition)
    await syncTurtle(c, a.id, terminal ? "exit" : stage);
  if (manual && stage === a.stage) {
    const latest = await one(
      sql,
      `select e.id,e.grade,e.at_ms from farm_events e
      where e.animal_id=$1 and e.kind='grade' and e.stage=$2 and e.classification='fact'
      and not exists(select 1 from farm_events newer where newer.corrects=e.id)
      order by e.at_ms desc,e.recorded_ms desc,e.sequence_no desc limit 1`,
      [a.id, stage],
    );
    if (latest.id !== a.grade_event_id) {
      // A reassessment cannot release retained breeding stock, approve a
      // sale, or retroactively change a decision made before the correction.
      const reset =
        a.state === "active" &&
        a.disposition !== "breeding" &&
        a.disposition !== "growing";
      if (reset)
        await sql("update farm_events set disposition='growing' where id=$1", [
          id,
        ]);
      await sql(
        "update farm_animals set grade=$2,graded_ms=$3,grade_event_id=$4,disposition=$5 where id=$1",
        [
          a.id,
          latest.grade,
          latest.at_ms,
          latest.id,
          reset ? "growing" : a.disposition,
        ],
      );
    }
  }
  if (b.kind === "sale")
    await sql(
      "insert into farm_sales(animal_id,event_id,amount_minor,buyer) values($1,$2,$3,$4)",
      [a.id, id, b.amount_minor, b.buyer ?? null],
    );
}

async function saveRule(c: Context, id: string) {
  const { sql, body: b, now } = c;
  const prior = await farmRule(sql, b.mode, b.species, now);
  if (b.version !== prior.version) deny(409, "FARM_RULE_VERSION");
  const stages: string[] = b.stages ?? prior.stages,
    standard = b.standard_version ?? prior.standard_version;
  if (standard < prior.standard_version) deny(422, "FARM_STANDARD_VERSION");
  if (
    !stages.includes("hatchling") ||
    new Set(stages).size !== stages.length ||
    new Set(b.sale_stages).size !== b.sale_stages.length ||
    b.sale_stages.some((s: string) => !stages.includes(s))
  )
    deny(422, "FARM_RULE_STAGES");
  await sql(
    `insert into farm_rules(id,mode,species,version,standard_version,stages,sale_stages,source,actor,recorded_ms)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      id,
      b.mode,
      b.species,
      b.version + 1,
      standard,
      JSON.stringify(farmStages.filter((s) => stages.includes(s))),
      JSON.stringify(b.sale_stages),
      b.source,
      c.staff!.actor,
      now,
    ],
  );
}

export async function recordCost(
  { sql, params, now, body: b }: Context,
  id: string,
) {
  if (
    (
      await sql(
        `select 1 from farm_brood_costs bc join farm_broods b on b.id=bc.brood_id
    join farm_batches f on f.id=$1 and b.mode=f.mode
    where lower(btrim(bc.voucher))=lower(btrim($2)) and bc.basis=$3
    union all select 1 from aquatic_events ae join farm_batches f on f.id=$1 and ae.mode=f.mode
    where ae.data->>'kind' in ('cost','shared','intake','brood') and lower(btrim(ae.data->>'source'))=lower(btrim($2))
      and coalesce(ae.data->>'basis','actual')=$3
      and not exists(select 1 from aquatic_events r where r.data->>'kind'='reverse' and r.data->>'event_id'=ae.id)`,
        [params.id, b.source, b.basis],
      )
    ).length
  )
    deny(409, "BROOD_DUPLICATE_COST");
  // Sort by the immutable IDs, not UI selection order. Each remainder cent
  // and minute goes to exactly one target. No fractional currency is stored.
  const ids: string[] = [...b.animal_ids].sort();
  const n = ids.length;
  if (new Set(ids).size !== n || (b.rule === "direct") !== (n === 1))
    deny(422, "FARM_TARGETS");
  const targets = await sql(
    `select id,started_ms,state,ended_ms from farm_animals
    where batch_id=$1 and id=any($2::text[]) for update`,
    [params.id, ids],
  );
  if (targets.length !== n) deny(422, "FARM_TARGETS");
  const disposal = b.category === "loss" && b.amount_minor > 0;
  if (
    disposal &&
    (b.loss_type !== "incremental" ||
      (b.basis === "actual" &&
        targets.some(
          (a) => a.state !== "lost" || b.at_ms < Number(a.ended_ms),
        )))
  )
    deny(422, "FARM_LOSS_COST");
  if (
    (b.basis === "actual" && b.at_ms > now) ||
    targets.some(
      (a) =>
        b.at_ms < Number(a.started_ms) ||
        (a.ended_ms != null &&
          b.basis === "actual" &&
          b.at_ms > Number(a.ended_ms) &&
          !disposal),
    )
  )
    deny(422, "FARM_TIME");
  await sql(
    `insert into farm_costs(id,batch_id,category,basis,amount_minor,minutes,source,at_ms,recorded_ms,rule,loss_type)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      params.id,
      b.category,
      b.basis,
      b.amount_minor,
      b.minutes ?? null,
      b.source,
      b.at_ms,
      now,
      b.rule,
      b.loss_type ?? null,
    ],
  );
  const split = (value: number, i: number) =>
    Math.floor(value / n) + (i < value % n ? 1 : 0);
  const shares = ids.map((animal_id, i) => ({
    animal_id,
    amount_minor: split(b.amount_minor, i),
    minutes: b.minutes === undefined ? null : split(b.minutes, i),
  }));
  await sql(
    `insert into farm_allocations(batch_id,cost_id,animal_id,amount_minor,minutes)
    select $1,$2,animal_id,amount_minor,minutes from jsonb_to_recordset($3::jsonb)
      as share(animal_id text,amount_minor int,minutes int)`,
    [params.id, id, JSON.stringify(shares)],
  );
}

export async function farming(op: Op, c: Context) {
  if (op === "farmingDesk") return farmingDesk(c);
  if (op === "farmingReport") return farmingReport(c);
  const action =
    op === "saveFarmRule"
      ? saveRule
      : op === "createFarmBatch"
        ? createBatch
        : op === "createFarmAnimal"
          ? createAnimal
          : op === "recordFarmGrowth" || op === "recordFarmExit"
            ? recordEvent
            : op === "recordFarmCost"
              ? recordCost
              : null;
  if (!action) return;
  // The store serializes all writes. Resolve replays before inspecting mutable
  // state, e.g. a sale retry after its associated resident has already left.
  const fingerprint = sha(
    JSON.stringify([op, c.staff!.actor, c.params.id, c.body]),
  );
  const [prior] = await c.sql(
    "select * from farm_requests where request_id=$1",
    [c.body.request_id],
  );
  if (prior) {
    if (prior.fingerprint !== fingerprint) deny(409, "IDEMPOTENCY_CONFLICT");
    return { id: prior.result_id };
  }
  // A brood is sealed by its atomic registration. Adding unrelated animals
  // here would bypass lineage and change its yield and allocation denominators.
  if (
    op === "createFarmAnimal" &&
    (await c.sql("select 1 from farm_broods where batch_id=$1", [c.params.id]))
      .length
  )
    deny(409, "BROOD_SEALED");
  const id = uuid();
  await action(c, id);
  await c.sql(
    "insert into farm_requests(request_id,fingerprint,result_id) values($1,$2,$3)",
    [c.body.request_id, fingerprint, id],
  );
  return { id };
}
