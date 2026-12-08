import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, notice, ok, one, uuid } from "./base";
import type { Row, SQL } from "./db";
import { guardianEligible } from "./growth";
import { closeResident } from "./departures";
import { textFlags } from "./room-chat";

const profiles = `select p.id,p.name,p.species,p.health,
  coalesce(r.rescue,false) rescue,coalesce(r.adoptable,false) adoptable,
  exists(select 1 from applications a where a.kind='real_adoption' and a.pet=p.id and a.state='approved') reserved
  from pets p left join placement_profiles r on r.pet=p.id`;
const candidate = (p: Row) => ["dog", "cat"].includes(p.species);
function eligibility(p: Row, enabled: boolean) {
  if (!enabled) return "FEATURE_CLOSED";
  if (!candidate(p) || !p.rescue || !p.adoptable) return "PLACEMENT_INELIGIBLE";
  if (p.health !== "active") return "PET_UNAVAILABLE";
  return null;
}
async function access(c: Context) {
  const a = await one(
    c.sql,
    `select f.enabled,s.qualified from flags f cross join placement_access s
    where f.name='real_adoption' and s.singleton`,
  );
  return {
    enabled: c.env.local && a.enabled && a.qualified,
    simulation: c.env.local,
    qualified: a.qualified,
  };
}
async function queue(sql: SQL, pet: string) {
  const rows = await sql(
    `select a.id,a.state,a.ts::float8 as ts,u.nickname,
    r.reason,r.reviewed_ms::float8 as reviewed_ms,r.completed_ms::float8 as completed_ms,
    coalesce(b.points,0) as bond,coalesce(r.guardian,false) as guardian,
    coalesce(u.adult and not u.guest and u.deletion_ms is null and f.active and f.certificate=r.certificate,false) as valid
    from applications a join users u on u.id=a.owner_id
    left join placement_reviews r on r.application=a.id
    left join adoptions f on f.user_id=u.id and f.pet=a.pet
    left join bonds b on b.user_id=u.id and b.pet=a.pet
    where a.kind='real_adoption' and a.pet=$1 order by a.ts,a.id`,
    [pet],
  );
  const priority = (x: Row) =>
    x.state === "approved"
      ? 0
      : x.state === "submitted"
        ? x.valid
          ? x.guardian
            ? 1
            : 2
          : 3
        : 4;
  return rows
    .map<Row>(({ bond, ...r }) => ({
      ...r,
      guardian: r.valid ? guardianEligible(bond) : r.guardian,
    }))
    .sort((a, b) => priority(a) - priority(b));
}
export async function placements(op: Op, c: Context) {
  const {
    sql,
    params: { id },
    body: b,
    now,
    user,
  } = c;
  if (op === "placementAccess") {
    if (b.enabled && (!b.qualified || !c.env.local))
      deny(409, "PLACEMENT_ACCESS_REQUIRED");
    await sql(
      "update placement_access set qualified=$1,changed_ms=$2,actor=$3 where singleton",
      [b.enabled && b.qualified, now, c.staff!.actor],
    );
    await sql("update flags set enabled=$1 where name='real_adoption'", [
      b.enabled,
    ]);
    return ok;
  }
  if (op === "setPlacementProfile") {
    if (!c.env.local) deny(409, "FEATURE_CLOSED");
    const p = await one(sql, "select species,health from pets where id=$1", [
      id,
    ]);
    if (!candidate(p) || p.health === "departed" || (b.adoptable && !b.rescue))
      deny(409, "PLACEMENT_INELIGIBLE");
    await sql(
      `insert into placement_profiles(pet,rescue,adoptable,changed_ms,actor) values($1,$2,$3,$4,$5)
      on conflict(pet) do update set rescue=excluded.rescue,adoptable=excluded.adoptable,changed_ms=excluded.changed_ms,actor=excluded.actor`,
      [id, b.rescue, b.adoptable, now, c.staff!.actor],
    );
    return ok;
  }
  if (op === "placementDesk") {
    const config = await access(c),
      items: Row[] = [{ type: "access", id: "placement-access", ...config }];
    for (const p of await sql(profiles + " order by p.name,p.id")) {
      const applications = await queue(sql, p.id);
      if (!candidate(p) && !applications.length) continue;
      items.push({
        ...p,
        type: "resident",
        ...config,
        eligible: eligibility(p, config.enabled) === null,
        applications,
      });
    }
    return { items };
  }
  if (op === "withdrawPlacement") {
    const row = await one(
      sql,
      "select state from applications where id=$1 and owner_id=$2 and kind='real_adoption' for update",
      [id, user!.id],
    );
    if (row.state === "withdrawn") return ok;
    if (!["submitted", "approved"].includes(row.state))
      deny(409, "INVALID_TRANSITION");
    await sql("update applications set state='withdrawn' where id=$1", [id]);
    return ok;
  }
  if (op !== "placementStatus" && op !== "applyAdoption") return;
  const config = await access(c);
  const p = await one(sql, profiles + " where p.id=$1 for update of p", [id]);
  const [family] = await sql(
    `select a.certificate,coalesce(b.points,0) as bond from adoptions a
      left join bonds b on b.user_id=a.user_id and b.pet=a.pet
      where a.user_id=$1 and a.pet=$2 and a.active`,
    [user!.id, id],
  );
  const guardian = !!family && guardianEligible(family.bond);
  const applications = await sql(
    `select a.id,a.state,a.ts::float8 as ts,r.reason,
    r.reviewed_ms::float8 as reviewed_ms,r.completed_ms::float8 as completed_ms
    from applications a left join placement_reviews r on r.application=a.id
    where a.owner_id=$1 and a.pet=$2 and a.kind='real_adoption' order by a.ts desc,a.id`,
    [user!.id, id],
  );
  const pending = applications.find((a) =>
    ["submitted", "approved"].includes(a.state),
  );
  const blocker =
    eligibility(p, config.enabled) ??
    (user!.deletion_ms != null
      ? "DELETION_PENDING"
      : !user!.adult
        ? "ADULT_REQUIRED"
        : !family
          ? "ADOPTION_REQUIRED"
          : p.reserved
            ? "PLACEMENT_RESERVED"
            : null);
  if (op === "placementStatus")
    return {
      pet: id,
      simulation: config.simulation,
      enabled: config.enabled,
      guardian,
      blocker,
      applications,
    };
  if (blocker && blocker !== "PLACEMENT_RESERVED")
    deny(
      ["DELETION_PENDING", "ADULT_REQUIRED", "ADOPTION_REQUIRED"].includes(
        blocker,
      )
        ? 403
        : 409,
      blocker,
    );
  if (pending) return { id: pending.id, state: pending.state };
  if (p.reserved) deny(409, "PLACEMENT_RESERVED");
  const application = uuid();
  await sql(
    "insert into applications(id,owner_id,pet,kind,state,ts) values($1,$2,$3,'real_adoption','submitted',$4)",
    [application, user!.id, id, now],
  );
  await sql(
    "insert into placement_reviews(application,certificate,guardian) values($1,$2,$3)",
    [application, family.certificate, guardian],
  );
  return { id: application, state: "submitted" };
}

// Keep the older generic transition endpoint subject to the same checks as
// the placement desk. No transition ever calls an external shelter or registry.
export async function movePlacement(c: Context, a: Row) {
  const { sql, body: b, now } = c,
    role = c.staff!.actor;
  if (!["admin", "operations"].includes(role)) deny(403, "FORBIDDEN");
  if (!c.env.local) deny(409, "FEATURE_CLOSED");
  const p = await one(sql, profiles + " where p.id=$1 for update of p", [
    a.pet,
  ]);
  if (!(
    (a.state === "submitted" && ["approved", "declined"].includes(b.state)) ||
    (a.state === "approved" && ["completed", "declined"].includes(b.state))
  ))
    deny(409, "INVALID_TRANSITION");
  if (b.state === "declined") {
    if (!b.reason) deny(422, "PLACEMENT_REASON_REQUIRED");
    if (textFlags(b.reason).length) deny(422, "REVIEW_OFFICIAL_TEXT");
    await sql(
      `insert into placement_reviews(application,guardian,reviewed_ms,reviewed_by,reason)
      values($1,false,$2,$3,$4) on conflict(application) do update set reviewed_ms=$2,reviewed_by=$3,reason=$4`,
      [a.id, now, role, b.reason],
    );
  } else {
    const blocker = eligibility(p, (await access(c)).enabled);
    if (blocker) deny(409, blocker);
    const candidates = await queue(sql, a.pet),
      applicant = candidates.find((r) => r.id === a.id);
    if (!applicant?.valid) deny(409, "PLACEMENT_RELATIONSHIP_CHANGED");
    if (b.state === "approved") {
      if (!b.local_reviewed) deny(422, "PLACEMENT_REVIEW_REQUIRED");
      if (p.reserved) deny(409, "PLACEMENT_RESERVED");
      if (
        !applicant.guardian &&
        candidates.some((r) => r.state === "submitted" && r.guardian && r.valid)
      )
        deny(409, "GUARDIAN_PENDING");
      await sql(
        "update placement_reviews set reviewed_ms=$2,reviewed_by=$3,guardian=$4 where application=$1",
        [a.id, now, role, applicant.guardian],
      );
    } else {
      if (
        applicant.reviewed_ms == null ||
        !b.handoff_verified ||
        b.confirm_name !== p.name
      )
        deny(422, "HANDOFF_CONFIRMATION_REQUIRED");
      await sql(
        "update placement_reviews set completed_ms=$2,handed_over_by=$3 where application=$1",
        [a.id, now, role],
      );
    }
  }
  // Mark the chosen application first so the departure transaction declines
  // only the competing applications. A failed welfare check rolls back both.
  await sql("update applications set state=$1 where id=$2", [b.state, a.id]);
  if (b.state === "completed") await closeResident(c, a.pet, "adopted", "");
  await notice(sql, a.owner_id, "placement." + b.state, a.id, now, a.pet);
  return ok;
}
