import { cancelStays } from "./stay-data";
import { releaseRetail } from "./retail";
import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, log, notice, ok, one } from "./base";
import type { SQL, Row } from "./db";
import { mealClosed } from "./care-meals";
import { cancelResidentCare } from "./care-schedule";
import { refund } from "./orders";
import { decision, used, canBuy } from "./welfare";
import { mediaURL } from "./stream";
import { endPlay } from "./play";
import { finishVoice } from "./voice";
import { textFlags } from "./room-chat";

// A preference never holds an extra slot. Re-evaluate it at departure under the
// same transaction lock as payments, reservations, cancellation and dispatch.
async function eligible(sql: SQL, order: Row, now: number) {
  if (
    order.state !== "paid" ||
    order.kind !== "meal" ||
    Number(order.due_ms) <= now + 120000 ||
    order.amount_minor <= 0
  )
    return [];
  const candidates = await sql(
    `select s.*,p.name,p.policy from slots s join pets p on p.id=s.pet join feeding_slot_access a on a.id=s.id and a.can_reserve
    where s.pet<>$1 and s.kind='meal' and s.due_ms=$2 and s.amount_minor=$3 and p.health='active' and p.fault='none' and not p.maintenance and not p.stream_paused
    and s.product_id is not distinct from $5::text and coalesce(s.grams,20)=$6
    and not exists(select 1 from jobs j where j.slot=s.id)
    and not exists(select 1 from job_orders jo where jo.order_id=$4)
    order by p.name,s.id`,
    [
      order.pet,
      order.due_ms,
      order.amount_minor,
      order.id,
      order.feed_product_id,
      order.feed_grams,
    ],
  );
  const items = [];
  for (const s of candidates)
    if (
      canBuy(s, "meal") &&
      !(await mealClosed(sql, s, now)) &&
      (await used(sql, s.id, now)) < s.capacity
    )
      items.push(s);
  return items;
}
const orderInfo = `select o.*,s.pet,s.kind,s.due_ms,p.name,g.target_slot,g.transferred_ms,g.from_slot
  from orders o join slots s on s.id=o.slot join pets p on p.id=s.pet left join meal_gift_choices g on g.order_id=o.id`;

async function settle(sql: SQL, order: Row, now: number) {
  if (
    order.target_slot &&
    order.from_slot === order.slot &&
    order.transferred_ms == null
  ) {
    const dest = (await eligible(sql, order, now)).find(
      (s) => s.id === order.target_slot,
    );
    if (dest) {
      const pet = await one(sql, "select * from pets where id=$1", [dest.pet]);
      if (!(await decision(sql, pet, dest, now, "departure-gift", "reserve"))) {
        await sql("update orders set slot=$2 where id=$1", [order.id, dest.id]);
        await sql(
          "update meal_gift_choices set transferred_ms=$2 where order_id=$1",
          [order.id, now],
        );
        await notice(
          sql,
          order.user_id,
          "order.gifted",
          order.id,
          now,
          dest.pet,
        );
        await log(
          sql,
          "system",
          "order.gifted",
          order.id,
          { from: order.slot, to: dest.id },
          now,
        );
        return;
      }
    }
  }
  await refund(sql, order, now, "resident-departed");
}

export async function closeResident(
  c: Context,
  pet: string,
  reason: "died" | "retired" | "adopted" | "sold",
  tribute: string,
) {
  const { sql, now } = c;
  const p = await one(sql, "select * from pets where id=$1", [pet]);
  if (p.health === "departed") deny(409, "RESIDENT_DEPARTED");
  if (
    (
      await sql("select 1 from farm_animals where pet=$1 and state='active'", [
        pet,
      ])
    ).length
  )
    deny(409, "FARM_EXIT_REQUIRED");
  if (
    reason !== "died" &&
    (
      await sql("select 1 from applications where pet=$1 and state='away'", [
        pet,
      ])
    ).length
  )
    deny(409, "STAY_IN_PROGRESS");
  // A cloud update cannot cancel a schedule on a disconnected gateway.
  // Planned moves wait for withdrawal. Unexpected losses must still be recorded.
  if (
    reason !== "died" &&
    (
      await sql(
        `select 1 from offline_meal_plans f join slots s on s.id=f.slot
    where s.pet=$1 and f.expires_ms>$2 and f.expires_ms>=s.due_ms-2000 and s.due_ms>=$2-1800000
    and not exists(select 1 from jobs j where j.slot=s.id and j.state='served') limit 1`,
        [pet, now],
      )
    ).length
  )
    deny(409, "OFFLINE_PLAN_ACTIVE");
  await sql("insert into resident_departures values($1,$2,$3,$4,$5)", [
    pet,
    reason,
    now,
    tribute,
    c.staff!.actor,
  ]);
  await sql(
    "update pets set health='departed',stay_approved=false where id=$1",
    [pet],
  );
  await cancelStays(sql, now, "PET_UNAVAILABLE", { pet });
  await cancelResidentCare(c, pet);
  await endPlay(sql, p, "PET_UNAVAILABLE", now);
  for (const n of await sql(
    "select * from voice_notes where pet=$1 and state in ('review','approved','transcribing')",
    [pet],
  ))
    await finishVoice(sql, n, "suppressed", "PET_UNAVAILABLE", now);
  await sql(
    "update polls set cancelled_ms=$2 where pet=$1 and cancelled_ms is null and ends_ms>$2",
    [pet, now],
  );
  // A departed resident cannot receive a new wish contribution. Leave the
  // ledger for already ordered or delivered purchases intact for reconciliation.
  await sql(
    "update goods set state='closed' where pet=$1 and kind='wish' and state='open'",
    [pet],
  );
  for (const r of await sql(
    "select id from retail where state='pending' and good in (select id from goods where pet=$1 and kind='wish') order by id",
    [pet],
  ))
    await releaseRetail(sql, r.id, now, "resident-departed");
  for (const r of await sql(
    "update cards set state='cancelled' where pet=$1 and state='active' returning owner_id,id",
    [pet],
  ))
    await notice(sql, r.owner_id, "subscription.ended", r.id, now, pet);
  await sql(
    "update orders set state='cancelled',cancel_reason='resident-departed' where state='pending' and slot in(select id from slots where pet=$1)",
    [pet],
  );
  for (const order of await sql(
    orderInfo + " where s.pet=$1 and o.state='paid' order by o.created_ms,o.id",
    [pet],
  ))
    await settle(sql, order, now);
  await sql(
    "update jobs set state='refunded',cause='resident-departed' where pet=$1 and state in ('scheduled','retrying','waiting_pet','manual','queued')",
    [pet],
  );
  for (const a of await sql(
    "update applications set state='declined' where pet=$1 and state in ('submitted','approved','ready','away') and kind<>'sleepovers' returning owner_id,id,kind",
    [pet],
  ))
    await notice(
      sql,
      a.owner_id,
      a.kind === "real_adoption"
        ? "placement.declined"
        : "application.declined",
      a.id,
      now,
      pet,
    );
  for (const a of await sql(
    `select a.user_id from adoptions a join users u on u.id=a.user_id where a.pet=$1 and a.active and not u.guest and u.deletion_ms is null`,
    [pet],
  ))
    await notice(sql, a.user_id, "resident.departed", pet, now, pet);
  await log(sql, c.staff!.actor, "resident.departed", pet, { reason }, now);
  return ok;
}
export async function departures(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    body: b,
    user: u,
  } = c;
  if (op === "memorial") {
    const row = await one(
      sql,
      `select d.pet,p.name,p.species,d.reason,d.departed_ms::float8,d.tribute,
       (select at_ms::float8 from resident_milestones where pet=d.pet and kind='arrival' and at_ms<=d.departed_ms) as arrival_ms,
       (select count(*)::int from diaries where pet=d.pet and published_ms<=d.departed_ms) as diary_days
       from resident_departures d join pets p on p.id=d.pet where d.pet=$1 and p.health='departed'`,
      [id],
    );
    return {
      ...row,
      photo: mediaURL(c.env, now, "poster-" + id + ".png"),
      simulation: c.env.local,
    };
  }
  if (op === "departureDesk")
    return {
      items:
        await sql(`select p.id,p.name,p.health,d.reason,d.departed_ms::float8,d.tribute,
    (select count(*)::int from adoptions a join users u on u.id=a.user_id where a.pet=p.id and a.active and u.deletion_ms is null and not u.guest) as family_count,
    (select count(*)::int from orders o join slots s on s.id=o.slot where s.pet=p.id and o.state='paid') as paid_count,
    (select count(*)::int from cards where pet=p.id and state='active') as cards
    from pets p left join resident_departures d on d.pet=p.id order by p.name`),
    };
  if (op === "departResident") {
    if (
      c.staff!.actor !== "admin" &&
      c.staff!.actor !== (b.reason === "died" ? "vet" : "operations")
    )
      deny(403, "FORBIDDEN");
    const p = await one(sql, "select name from pets where id=$1", [id]);
    if (b.confirm_name !== p.name) deny(422, "CONFIRM_RESIDENT_NAME");
    if (textFlags(b.tribute).length) deny(422, "REVIEW_OFFICIAL_TEXT");
    return closeResident(c, id, b.reason, b.tribute);
  }
  if (op === "mealGifts") {
    const result = [];
    for (const o of await sql(
      orderInfo +
        " where o.user_id=$1 and o.state='paid' and s.kind='meal' and s.due_ms>$2 and o.amount_minor>0 order by s.due_ms,o.id",
      [u!.id, now + 120000],
    )) {
      const options =
        o.transferred_ms == null
          ? (await eligible(sql, o, now)).map((s) => ({
              id: s.id,
              name: s.name,
            }))
          : [];
      result.push({
        id: o.id,
        name: o.name,
        due_ms: Number(o.due_ms),
        amount_minor: o.amount_minor,
        target_slot: o.target_slot,
        transferred: o.transferred_ms != null,
        options,
      });
    }
    return { items: result };
  }
  if (op === "chooseMealGift") {
    const o = await one(sql, orderInfo + " where o.id=$1 and o.user_id=$2", [
      id,
      u!.id,
    ]);
    if (
      o.state !== "paid" ||
      o.kind !== "meal" ||
      o.transferred_ms != null ||
      Number(o.due_ms) <= now + 120000
    )
      deny(409, "GIFT_CLOSED");
    if (b.target_slot === null)
      await sql("delete from meal_gift_choices where order_id=$1", [id]);
    else {
      if (!(await eligible(sql, o, now)).some((s) => s.id === b.target_slot))
        deny(409, "GIFT_UNAVAILABLE");
      await sql(
        `insert into meal_gift_choices(order_id,from_slot,target_slot,chosen_ms) values($1,$2,$3,$4)
        on conflict(order_id) do update set target_slot=excluded.target_slot,chosen_ms=excluded.chosen_ms,from_slot=excluded.from_slot`,
        [id, o.slot, b.target_slot, now],
      );
    }
    return ok;
  }
}
