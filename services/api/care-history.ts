import { DAY, day, deny, equal, one, sign, type Context } from "./base";
import { assess } from "./farm-care";
const minute = 60000;
const pageSize = 50;
// Keep pagination bound to the animal, occupant, UTC minute and sensor.
// The only lookup into the raw journal here is a bounded time range.
async function readings(c: Context, pet: string, start: number, end: number) {
  const { query: q, sql } = c;
  if (
    typeof q.device !== "string" ||
    !q.device.trim() ||
    q.device.length > 160 ||
    !q.day ||
    typeof q.minute_ms !== "string" ||
    !/^(0|[1-9]\d{0,15})$/.test(q.minute_ms)
  )
    deny(422, "INVALID_INPUT");
  const from = Number(q.minute_ms);
  if (
    !Number.isSafeInteger(from) ||
    from % minute !== 0 ||
    from > end ||
    from + minute <= start
  )
    deny(422, "FARM_TIME");
  const lower = Math.max(start, from),
    upper = Math.min(end, from + minute - 1);
  const token = (at: number) =>
    at +
    "." +
    sign(
      c.env.secret,
      JSON.stringify(["climate", c.params.id, pet, q.device, from, at]),
    );
  let before = upper + 1;
  if (q.cursor !== undefined) {
    if (
      typeof q.cursor !== "string" ||
      !/^\d{1,16}\.[0-9a-f]{64}$/.test(q.cursor)
    )
      deny(422, "INVALID_INPUT");
    before = Number(q.cursor.split(".")[0]);
    if (before < lower || before > upper || !equal(q.cursor, token(before)))
      deny(422, "INVALID_INPUT");
  }
  const result = await sql(
    `select at_ms::text id,device,gateway,at_ms::float8,readings,origin,recorded_ms::float8
     from care_telemetry_raw where pet=$1 and device=$2 and at_ms>=$3 and at_ms<$4 and trusted_field=$6
     order by at_ms desc limit $5`,
    [pet, q.device, lower, before, pageSize + 1, !c.env.local],
  );
  if (!result.length && q.cursor === undefined) deny(404, "NOT_FOUND");
  const items = result.slice(0, pageSize);
  return {
    items,
    next_cursor:
      result.length > pageSize ? token(items[pageSize - 1].at_ms) : null,
  };
}

// No writable evidence links or raw clips leave the private store. The IDs
// below join the original device, job, receipt and observation for an audit.
export async function careHistory(c: Context) {
  const {
    sql,
    params: { id },
    query,
    now,
  } = c;
  if (!["admin", "vet", "keeper"].includes(c.staff?.actor ?? ""))
    deny(403, "FORBIDDEN");
  if (
    Object.keys(query).some(
      (k) => !["day", "device", "minute_ms", "cursor"].includes(k),
    )
  )
    deny(422, "INVALID_INPUT");
  const raw =
    query.device !== undefined ||
    query.minute_ms !== undefined ||
    query.cursor !== undefined;
  const a = await one(
    sql,
    `select a.id,a.tag,a.pet,a.started_ms::float8,a.ended_ms::float8,b.name batch,b.mode
   from farm_animals a join farm_batches b on b.id=a.batch_id where a.id=$1 and ($2::boolean or a.state='active')`,
    [id, c.staff!.actor === "admin"],
  );
  const until = Math.min(now, a.ended_ms ?? now),
    selected = query.day ?? day(until);
  if (
    typeof selected !== "string" ||
    !/^\d{4}-\d\d-\d\d$/.test(selected) ||
    !Number.isFinite(Date.parse(selected)) ||
    day(Date.parse(selected)) !== selected ||
    selected < day(a.started_ms) ||
    selected > day(until)
  )
    deny(422, "FARM_TIME");
  const end = Math.min(Date.parse(selected) + DAY - 1, until);
  // Resolve the occupant from the animal, never from query parameters. A
  // verified field animal cannot expose the simulator's pre-attestation data.
  const [match] =
    a.pet && c.env.local === (a.mode === "simulation")
      ? await sql(
          `select f.verified_ms::float8 from pets p left join farm_verified_residents f on f.pet=p.id
     where p.id=$1 and (($2='simulation' and f.pet is null) or
        ($2='real' and f.habitat_id=p.habitat and f.verified_ms<=$3))`,
          [a.pet, a.mode, end],
        )
      : [];
  const linked = !!match;
  const earliest = Math.max(a.started_ms, match?.verified_ms ?? a.started_ms),
    start = Math.max(Date.parse(selected), earliest);
  if (raw) {
    if (!linked) deny(404, "NOT_FOUND");
    return readings(c, a.pet, start, end);
  }
  // An animal may leave partway through a minute. The minute projection can
  // then point at a later reading. Re-project just that one boundary bucket.
  const lastBucket = Math.floor(end / minute) * minute;
  const days = linked
    ? await sql(
        `select distinct to_char(to_timestamp(at_ms/1000.0) at time zone 'UTC','YYYY-MM-DD') as day from (
   select at_ms from care_telemetry where pet=$1 and trusted_field=$4 and at_ms between $2 and $3
   union all select at_ms from care_telemetry_raw where pet=$1 and trusted_field=$4 and at_ms between greatest($2,($3::bigint/60000)*60000) and $3
   union all select due_ms from slots where pet=$1 and kind='meal' and not retired and due_ms between $2 and $3
 ) h order by day desc limit 120`,
        [a.pet, earliest, until, !c.env.local],
      )
    : [];
  const samples = linked
    ? await sql(
        `select device,gateway,at_ms::float8,readings from (
           select device,gateway,at_ms,readings from care_telemetry where pet=$1 and trusted_field=$5 and at_ms>=$2 and at_ms<$3
           union all
           (select distinct on(device) device,gateway,at_ms,readings from care_telemetry_raw
           where pet=$1 and trusted_field=$5 and at_ms between greatest($2,$3) and $4 order by device,at_ms desc)
         ) m order by at_ms desc,device`,
        [a.pet, start, lastBucket, end, !c.env.local],
      )
    : [];
  const analyses = [];
  for (const device of new Set(samples.map((r) => r.device))) {
    const rows = samples.filter((r) => r.device === device).slice(0, 61);
    const view = assess(rows, end);
    analyses.push({
      device,
      model: "mad-1",
      advice: view.advice,
      status: view.status,
      source_ms: rows.map((r) => r.at_ms),
    });
  }
  const meals = linked
    ? await sql(
        `select s.id slot,s.due_ms::float8,j.id job,j.state,j.served_ms::float8,
  case when j.state='served' and l.job is not null and j.served_ms<=$4 then true else false end verified,
  h.grams,d.device_id device,d.ack_ms::float8,mp.job is not null manual,
  x.source execution_source,r.id receipt,p.source media_source,f.camera,f.source_sha256,
  v.result review,v.actor reviewer,v.resolved_ms::float8,v.evidence review_evidence,
  o.outcome,o.observed_ms::float8,o.actor observer,o.evidence observation
 from slots s left join jobs j on j.slot=s.id and j.pet=s.pet
 left join ledger l on l.job=j.id and l.kind='served' and l.units=1 and l.ts<=$4
 left join hopper_dispenses h on h.job=j.id and h.pet=s.pet
 left join device_commands d on d.source='job' and d.source_id=j.id
 left join manual_proofs mp on mp.job=j.id left join meal_execution_provenance x on x.job=j.id
 left join receipts r on r.job=j.id left join receipt_provenance p on p.receipt=r.id and p.job=j.id
 left join field_media_evidence f on f.receipt=r.id and f.command_id=x.execution_ref
 left join care_verifications v on v.job=j.id left join meal_observations o on o.job=j.id
 where s.pet=$1 and s.kind='meal' and not s.retired and s.due_ms between $2 and $3 order by s.due_ms`,
        [a.pet, start, end, now],
      )
    : [];
  return {
    mode: a.mode,
    batch: a.batch,
    tag: a.tag,
    from_day: day(a.started_ms),
    until_day: day(until),
    selected,
    linked,
    days: days.map((r) => r.day),
    samples,
    analyses,
    meals,
  };
}
