import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, one, deny, ok, sha, uuid } from "./base";
import type { Row } from "./db";
import {
  HOUR,
  agreement,
  prices,
  settings,
  enabled,
  speciesAllowed,
  residents,
  cleared,
  qualification,
  conflict,
  stayRows,
  loadStay,
  describe,
  canContinue,
  tell,
  cancelStays,
  decline,
} from "./stay-data";
import { normalizePrivatePhoto } from "./care-photos";
import { chargeStay, refundStay } from "./stay-payments";
import { setStatus } from "./welfare-admin";

async function submit(c: Context, access: Row) {
  const { sql, now, body: b, user } = c,
    owner = user!.id;
  const request = sha(JSON.stringify([owner, b.request_id])),
    hash = sha(JSON.stringify(b));
  const [prior] = await sql(
    "select application,request_hash from stay_plans where request_id=$1",
    [request],
  );
  if (prior) {
    if (prior.request_hash !== hash) deny(409, "IDEMPOTENCY_CONFLICT");
    return describe(c, await loadStay(sql, prior.application, owner), access);
  }
  const q = await qualification(sql, now, access, owner, b.pet);
  if (q.reason) deny(409, q.reason);
  if (b.agreement_version !== agreement) deny(409, "STAY_AGREEMENT_CHANGED");
  const start = Date.parse(b.start_day + "T10:00:00Z"),
    end = start + DAY * b.nights;
  if (
    ![5, 6].includes(new Date(start).getUTCDay()) ||
    start < now + DAY ||
    start > now + 90 * DAY
  )
    deny(422, "STAY_DATES");
  const fee = prices(b.nights);
  if (b.expected_total !== fee.total_minor) deny(409, "PRICE_CHANGED");
  const collision = await conflict(
    sql,
    b.pet,
    owner,
    start,
    end,
    q.monthly_limit,
  );
  if (collision) deny(409, collision);
  const id = uuid();
  await sql(
    "insert into applications(id,owner_id,pet,kind,state,ts) values($1,$2,$3,'sleepovers','submitted',$4)",
    [id, owner, b.pet, now],
  );
  await sql(
    `insert into stay_plans(application,request_id,request_hash,starts_ms,ends_ms,transport_minor,insurance_minor,food_minor,
 deposit_minor,certificate,agreement_version,accepted_ms,questionnaire,address,phone,hotline)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)`,
    [
      id,
      request,
      hash,
      start,
      end,
      fee.transport_minor,
      fee.insurance_minor,
      fee.food_minor,
      fee.deposit_minor,
      q.certificate,
      agreement,
      now,
      JSON.stringify(b.questionnaire),
      b.address,
      b.phone,
      access.hotline,
    ],
  );
  await tell(sql, { id, pet: b.pet, owner_id: owner }, "submitted", now);
  return describe(c, await loadStay(sql, id, owner), access);
}

async function recordPhoto(c: Context, r: Row) {
  const { sql, body: b, now } = c,
    hash = sha(JSON.stringify([b.body, b.photo_base64]));
  const [old] = await sql(
    "select request_hash from stay_photos where application=$1 and request_id=$2",
    [r.id, b.request_id],
  );
  if (old) {
    if (old.request_hash !== hash) deny(409, "IDEMPOTENCY_CONFLICT");
    return;
  }
  if (r.state !== "away") deny(409, "STAY_NOT_AWAY");
  if (
    (
      await sql("select 1 from stay_photos where application=$1 and day=$2", [
        r.id,
        day(now),
      ])
    ).length
  )
    deny(409, "ALREADY_CHECKED_IN");
  const photo = await normalizePrivatePhoto(b.photo_base64),
    id = uuid();
  await sql("insert into checkins values($1,$2,$3,$4)", [
    id,
    r.id,
    b.body,
    now,
  ]);
  await sql(
    "insert into stay_photos(checkin,application,day,request_id,request_hash,image) values($1,$2,$3,$4,$5,$6)",
    [id, r.id, day(now), b.request_id, hash, photo],
  );
}

export async function handoff(c: Context, r: Row, access: Row) {
  const { sql, now, body: b } = c;
  if (r.state === b.state) return;
  if (b.state === "away") {
    if (
      r.state !== "ready" ||
      !r.application ||
      !r.household_checked ||
      !r.video ||
      !r.insured ||
      !r.accident_policy ||
      !r.liability_policy ||
      !r.deposit_checked ||
      r.refunded_minor ||
      r.agreement_version !== agreement ||
      r.paid_minor !==
        r.transport_minor + r.food_minor + r.insurance_minor + r.deposit_minor
    )
      deny(409, "STAY_NOT_READY");
    const issue = await canContinue(sql, now, access, r, true);
    if (issue) deny(409, issue);
    await sql(
      "update applications set state='away',departure_ms=$2 where id=$1",
      [r.id, now],
    );
    await sql(
      "update stay_plans set collar='online',collar_ms=$2,hotline=$3 where application=$1",
      [r.id, now, access.hotline],
    );
    await setStatus(c, r.pet, "away", "", Number(r.ends_ms));
  } else if (b.state === "returned" && r.state === "away") {
    await sql(
      "update applications set state='returned',deposit_checked=false where id=$1",
      [r.id],
    );
    await sql(
      "update stay_plans set returned_ms=$2,phone=null,address=null,collar='unknown',collar_ms=null where application=$1",
      [r.id, now],
    );
    await refundStay(sql, r.id, now, "return");
    if (
      (await one(sql, "select health from pets where id=$1", [r.pet]))
        .health !== "departed"
    )
      await setStatus(c, r.pet, "resting");
  } else if (b.state === "completed" && r.state === "returned") {
    await sql("update applications set state='completed' where id=$1", [r.id]);
    await sql("update stay_plans set completed_ms=$2 where application=$1", [
      r.id,
      now,
    ]);
  } else deny(409, "INVALID_TRANSITION");
  await tell(sql, r, b.state, now);
}
async function review(c: Context, r: Row, access: Row) {
  const { sql, now, body: b } = c;
  if (b.decision === "declined") {
    if (r.state === "declined" && b.reason === r.reason) return;
    if (!["submitted", "approved", "ready"].includes(r.state))
      deny(409, "INVALID_TRANSITION");
    await decline(sql, r, now, b.reason);
    return;
  }
  if (
    r.state === "approved" &&
    r.accident_policy === b.accident_policy &&
    r.liability_policy === b.liability_policy
  )
    return;
  if (
    r.state !== "submitted" ||
    !r.questionnaire ||
    !r.accepted_ms ||
    r.agreement_version !== agreement
  )
    deny(409, "STAY_NOT_READY");
  const why = await canContinue(sql, now, access, r);
  if (why) deny(409, why);
  await sql(
    "update stay_plans set accident_policy=$2,liability_policy=$3,video=true,reviewed_ms=$4 where application=$1",
    [r.id, b.accident_policy, b.liability_policy, now],
  );
  await sql(
    "update applications set state='approved',household_checked=true,insured=true where id=$1",
    [r.id],
  );
  await tell(sql, r, "approved", now);
}
async function clearance(c: Context, access: Row) {
  const {
    body: b,
    sql,
    params: { id },
    now,
  } = c;
  const p = await one(sql, "select species,health from pets where id=$1", [id]);
  if (
    b.approved &&
    (!speciesAllowed(p.species, access.rabbit_cases) ||
      !b.adult ||
      !b.stable ||
      b.monthly_limit === 0 ||
      p.health !== "active" ||
      (p.species !== "dog" && !b.individual))
  )
    deny(409, "VET_CLEARANCE_REQUIRED");
  await sql(
    `insert into stay_clearances(pet,species,adult,stable,individual,monthly_limit,reviewed_ms) values($1,$2,$3,$4,$5,$6,$7)
 on conflict(pet) do update set species=excluded.species,adult=excluded.adult,stable=excluded.stable,individual=excluded.individual,
 monthly_limit=excluded.monthly_limit,reviewed_ms=excluded.reviewed_ms`,
    [id, p.species, b.adult, b.stable, b.individual, b.monthly_limit, now],
  );
  await sql("update pets set stay_approved=$2 where id=$1", [id, b.approved]);
  if (!b.approved)
    await cancelStays(sql, now, "VET_CLEARANCE_REQUIRED", { pet: id });
  else {
    // Keep the earliest bookings still allowed in each month. Never withdraw
    // the animal already away or erase history to make space for a later trip.
    const rows = await sql(
      stayRows +
        ` and a.pet=$1 and a.state<>'declined' and (a.departure_ms is not null or sp.starts_ms is not null)
 order by (a.departure_ms is null),coalesce(a.departure_ms,sp.starts_ms),a.id`,
      [id],
    );
    const count = new Map<string, number>();
    for (const item of rows) {
      const m = day(Number(item.departure_ms ?? item.starts_ms)).slice(0, 7),
        used = count.get(m) ?? 0;
      if (used >= b.monthly_limit && item.departure_ms == null)
        await decline(sql, item, now, "STAY_MONTHLY_LIMIT");
      else count.set(m, used + 1);
    }
  }
  return ok;
}

export async function stays(op: Op, c: Context) {
  if (
    ![
      "stayStatus",
      "myStays",
      "applyStay",
      "getStay",
      "cancelStay",
      "payStay",
      "checkin",
      "stayPhoto",
      "stayDesk",
      "stayAccess",
      "vetStay",
      "identityCheck",
      "reviewStay",
      "stayContact",
      "handoffStay",
      "stayCollar",
      "staffStayPhoto",
    ].includes(op)
  )
    return;
  const {
    sql,
    now,
    body: b,
    params: { id },
    user,
    staff,
  } = c;
  const raw = await settings(sql),
    access = { ...raw, enabled: enabled(raw, c.env.local) };
  const policy = {
    enabled: access.enabled,
    simulation: c.env.local,
    as_of_ms: now,
    agreement_version: agreement,
    one_night: prices(1),
    two_nights: prices(2),
  };
  if (op === "stayAccess") {
    if (
      b.enabled &&
      (!c.env.local ||
        !b.agreement ||
        !b.transport ||
        !b.accident ||
        !b.liability ||
        !b.hotline)
    )
      deny(409, "STAY_ACCESS_REQUIRED");
    await sql(
      "update stay_access set agreement=$1,transport=$2,accident=$3,liability=$4,rabbit_cases=$5,hotline=$6,changed_ms=$7 where singleton",
      [
        b.agreement,
        b.transport,
        b.accident,
        b.liability,
        b.rabbit_cases,
        b.hotline,
        now,
      ],
    );
    await sql("update flags set enabled=$1 where name='sleepovers'", [
      b.enabled,
    ]);
    if (!b.enabled) await cancelStays(sql, now, "FEATURE_CLOSED");
    if (!b.rabbit_cases) {
      for (const pet of await sql(
        "update pets set stay_approved=false where species='rabbit' and stay_approved returning id",
      ))
        await cancelStays(sql, now, "VET_CLEARANCE_REQUIRED", { pet: pet.id });
    }
    return ok;
  }
  if (op === "vetStay") return clearance(c, access);
  if (op === "identityCheck") {
    await one(
      sql,
      "update users set identity_checked=$1 where id=$2 and not guest and deletion_ms is null returning id",
      [b.verified, id],
    );
    if (!b.verified)
      await cancelStays(sql, now, "IDENTITY_REQUIRED", { owner: id });
    return ok;
  }
  if (op === "stayStatus") {
    const items = [];
    for (const p of await sql(
      "select pet from adoptions where user_id=$1 and active order by pet",
      [user!.id],
    )) {
      const q: Row = await qualification(sql, now, access, user!.id, p.pet);
      items.push({
        pet: p.pet,
        name: q.name,
        species: q.species,
        reason: q.reason,
        eligible: !q.reason,
        eligible_ms: q.eligible_ms,
        points: q.points,
        monthly_limit: q.monthly_limit,
      });
    }
    return { ...policy, identity_checked: user!.identity_checked, items };
  }
  if (op === "stayDesk" || op === "myStays") {
    const all = op === "stayDesk";
    const rows = await sql(
      stayRows +
        (all ? "" : " and a.owner_id=$1") +
        " order by case a.state when 'away' then 0 when 'ready' then 1 when 'submitted' then 2 when 'approved' then 3 when 'returned' then 4 else 5 end,case when a.state in ('away','ready','submitted','approved') then sp.starts_ms else -a.ts end,a.id",
      all ? [] : [user!.id],
    );
    const items = [];
    for (const r of rows) items.push(await describe(c, r, access));
    if (!all) return { items };
    const pets = (
      await sql(residents + " where p.health<>'departed' order by p.name,p.id")
    ).map((r) => ({
      id: r.id,
      name: r.name,
      species: r.species,
      health: r.health,
      approved: cleared(r, access),
      monthly_limit: r.monthly_limit,
      adult: r.adult,
      stable: r.stable,
      individual: r.individual,
    }));
    return {
      ...policy,
      access: staff!.actor === "admin" ? raw : null,
      pets,
      items,
    };
  }
  if (op === "stayPhoto" || op === "staffStayPhoto") {
    const photo = await one(
      sql,
      `select h.image from stay_photos h join applications a on a.id=h.application
 where h.checkin=$1 and a.kind='sleepovers' and ($2::text is null or a.owner_id=$2)`,
      [id, op === "stayPhoto" ? user!.id : null],
    );
    return { image: Buffer.from(photo.image).toString("base64") };
  }
  if (op === "applyStay") return submit(c, access);
  const r = await loadStay(sql, id, user?.id);
  switch (op) {
    case "getStay":
      return describe(c, r, access);
    case "cancelStay":
      if (r.state === "declined") break;
      if (!["submitted", "approved", "ready"].includes(r.state))
        deny(409, "INVALID_TRANSITION");
      await decline(sql, r, now, "MEMBER_CANCELLED");
      break;
    case "payStay": {
      if (r.paid_minor) {
        if (r.paid_minor !== b.expected_total) deny(409, "PRICE_CHANGED");
        break;
      }
      if (
        r.state !== "approved" ||
        !r.household_checked ||
        !r.video ||
        !r.insured ||
        !r.accident_policy ||
        !r.liability_policy ||
        r.agreement_version !== agreement
      )
        deny(409, "STAY_NOT_READY");
      const issue = await canContinue(sql, now, access, r);
      if (issue) deny(409, issue);
      if (
        b.expected_total !==
        r.transport_minor + r.insurance_minor + r.food_minor + r.deposit_minor
      )
        deny(409, "PRICE_CHANGED");
      await chargeStay(c, id, b.expected_total, b.confirmation);
      await sql(
        "update applications set state='ready',deposit_checked=true where id=$1",
        [id],
      );
      await tell(sql, r, "ready", now);
      break;
    }
    case "checkin":
      await recordPhoto(c, r);
      break;
    case "reviewStay":
      await review(c, r, access);
      break;
    case "stayContact":
      if (
        !["ready", "away"].includes(r.state) ||
        !r.phone ||
        !r.address ||
        (r.state === "ready" &&
          (!access.enabled || now >= Number(r.starts_ms) + 2 * HOUR))
      )
        deny(409, "STAY_CONTACT_UNAVAILABLE");
      return { phone: r.phone, address: r.address };
    case "handoffStay":
      await handoff(c, r, access);
      break;
    case "stayCollar":
      if (r.state !== "away" || !r.application) deny(409, "STAY_NOT_AWAY");
      await sql(
        "update stay_plans set collar=$2,collar_ms=$3 where application=$1",
        [id, b.collar, now],
      );
      if (b.collar === "offline" && r.collar !== "offline")
        await tell(sql, r, "collar", now);
      return ok;
  }
  return describe(c, await loadStay(sql, id, user?.id), access);
}
