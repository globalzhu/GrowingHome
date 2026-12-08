import { careHistory } from "./care-history";
import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, deny, one, uuid, sha, nonce } from "./base";
import type { Row } from "./db";
import { createAnimal, createBatch, recordCost } from "./farming";

async function list(c: Context) {
  const {
    sql,
    query: { mode },
    now,
  } = c;
  if (!["simulation", "real"].includes(mode)) deny(422, "FARM_MODE");
  const candidates = await sql(
    `select a.id,a.tag,b.name batch,b.species,a.grade,a.graded_ms::float8
 from farm_animals a join farm_batches b on b.id=a.batch_id
 where a.stage='adult' and a.disposition='breeding' and a.state='active' and a.grade_event_id is not null
 and b.mode=$1 order by a.tag,a.id`,
    [mode],
  );
  const rows = await sql(
    `select x.id,x.batch_id,b.name,x.species,x.source,x.started_ms::float8,x.hatched_ms::float8,
 x.dam_unknown,x.sire_unknown,x.dam_id,x.sire_id,x.dam_grade_id,x.sire_grade_id
 from farm_broods x join farm_batches b on b.id=x.batch_id where x.mode=$1 order by x.hatched_ms desc,x.id`,
    [mode],
  );
  const relative = async (r: Row, name: string) =>
    r[name + "_id"]
      ? one(
          sql,
          `select a.id,a.tag,b.name batch,e.id grade_id,
 exists(select 1 from farm_events newer where newer.corrects=e.id) corrected from farm_animals a
 join farm_batches b on b.id=a.batch_id join farm_events e on e.animal_id=a.id and e.id=$2 where a.id=$1`,
          [r[name + "_id"], r[name + "_grade_id"]],
        )
      : null;
  const items = [];
  for (const r of rows) {
    const children = await sql(
      `select a.id,a.tag,a.state,a.pet from farm_offspring o join farm_animals a on a.id=o.animal_id where o.brood_id=$1 order by a.tag`,
      [r.id],
    );
    const costs =
      c.staff!.actor === "vet"
        ? null
        : await sql(
            `select f.id,x.voucher,x.basis,x.incurred_ms::float8,f.amount_minor,
 (select json_agg(json_build_object('animal_id',a.animal_id,'amount_minor',a.amount_minor) order by a.animal_id) from farm_allocations a where a.cost_id=f.id) allocations
 from farm_brood_costs x join farm_costs f on f.id=x.cost_id where x.brood_id=$1 order by x.incurred_ms,f.id`,
            [r.id],
          );
    const { dam_id, sire_id, dam_grade_id, sire_grade_id, ...data } = r;
    items.push({
      ...data,
      children,
      costs,
      dam: await relative(r, "dam"),
      sire: await relative(r, "sire"),
    });
  }
  return { mode, as_of_ms: now, candidates, items };
}

async function register(c: Context, id: string) {
  const { sql, body: b, now } = c;
  if (b.started_ms > b.hatched_ms || b.hatched_ms > now) deny(422, "FARM_TIME");
  if (b.dam.animal_id && b.dam.animal_id === b.sire.animal_id)
    deny(422, "BROOD_PARENT");
  if (
    new Set(b.offspring.map((v: Row) => v.tag.toLowerCase())).size !==
    b.offspring.length
  )
    deny(422, "BROOD_TAG");
  const check = async (parent: Row) => {
    if (!parent.animal_id) return null;
    const [a] = await sql(
      `select a.grade_event_id from farm_animals a join farm_batches f on f.id=a.batch_id join farm_events e on e.id=a.grade_event_id and e.animal_id=a.id
 where a.id=$1 and f.mode=$2 and f.species=$3 and a.state='active' and a.stage='adult' and a.disposition='breeding'
 and e.kind='grade' and e.stage='adult' and e.classification='fact' and e.at_ms<=$4
 and not exists(select 1 from farm_events newer where newer.corrects=e.id)
 and (select d.disposition from farm_events d where d.animal_id=a.id and d.kind='disposition' and d.at_ms<=$4 order by d.at_ms desc,d.sequence_no desc limit 1)='breeding'
 for update of a`,
      [parent.animal_id, b.mode, b.species, b.started_ms],
    );
    if (!a) deny(409, "BROOD_PARENT");
    return a.grade_event_id;
  };
  const dam = await check(b.dam),
    sire = await check(b.sire);
  const batch = uuid();
  await createBatch({ ...c, body: { ...b, started_ms: b.hatched_ms } }, batch);
  const [saved] = await sql(
    `insert into farm_broods(id,batch_id,mode,species,source,started_ms,hatched_ms,recorded_ms,actor,dam_id,sire_id,dam_grade_id,sire_grade_id,dam_unknown,sire_unknown)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) on conflict do nothing returning id`,
    [
      id,
      batch,
      b.mode,
      b.species,
      b.source,
      b.started_ms,
      b.hatched_ms,
      now,
      c.staff!.actor,
      b.dam.animal_id ?? null,
      b.sire.animal_id ?? null,
      dam,
      sire,
      b.dam.unknown ?? null,
      b.sire.unknown ?? null,
    ],
  );
  if (!saved) deny(409, "FARM_DUPLICATE");
  for (const entry of b.offspring) {
    const animal = uuid();
    await createAnimal(
      {
        ...c,
        params: { id: batch },
        body: { ...entry, source: b.source, started_ms: b.hatched_ms },
      },
      animal,
    );
    await sql("insert into farm_offspring values($1,$2)", [animal, id]);
  }
}
async function allocate(c: Context, id: string) {
  const { sql, body: b, params } = c;
  const x = await one(sql, "select * from farm_broods where id=$1 for update", [
    params.id,
  ]);
  if (
    b.at_ms < Number(x.started_ms) ||
    (b.basis === "actual" && b.at_ms > c.now)
  )
    deny(422, "FARM_TIME");
  if (
    (
      await sql(
        `select 1 from farm_costs c join farm_batches f on f.id=c.batch_id where f.mode=$1 and lower(btrim(c.source))=lower(btrim($2)) and c.basis=$3 limit 1`,
        [x.mode, b.voucher, b.basis],
      )
    ).length
  )
    deny(409, "BROOD_DUPLICATE_COST");
  const ids = (
    await sql("select animal_id from farm_offspring where brood_id=$1", [x.id])
  ).map((r) => r.animal_id);
  if (!ids.length) deny(409, "FARM_TARGETS");
  await recordCost(
    {
      ...c,
      params: { id: x.batch_id },
      body: {
        animal_ids: ids,
        category: "operations",
        basis: b.basis,
        amount_minor: b.amount_minor,
        rule: ids.length === 1 ? "direct" : "equal",
        source: b.voucher,
        at_ms: Math.max(Number(x.hatched_ms), b.at_ms),
      },
    },
    id,
  );
  await sql(
    "insert into farm_brood_costs(cost_id,brood_id,voucher,basis,incurred_ms) values($1,$2,$3,$4,$5)",
    [id, x.id, b.voucher, b.basis, b.at_ms],
  );
}
// Only reviewed, structured facts. Private notes, asset identifiers, parent
// identity, disposition, prices, contact data and links are never projected.
async function preview(c: Context, id: string) {
  const a = await one(
    c.sql,
    "select a.started_ms,b.mode from farm_animals a join farm_batches b on b.id=a.batch_id where a.id=$1",
    [id],
  );
  const records = await c.sql(
    `select to_char(to_timestamp(e.at_ms/1000.0) at time zone 'UTC','YYYY-MM-DD') as day,
 e.kind,e.stage,e.weight_g,e.grade,(e.corrects is not null) as revision from farm_events e where e.animal_id=$1
 and e.classification='fact' and (e.kind in ('stage','adult','grade') or (e.kind='growth' and e.weight_g is not null))
 and not exists(select 1 from farm_events n where n.corrects=e.id)
 order by e.at_ms,e.sequence_no`,
    [id],
  );
  return { mode: a.mode, from_day: day(Number(a.started_ms)), records };
}
export async function lineage(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    body: b,
  } = c;
  if (op === "careHistory") return careHistory(c);
  if (op === "broodDesk") return list(c);
  if (op === "createBrood" || op === "allocateBroodCost") {
    const fingerprint = sha(JSON.stringify([op, c.staff!.actor, id, b]));
    const [old] = await sql("select * from farm_requests where request_id=$1", [
      b.request_id,
    ]);
    if (old) {
      if (old.fingerprint !== fingerprint) deny(409, "IDEMPOTENCY_CONFLICT");
      return { id: old.result_id };
    }
    const result = uuid();
    if (op === "createBrood") await register(c, result);
    else await allocate(c, result);
    await sql("insert into farm_requests values($1,$2,$3)", [
      b.request_id,
      fingerprint,
      result,
    ]);
    return { id: result };
  }
  if (op === "publicPassport") {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(id)) deny(404, "NOT_FOUND");
    const link = await one(
      sql,
      "select animal_id from farm_passports where token_hash=$1 and revoked_ms is null and expires_ms>$2",
      [sha(id), now],
    );
    return preview(c, link.animal_id);
  }
  if (op === "previewPassport") {
    const [live] = await sql(
      "select expires_ms::float8 from farm_passports where animal_id=$1 and revoked_ms is null and expires_ms>$2",
      [id, now],
    );
    return {
      preview: await preview(c, id),
      expires_ms: live?.expires_ms ?? null,
    };
  }
  if (op !== "publishPassport" && op !== "revokePassport") return;
  await one(sql, "select id from farm_animals where id=$1 for update", [id]);
  await sql(
    "update farm_passports set revoked_ms=$2 where animal_id=$1 and revoked_ms is null",
    [id, now],
  );
  if (op === "revokePassport") return { ok: true };
  const token = nonce(),
    expires_ms = now + 7 * DAY;
  await sql(
    "insert into farm_passports(token_hash,animal_id,issued_ms,expires_ms) values($1,$2,$3,$4)",
    [sha(token), id, now, expires_ms],
  );
  return { path: "/record/" + token, expires_ms };
}
