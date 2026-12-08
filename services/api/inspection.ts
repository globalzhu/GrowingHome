import type { Op } from "../../packages/contracts/registry";
import { DAY, day, deny, one, sha, uuid, type Context } from "./base";
import type { Row } from "./db";
import { storeCarePhoto } from "./care-photos";

const halfDay = DAY / 2;
const lease = 30 * 60_000;
const fields = ["water", "food", "environment", "resident"] as const;
const startOfDay = (now: number) => Date.parse(day(now) + "T00:00:00Z");

// A disconnected staff session cannot hold a veterinary case. No staff
// cookie, session digest or evidence bytes are returned to either desk.
const reviewState = `case when v.closed_ms is not null then 'closed'
  when v.claim_until_ms>$1 and exists(select 1 from staff_sessions s
    where s.token=v.claim_session and s.expires>$1) then 'claimed' else 'open' end`;

export async function inspectionItems(c: Context) {
  const { sql, now, staff } = c;
  const keeper = staff?.actor === "keeper" || staff?.actor === "admin";
  const vet = staff?.actor === "vet" || staff?.actor === "admin";
  if (!keeper && !vet) deny(403, "FORBIDDEN");
  const today = day(now),
    midnight = startOfDay(now);
  const items: Row[] = [];
  const cases = await sql(
    `select r.id,r.pet,p.name,r.day,r.shift,r.note,r.checks,r.photo_id,
       r.created_ms::float8 as created_ms, ${reviewState} as state,
       v.claim_session=$2 as mine,v.claim_until_ms::float8 as claim_until_ms,
       v.closed_ms::float8 as closed_ms,v.resolution
       from vet_cases v join inspection_reports r on r.id=v.report_id
       join pets p on p.id=r.pet
       where v.closed_ms is null or v.closed_ms>=$3
       order by (v.closed_ms is not null),r.created_ms,r.id`,
    [now, staff!.token, midnight],
  );
  if (vet) {
    for (const r of cases)
      items.push({
        ...r,
        kind: "vet_case",
        type: "vet_case",
        due_ms: r.created_ms,
        mine: r.state === "claimed" && !!r.mine,
        claim_until_ms: r.state === "claimed" ? r.claim_until_ms : null,
      });
  }
  if (!keeper) return items;
  const pets = await sql(
    "select id,name,health from pets where health<>'departed' order by name,id",
  );
  const reports = await sql(
    `select id,pet,shift,note,checks,photo_id,created_ms::float8 as created_ms
       from inspection_reports where day=$1 and shift is not null`,
    [today],
  );
  for (const p of pets) {
    // A single always-available reporting action per resident, independent
    // of either scheduled round. Off-site animals have no room check.
    items.push({
      id: "incident:" + p.id,
      kind: "incident",
      type: "incident",
      state: "available",
      pet: p.id,
      name: p.name,
      day: today,
      due_ms: now,
      recent: vet
        ? []
        : cases
            .filter((r) => r.pet === p.id && r.shift == null)
            .map((r) => ({
              id: r.id,
              state: r.state,
              created_ms: r.created_ms,
            })),
    });
    if (p.health === "away") continue;
    for (const shift of ["am", "pm"]) {
      const starts = midnight + (shift === "pm" ? halfDay : 0),
        due = starts + halfDay;
      const record = reports.find((r) => r.pet === p.id && r.shift === shift);
      const linked = record && cases.find((r) => r.id === record.id);
      items.push({
        id: ["inspection", today, p.id, shift].join(":"),
        type: "inspection",
        kind: "inspection",
        pet: p.id,
        name: p.name,
        day: today,
        shift,
        starts_ms: starts,
        due_ms: due,
        state: record
          ? "done"
          : now < starts
            ? "upcoming"
            : now >= due
              ? "expired"
              : "open",
        photo_id: record?.photo_id ?? null,
        checks: record?.checks ?? null,
        note: record?.note ?? null,
        completed_ms: record?.created_ms ?? null,
        case_state: linked?.state ?? null,
      });
    }
  }
  return items;
}

async function report(c: Context, scheduled: boolean) {
  const {
    sql,
    now,
    staff,
    params: { id: pet },
    body: b,
  } = c;
  if (staff?.actor !== "keeper" && staff?.actor !== "admin")
    deny(403, "FORBIDDEN");
  const kind = scheduled ? "inspection" : "incident";
  const checks = scheduled
    ? Object.fromEntries(fields.map((key) => [key, b.checks?.[key]]))
    : null;
  if (checks && fields.some((key) => !["ok", "issue"].includes(checks[key])))
    deny(422, "INCOMPLETE_INSPECTION");
  const issue = !scheduled || Object.values(checks!).includes("issue");
  const note = b.note.trim();
  if (issue && !note) deny(422, "INCIDENT_NOTE_REQUIRED");
  const digest = sha(
    JSON.stringify([
      staff!.actor,
      kind,
      pet,
      b.day ?? null,
      b.shift ?? null,
      checks,
      note,
      sha(b.photo_base64),
    ]),
  );
  // Identical network retries return the original receipt even after shift
  // rollover. A changed request or a different key for the same round fails.
  const [prior] = await sql(
    "select id,request_hash,photo_id,issue from inspection_reports where request_id=$1",
    [b.request_id],
  );
  if (prior) {
    if (prior.request_hash !== digest) deny(409, "REPORT_REQUEST_REUSED");
    return {
      id: prior.id,
      photo_id: prior.photo_id,
      case_id: prior.issue ? prior.id : null,
    };
  }
  const current = await one(
    sql,
    "select health from pets where id=$1 for update",
    [pet],
  );
  if (current.health === "departed" || (scheduled && current.health === "away"))
    deny(409, "PET_UNAVAILABLE");
  const today = day(now);
  if (scheduled) {
    const starts = startOfDay(now) + (b.shift === "pm" ? halfDay : 0);
    if (b.day > today || (b.day === today && now < starts))
      deny(409, "INSPECTION_NOT_STARTED");
    if (b.day < today || now >= starts + halfDay)
      deny(409, "INSPECTION_EXPIRED");
    const [done] = await sql(
      "select 1 from inspection_reports where pet=$1 and day=$2 and shift=$3",
      [pet, today, b.shift],
    );
    if (done) deny(409, "INSPECTION_ALREADY_DONE");
  }
  const id = uuid();
  const photo = await storeCarePhoto(c, b.photo_base64, pet, kind);
  const [saved] = await sql(
    `insert into inspection_reports
      (id,request_id,request_hash,pet,day,shift,checks,issue,note,photo_id,created_ms,actor)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      on conflict do nothing returning id`,
    [
      id,
      b.request_id,
      digest,
      pet,
      today,
      scheduled ? b.shift : null,
      checks ? JSON.stringify(checks) : null,
      issue,
      note,
      photo,
      now,
      staff!.actor,
    ],
  );
  if (!saved) deny(409, "REPORT_CONFLICT");
  if (issue) await sql("insert into vet_cases(report_id) values($1)", [id]);
  return { id, photo_id: photo, case_id: issue ? id : null };
}

async function review(c: Context, close: boolean) {
  const {
    sql,
    now,
    staff,
    params: { id },
    body: b,
  } = c;
  if (staff?.actor !== "vet" && staff?.actor !== "admin")
    deny(403, "FORBIDDEN");
  const row = await one(
    sql,
    `select v.*, ${reviewState} as state from vet_cases v where v.report_id=$2 for update`,
    [now, id],
  );
  const mine = row.claim_session === staff!.token;
  if (row.state === "closed") {
    if (close && mine && row.resolution === b.resolution.trim())
      return { id, state: "closed", closed_ms: Number(row.closed_ms) };
    deny(409, "CASE_CLOSED");
  }
  if (row.state === "claimed" && !mine) deny(409, "CASE_CLAIMED");
  if (close) {
    if (row.state !== "claimed")
      deny(409, row.claim_session ? "CLAIM_EXPIRED" : "CLAIM_REQUIRED");
    const resolution = b.resolution.trim();
    if (!resolution) deny(422, "RESOLUTION_REQUIRED");
    await sql(
      "update vet_cases set resolution=$1,closed_ms=$2,closed_by=$3 where report_id=$4",
      [resolution, now, staff!.actor, id],
    );
    return { id, state: "closed", closed_ms: now };
  }
  if (row.state === "claimed")
    return { id, state: "claimed", claim_until_ms: Number(row.claim_until_ms) };
  const until = Math.min(now + lease, Number(staff!.expires));
  await sql(
    "update vet_cases set claim_session=$1,claimed_ms=$2,claim_until_ms=$3 where report_id=$4",
    [staff!.token, now, until, id],
  );
  return { id, state: "claimed", claim_until_ms: until };
}

export async function inspection(op: Op, c: Context) {
  switch (op) {
    case "vetAlerts":
      return one(
        c.sql,
        `select count(*)::int as open from vet_cases v where v.closed_ms is null and (${reviewState})='open'`,
        [c.now],
      );
    case "inspectionDesk":
      return { items: await inspectionItems(c) };
    case "submitInspection":
      return report(c, true);
    case "reportIncident":
      return report(c, false);
    case "claimIncident":
      return review(c, false);
    case "closeIncident":
      return review(c, true);
  }
}
