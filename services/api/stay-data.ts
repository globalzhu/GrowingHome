import type { Row, SQL } from "./db";
import { DAY, day, one, notice, type Context } from "./base";
import { guardianEligible } from "./growth";
import { refundStay } from "./stay-payments";

export const HOUR = 3600000;
export const agreement = "stay-local-v1";
export const prices = (nights: number) => ({
  transport_minor: 1200,
  insurance_minor: 500,
  food_minor: 300 * nights,
  deposit_minor: 5000,
  total_minor: 6700 + 300 * nights,
});
export const enabled = (access: Row, local: boolean) =>
  local &&
  access.enabled &&
  access.agreement &&
  access.transport &&
  access.accident &&
  access.liability &&
  !!access.hotline;
export const settings = (sql: SQL) =>
  one(
    sql,
    `select f.enabled,a.agreement,a.transport,a.accident,a.liability,a.rabbit_cases,a.hotline
 from flags f cross join stay_access a where f.name='sleepovers' and a.singleton`,
  );
export const speciesAllowed = (species: string, rabbits: boolean) =>
  species === "dog" || species === "cat" || (rabbits && species === "rabbit");
export const residents = `select p.id,p.name,p.species,p.health,p.maintenance,p.policy,p.fault,p.stay_approved,
 coalesce(c.adult,false) adult,coalesce(c.stable,false) stable,coalesce(c.individual,false) individual,
 coalesce(c.monthly_limit,0) monthly_limit from pets p left join stay_clearances c on c.pet=p.id and c.species=p.species`;
export function cleared(r: Row, access: Row) {
  return !!(
    speciesAllowed(r.species, access.rabbit_cases) &&
    r.stay_approved &&
    r.adult &&
    r.stable &&
    (r.species === "dog" || r.individual) &&
    r.monthly_limit > 0
  );
}
export async function qualification(
  sql: SQL,
  now: number,
  access: Row,
  owner: string,
  pet: string,
  certificate?: string,
) {
  const r = await one(
    sql,
    `select p.*,u.adult member_adult,u.guest,u.deletion_ms,u.identity_checked,
 exists(select 1 from customer_bans x where x.user_id=u.id) banned,
 a.certificate,a.started,coalesce(b.points,0) points
 from (${residents}) p cross join users u
 left join adoptions a on a.pet=p.id and a.user_id=u.id and a.active
 left join bonds b on b.pet=p.id and b.user_id=u.id where u.id=$1 and p.id=$2`,
    [owner, pet],
  );
  const eligible_ms = Number(r.started ?? 0) + 60 * DAY;
  const reason = !access.enabled
    ? "FEATURE_CLOSED"
    : r.guest || !r.member_adult || r.deletion_ms != null || r.banned
      ? "ADULT_REQUIRED"
      : !speciesAllowed(r.species, access.rabbit_cases)
        ? "VET_CLEARANCE_REQUIRED"
        : !r.identity_checked
          ? "IDENTITY_REQUIRED"
          : !r.certificate ||
              (certificate && certificate !== r.certificate) ||
              eligible_ms > now ||
              !guardianEligible(r.points)
            ? "GUARDIAN_REQUIRED"
            : !cleared(r, access)
              ? "VET_CLEARANCE_REQUIRED"
              : r.health !== "active" ||
                  r.maintenance ||
                  r.fault !== "none" ||
                  r.policy.onboarding_hold
                ? "PET_UNAVAILABLE"
                : null;
  return {
    ...r,
    certificate: r.certificate,
    monthly_limit: r.monthly_limit,
    reason,
    eligible_ms,
  };
}

// Re-evaluate the calendar against both booked and real departures. A delayed
// handoff cannot squeeze an extra departure into the following 14 days.
export async function conflict(
  sql: SQL,
  pet: string,
  owner: string,
  start: number,
  end: number,
  limit: number,
  except?: string,
  departing = false,
) {
  const rows = await sql(
    `select a.pet,a.owner_id,a.state,a.departure_ms,coalesce(a.departure_ms,p.starts_ms) t,
 coalesce(p.returned_ms,p.ends_ms,a.departure_ms+172800000) until_ms
 from applications a left join stay_plans p on p.application=a.id
 where a.kind='sleepovers' and (a.pet=$1 or a.owner_id=$2) and a.state<>'declined'
 and (a.departure_ms is not null or a.state in ('submitted','approved','ready','away'))
 and ($3::text is null or a.id<>$3)`,
    [pet, owner, except ?? null],
  );
  let month = 0,
    near = false;
  for (const r of rows) {
    if (
      r.state === "away" ||
      (r.t != null && Number(r.t) < end && Number(r.until_ms) > start)
    )
      return "STAY_CONFLICT";
    if (r.pet !== pet || r.t == null) continue;
    // A future trip can still move within its handoff window. Once the
    // earlier trip has left, enforce fourteen full days between actual
    // handoffs, down to the millisecond, without blocking the earlier one.
    const other = Number(r.t),
      slack = 2 * HOUR - 1;
    const possibleGap =
      other > start
        ? other - start + (r.departure_ms == null ? slack : 0)
        : start - other + (departing ? 0 : slack);
    if (possibleGap < 14 * DAY) near = true;
    if (day(Number(r.t)).slice(0, 7) === day(start).slice(0, 7)) month++;
  }
  if (month >= limit) return "STAY_MONTHLY_LIMIT";
  return near ? "STAY_COOLDOWN" : null;
}

export const stayRows = `select a.id,a.owner_id,a.state,a.pet,a.ts,a.departure_ms,a.household_checked,a.insured,a.deposit_checked,
 p.name,sp.*,coalesce(f.amount_minor,0) paid_minor,coalesce(r.amount_minor,0) refunded_minor
 from applications a join pets p on p.id=a.pet left join stay_plans sp on sp.application=a.id
 left join stay_finance_entries f on f.order_id=a.id and f.kind='payment'
 left join stay_finance_entries r on r.order_id=a.id and r.kind='refund'
 where a.kind='sleepovers'`;
export function loadStay(sql: SQL, id: string, owner?: string) {
  return one(
    sql,
    stayRows +
      " and a.id=$1 and ($2::text is null or a.owner_id=$2) for update of a",
    [id, owner ?? null],
  );
}
export async function canContinue(
  sql: SQL,
  now: number,
  access: Row,
  r: Row,
  depart = false,
) {
  if (!r.application || !r.certificate) return "STAY_NOT_READY";
  const eligible = await qualification(
    sql,
    now,
    access,
    r.owner_id,
    r.pet,
    r.certificate,
  );
  if (eligible.reason) return eligible.reason;
  if (
    depart
      ? now < Number(r.starts_ms) || now >= Number(r.starts_ms) + 2 * HOUR
      : now >= Number(r.starts_ms)
  )
    return "STAY_HANDOFF_WINDOW";
  return conflict(
    sql,
    r.pet,
    r.owner_id,
    depart ? now : Number(r.starts_ms),
    Number(r.ends_ms),
    eligible.monthly_limit,
    r.id,
    depart,
  );
}

export async function tell(sql: SQL, r: Row, kind: string, now: number) {
  if (
    (
      await sql(
        `select 1 from users u where u.id=$1 and not u.guest and u.deletion_ms is null
 and not exists(select 1 from customer_bans b where b.user_id=u.id)`,
        [r.owner_id],
      )
    ).length
  )
    await notice(sql, r.owner_id, "stay." + kind, r.id, now, r.pet);
}
const time = (v: unknown) => (v == null ? null : Number(v));
export function checkState(r: Row, now: number, didCheck: boolean) {
  const away = r.state === "away",
    end = time(r.ends_ms);
  const due = away
    ? Math.max(
        Number(r.departure_ms ?? 0) + 6 * HOUR,
        Math.floor(now / DAY) * DAY + 9 * HOUR,
      )
    : null;
  return {
    overdue: away && end !== null && end <= now,
    missing_checkin: due !== null && due <= now && !didCheck,
    can_checkin: away && !didCheck,
    checkin_due_ms: didCheck ? null : due,
  };
}
export async function describe(c: Context, r: Row, access: Row) {
  const { sql, now } = c,
    legacy = !r.application;
  const owner = !!c.user && c.user.id === r.owner_id;
  const ops = c.staff && ["admin", "operations"].includes(c.staff.actor);
  const entries = await sql(
    `select c.id,c.body,c.ts,p.day,p.checkin is not null has_photo from checkins c
 left join stay_photos p on p.checkin=c.id where c.application=$1 order by c.ts desc,c.id`,
    [r.id],
  );
  const checkins = entries.map((x) => ({
    id: x.id,
    body: x.body,
    day: x.day ?? day(Number(x.ts)),
    created_ms: Number(x.ts),
    has_photo: x.has_photo,
  }));
  const canPay =
    r.state === "approved" &&
    !legacy &&
    !(await canContinue(sql, now, access, r));
  const go =
    r.state === "ready" &&
    !legacy &&
    r.paid_minor > 0 &&
    !(await canContinue(sql, now, access, r, true));
  const fees = {
    transport_minor: r.transport_minor ?? 0,
    insurance_minor: r.insurance_minor ?? 0,
    food_minor: r.food_minor ?? 0,
    deposit_minor: r.deposit_minor ?? 0,
  };
  return {
    id: r.id,
    pet: r.pet,
    name: r.name,
    state: r.state,
    created_ms: Number(r.ts),
    starts_ms: time(r.starts_ms),
    ends_ms: time(r.ends_ms),
    departure_ms: time(r.departure_ms),
    returned_ms: time(r.returned_ms),
    reviewed_ms: time(r.reviewed_ms),
    nights: legacy ? 0 : (Number(r.ends_ms) - Number(r.starts_ms)) / DAY,
    fees: {
      ...fees,
      total_minor: Object.values(fees).reduce((x, y) => x + y, 0),
    },
    paid_minor: r.paid_minor,
    refunded_minor: r.refunded_minor,
    agreement_version: r.agreement_version ?? "",
    accepted_ms: time(r.accepted_ms),
    questionnaire: owner || ops ? (r.questionnaire ?? null) : null,
    household: r.household_checked,
    video: !!r.video,
    accident: !!r.accident_policy,
    liability: !!r.liability_policy,
    reason: owner || ops ? (r.reason ?? null) : null,
    hotline: r.state === "away" ? (r.hotline ?? null) : null,
    collar: r.collar ?? "unknown",
    collar_ms: time(r.collar_ms),
    ...checkState(
      r,
      now,
      checkins.some((x) => x.day === day(now)),
    ),
    can_pay: canPay,
    can_cancel: ["submitted", "approved", "ready"].includes(r.state),
    can_depart: go,
    legacy,
    checkins,
  };
}

export async function decline(
  sql: SQL,
  r: Row,
  now: number,
  reason: string,
  notify = true,
) {
  const changed = await sql(
    "update applications set state='declined',deposit_checked=false where id=$1 and kind='sleepovers' and state in ('submitted','approved','ready') and departure_ms is null returning id",
    [r.id],
  );
  if (!changed.length) return;
  await sql(
    `update stay_plans set reason=$2,reviewed_ms=coalesce(reviewed_ms,$3),phone=null,address=null where application=$1`,
    [r.id, reason, now],
  );
  await refundStay(sql, r.id, now, "cancelled");
  if (notify) await tell(sql, r, "declined", now);
}
export async function cancelStays(
  sql: SQL,
  now: number,
  reason: string,
  where: {
    owner?: string;
    pet?: string;
    certificate?: string;
    silent?: boolean;
  } = {},
) {
  const rows = await sql(
    stayRows +
      ` and a.state in ('submitted','approved','ready')
 and ($1::text is null or a.owner_id=$1) and ($2::text is null or a.pet=$2) and ($3::text is null or sp.certificate=$3) order by a.id for update of a`,
    [where.owner ?? null, where.pet ?? null, where.certificate ?? null],
  );
  for (const r of rows) await decline(sql, r, now, reason, !where.silent);
}
export async function stayTick(sql: SQL, now: number) {
  const rows = await sql(
    `select a.id,a.owner_id,a.pet,a.departure_ms,a.state,p.starts_ms,p.ends_ms,
 exists(select 1 from stay_photos h where h.application=a.id and h.day=$2) done
 from applications a join stay_plans p on p.application=a.id where a.kind='sleepovers'
 and (a.state='away' or (a.state in ('submitted','approved') and p.starts_ms<=$1) or (a.state='ready' and p.starts_ms+7200000<=$1))`,
    [now, day(now)],
  );
  for (const r of rows) {
    if (r.state !== "away") {
      await decline(sql, r, now, "STAY_HANDOFF_WINDOW");
      continue;
    }
    const due = checkState(r, now, r.done);
    if (due.overdue) await tell(sql, r, "overdue", now);
    else if (due.missing_checkin) await tell(sql, r, "checkin_due", now);
  }
}
