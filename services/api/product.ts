import { fishReceipts, shareFish } from "./aquatic-companion";
import { remaining } from "./feeding-capacity";
import { publicProfile } from "./residents";
import { publicHealth } from "./vet-health";
import {
  checkLegacyWelfare,
  publicBudget,
  setStatus,
  updatePolicy,
} from "./welfare-admin";
import { advance, endPlay } from "./play";

import {
  Context,
  DAY,
  day,
  ok,
  one,
  uuid,
  nonce,
  sha,
  sign,
  equal,
  deny,
  log,
} from "./base";
import { manualTasks, mealClosed } from "./care-meals";
import { publicPet, snackLimit, canReserve, canBuy } from "./welfare";
import { summary } from "./orders";
import type { Op } from "../../packages/contracts/registry";
import type { Row, SQL } from "./db";
// The same view protects direct MP4 ranges and previously published highlights.
export const validPostReceipt = `exists(select 1 from authorized_post_receipts a where a.post_id=c.id)`;
export function mediaUrl(c: Context, file: string) {
  const exp = c.now + 900000;
  return (
    c.env.mediaBase +
    "/" +
    encodeURIComponent(file) +
    "?exp=" +
    exp +
    "&sig=" +
    sign(c.env.secret, "media:" + file + ":" + exp)
  );
}
// All album, link and submission reads must bind the same job, serving,
// animal and owner. A legacy purchase is evidence only for its own served job.
export const receiptFrom = `receipts r join jobs j on j.id=r.job
  join slots s on s.id=j.slot and s.pet=j.pet
  join ledger l on l.job=j.id and l.kind='served' and l.units=1`;
export function receiptAccess(
  owner: "$1" | "$2" | "$3" | "link.user_id",
  now: "$2" | "$3" | "$4",
) {
  return `j.state='served' and j.served_ms<=${now} and l.ts<=${now}
    and ((s.kind='meal' and exists(select 1 from meal_witnesses w where w.slot=s.id
          and w.user_id=${owner} and w.joined_ms<=j.served_ms))
      or exists(select 1 from job_orders jo join orders o on o.id=jo.order_id
          where jo.job=j.id and o.slot=j.slot and o.user_id=${owner} and o.state='served'))`;
}
// Older exports burned names into the pixels. Masking only the JSON would
// still publish them. Private handoff footage has no public derivative.
export const publicReceiptMedia = `j.cause is distinct from 'manual-evidence'
  and not exists(select 1 from manual_proofs m where m.job=j.id)
  and r.sponsors in ('[]'::jsonb,'["GrowingHome"]'::jsonb)`;
const receiptFields = `r.id,j.pet,r.kind,r.media,(${publicReceiptMedia}) safe_media,
  (select count(*)::int from meal_witnesses w where s.kind='meal'
     and w.slot=s.id and w.joined_ms<=j.served_ms) participants`;
function receipt(c: Context, r: Row) {
  const base = {
    id: r.id,
    pet: r.pet,
    participants: r.participants,
    sponsors: [],
    messages: [],
  };
  const validVideo = (v: unknown): v is string =>
    typeof v === "string" && /^[a-zA-Z0-9-]+\.mp4$/.test(v);
  if (r.safe_media && r.kind === "video" && validVideo(r.media?.landscape)) {
    const media: Record<string, string> = {
      landscape: mediaUrl(c, r.media.landscape),
    };
    if (validVideo(r.media.portrait))
      media.portrait = mediaUrl(c, r.media.portrait);
    return { ...base, kind: "video", media };
  }
  const image =
    r.safe_media &&
    r.kind === "snapshot" &&
    typeof r.media?.image === "string" &&
    /^[a-zA-Z0-9-]+\.png$/.test(r.media.image)
      ? r.media.image
      : "poster-" + r.pet + ".png";
  return { ...base, kind: "snapshot", media: { image: mediaUrl(c, image) } };
}
async function availableProducts(
  sql: SQL,
  p: Row,
  now: number,
  date: string,
  productsOnly: boolean,
) {
  const ss = await sql(
    `select s.*,coalesce(m.preparation,'automatic') preparation,
      exists(select 1 from jobs j where j.slot=s.id and j.state='served') served
       from slots s join feeding_slot_access a on a.id=s.id and a.can_reserve
       left join meal_preparations m on m.slot=s.id
       where s.pet=$1 and s.day=$2 order by s.due_ms,s.id`,
    [p.id, date],
  );
  const items = [];
  for (const s of ss) {
    if (!canBuy(p, s.kind)) continue;
    const reservable =
      canReserve(p, s, now) && ["none", "absent"].includes(p.fault);
    if (productsOnly && !reservable) continue;
    const closed =
      date < day(now) ||
      date > day(now + 7 * DAY) ||
      (await mealClosed(sql, s, now));
    const left =
      !closed && reservable ? await remaining(sql, s, now, snackLimit(p)) : 0;
    items.push({
      id: s.id,
      kind: s.kind,
      product_id: s.product_id,
      product_name: s.product_name,
      grams: s.grams ?? (s.kind === "meal" ? 20 : 5),
      capacity: s.capacity,
      preparation: s.preparation,
      due_at: new Date(Number(s.due_ms)).toISOString(),
      amount_minor: s.amount_minor,
      currency: "USD",
      remaining: left,
      status:
        s.kind === "meal" && s.served
          ? "served"
          : closed
            ? "closed"
            : !reservable
              ? "unavailable"
              : left
                ? "available"
                : "full",
    });
  }
  return items;
}
const aquaticProjection = `select p.*,r.kind aquatic_kind,r.active aquatic_active
 from pets p left join aquatic_public_rooms r on r.pet=p.id`;
function residentCard(p: Row) {
  const pet = publicPet(p);
  if (!p.aquatic_kind) return pet;
  return {
    ...pet,
    available: pet.available && p.aquatic_active,
    aquatic: { kind: p.aquatic_kind, active: p.aquatic_active },
  };
}
export async function product(op: Op, c: Context) {
  const {
    sql,
    user: u,
    body: b,
    params: { id },
    now,
  } = c;
  switch (op) {
    case "home":
    case "publicHome": {
      const ps = (await sql(aquaticProjection + " order by p.id")).map(
        residentCard,
      );
      return { pets: ps, simulation: c.env.local };
    }
    case "pets": {
      const items = [];
      const hour = new Date(now).getUTCHours();
      for (const p of await sql(
        "select p.*,(select count(*)::int from companionship_reminders a where a.pet=p.id) adopter_count from (" +
          aquaticProjection +
          ") p order by p.id",
      )) {
        const { quiet_start: a = 0, quiet_end: b = 0 } = p.policy;
        items.push({
          ...residentCard(p),
          ...(await publicProfile(sql, p.id, now)),
          adopter_count: p.adopter_count,
          today_slots: (
            await sql(
              "select count(*)::int n from slots s join feeding_slot_access a on a.id=s.id and a.can_dispatch where s.pet=$1 and s.day=$2 and s.kind='meal' and s.due_ms>$3",
              [p.id, day(now), now],
            )
          )[0].n,
          quiet:
            a !== b && (a < b ? hour >= a && hour < b : hour >= a || hour < b),
        });
      }
      return { items };
    }
    case "pet": {
      const p = await one(sql, aquaticProjection + " where p.id=$1", [id]);
      return {
        ...residentCard(p),
        ...(await publicProfile(sql, id, now)),
        health_records: await publicHealth(sql, id, now),
        welfare: await publicBudget(sql, p, now),
      };
    }
    case "playback": {
      const p = await one(sql, aquaticProjection + " where p.habitat=$1", [id]);
      const cameras = await sql(
        "select source from streams where habitat_id=$1 and enabled order by is_default desc,id",
        [id],
      );
      const online =
        cameras.length > 0 &&
        p.aquatic_active !== false &&
        !p.maintenance &&
        p.health === "active" &&
        !["offline", "stream_down"].includes(p.fault);
      return {
        simulation: true,
        online,
        poster: mediaUrl(c, "poster-" + p.id + ".png"),
        cameras: (online ? cameras : []).map(({ source: camera }) => ({
          camera,
          url: mediaUrl(c, p.id + "-" + camera + ".m3u8"),
        })),
      };
    }
    case "petProducts":
    case "meals": {
      const p = await one(sql, "select * from pets where id=$1", [id]),
        date = c.query.date ?? day(now);
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
        deny(400, "INVALID_DATE");
      if (!Number.isFinite(Date.parse(date)) || day(Date.parse(date)) !== date)
        deny(400, "INVALID_DATE");
      const items = await availableProducts(
        sql,
        p,
        now,
        date,
        op === "petProducts",
      );
      return { day: date, items };
    }
    case "receipts": {
      const rows = await sql(
        `select ${receiptFields} from ${receiptFrom} where ${receiptAccess("$1", "$2")}
          order by j.served_ms desc,r.id`,
        [u!.id, now],
      );
      return {
        items: [...(await fishReceipts(c)), ...rows.map((r) => receipt(c, r))],
      };
    }
    case "share": {
      if (b.receipt_id.startsWith("fg-")) return shareFish(c, b.receipt_id);
      await one(
        sql,
        `select r.id from ${receiptFrom} where r.id=$1 and ${receiptAccess("$2", "$3")}`,
        [b.receipt_id, u!.id, now],
      );
      const t = nonce();
      await sql("insert into share_links values($1,$2,$3)", [
        t,
        u!.id,
        b.receipt_id,
      ]);
      return { token: t, path: "/share/" + t };
    }
    case "shared": {
      const [group] = await fishReceipts(c, c.params.token);
      if (group) return group;
      return receipt(
        c,
        await one(
          sql,
          `select ${receiptFields} from ${receiptFrom} join share_links link on link.receipt=r.id
          join users owner on owner.id=link.user_id and owner.deletion_ms is null
          where link.token=$1 and ${receiptAccess("link.user_id", "$2")}`,
          [c.params.token, now],
        ),
      );
    }
    case "waitlist":
      await sql("insert into waitlist values($1,$2) on conflict do nothing", [
        b.email,
        now,
      ]);
      return ok;
    case "transparency":
      return {
        simulation: true,
        served: (
          await sql("select count(*)::int n from jobs where state='served'")
        )[0].n,
        refunded: (
          await sql("select count(*)::int n from orders where refunded_minor>0")
        )[0].n,
      };
  }
}
export async function staff(op: Op, c: Context, secureCookie = false) {
  const {
    sql,
    body: b,
    params: { id },
    now,
  } = c;
  switch (op) {
    case "staffSession":
      return {
        role: c.staff!.actor,
        csrf: c.staff!.csrf,
        remaining_ms: Number(c.staff!.expires) - now,
        ...(c.env.singleRoom ? { single_room: true } : {}),
      };
    case "staffLogin": {
      const staffLifetime = 7 * DAY;
      if (
        !c.env.staffKeys[b.role] ||
        !equal(b.password, c.env.staffKeys[b.role])
      )
        deny(401, "INVALID_CREDENTIALS");
      const t = nonce(),
        csrf = nonce();
      await sql("insert into staff_sessions values($1,$2,$3,$4)", [
        sha(t),
        b.role,
        csrf,
        now + staffLifetime,
      ]);
      c.cookie =
        "gh_staff=" +
        t +
        "; HttpOnly; SameSite=Strict; Path=/admin/v1; Max-Age=" +
        staffLifetime / 1000 +
        (secureCookie ? "; Secure" : "");
      await log(sql, b.role, "login", "staff", {}, now);
      return {
        role: b.role,
        csrf,
        remaining_ms: staffLifetime,
        ...(c.env.singleRoom ? { single_room: true } : {}),
      };
    }
    case "staffLogout":
      await sql("delete from staff_sessions where token=$1", [c.staff!.token]);
      c.cookie =
        "gh_staff=; HttpOnly; SameSite=Strict; Path=/admin/v1; Max-Age=0" +
        (secureCookie ? "; Secure" : "");
      return ok;
    case "dashboard":
      return {
        role: c.staff!.actor,
        pets: (await sql("select * from pets order by id")).map((p) => ({
          ...residentCard(p),
          health: p.health,
          maintenance: p.maintenance,
          ...(["vet", "admin"].includes(c.staff!.actor)
            ? { policy: p.policy }
            : {}),
        })),
        simulation: true,
      };
    case "jobs": {
      const recent = await sql(
        "select id,pet,state,attempts,cause,due_ms from jobs order by created_ms desc limit 100",
      );
      if (!recent.some((r) => r.state === "manual")) return { items: recent };
      const pending = new Map(
        (await manualTasks(sql, now)).map((r) => [r.id, r]),
      );
      return {
        items: recent
          .filter((r) => r.state !== "manual" || pending.has(r.id))
          .map((r) => pending.get(r.id) ?? r),
      };
    }
    case "staffOrders":
      return {
        items: (
          await sql("select * from orders order by created_ms desc limit 100")
        ).map(summary),
      };
    case "audit":
      return {
        items: await sql(
          "select actor,action,target,case when action in ('ship','deliver','shippingAddress') then '{}'::jsonb else detail end as detail,ts from audit order by ts desc limit 100",
        ),
      };
    case "health":
    case "stop": {
      if (op === "health") await checkLegacyWelfare(c, id);
      await setStatus(
        c,
        id,
        op === "stop" ? "resting" : b.health,
        "",
        null,
        op === "stop",
      );
      return ok;
    }
    case "stress": {
      const p = await one(
        sql,
        "update pets set interaction_pause_until=$2 where id=$1 returning *",
        [id, now + 1800000],
      );
      await endPlay(sql, p, "STRESS_PAUSE", now);
      return ok;
    }
    case "policy":
      await checkLegacyWelfare(c, id);
      await updatePolicy(c, id, b, false);
      return ok;
    case "faults":
      await one(sql, "update pets set fault=$1 where id=$2 returning id", [
        b.fault,
        id,
      ]);
      await advance(
        sql,
        await one(sql, "select * from pets where id=$1", [id]),
        now,
        !!c.env.fleet,
      );
      return ok;
  }
}
