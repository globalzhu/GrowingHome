import { anniversaryDeliveryActive } from "./anniversaries";
import { stayDeliveryActive } from "./stay-delivery";
import { pollDeliveryActive } from "./polls";
import { day, DAY, deny, ok, uuid, type Context } from "./base";
import type { SQL, Row } from "./db";
import type { Op } from "../../packages/contracts/registry";
type Category = "transaction" | "relationship" | "activity";
type Preferences = {
  transaction: boolean;
  relationship: boolean;
  activity: boolean;
  time_zone: string;
  quiet_start: number;
  quiet_end: number;
  daily_limit: number;
  muted_pets: string[];
};
const defaults: Preferences = {
  transaction: true,
  relationship: true,
  activity: true,
  time_zone: "UTC",
  quiet_start: 22,
  quiet_end: 7,
  daily_limit: 3,
  muted_pets: [],
};
const obsolete =
  /^(order|shop|subscription|wish|spending|visit|placement|application)\.|^stay\.(submitted|approved|ready)$|^refund$/;
function retiredBadge(kind: string, ref: string) {
  return kind === "badge.earned" && ref === "wish_fulfilled";
}
function category(kind: string): Category {
  if (
    kind === "refund" ||
    kind === "spending.reminder" ||
    /^(order|receipt|shop|subscription|ticket|visit|stay)\./.test(kind)
  )
    return "transaction";
  if (/^(wish|activity|event|poll|application|placement)\./.test(kind))
    return "activity";
  return "relationship";
}
// Only stable domain references are used here; there are no email addresses or tokens.
async function resident(
  sql: SQL,
  kind: string,
  ref: string,
): Promise<string | null> {
  if (kind === "diary.ready" || kind === "bond.level") return ref;
  let q: string | undefined;
  if (kind === "refund" || kind.startsWith("order."))
    q = "select s.pet from orders o join slots s on s.id=o.slot where o.id=$1";
  else if (kind === "receipt.ready")
    q = "select j.pet from receipts r join jobs j on j.id=r.job where r.id=$1";
  else if (kind.startsWith("shop.") || kind === "wish.opened")
    q = "select g.pet from retail r join goods g on g.id=r.good where r.id=$1";
  else if (kind.startsWith("application."))
    q = "select pet from applications where id=$1";
  else if (kind.startsWith("moderation."))
    q = "select pet from contributions where id=$1";
  else if (kind.startsWith("control."))
    q = "select pet from controls where id=$1";
  else if (kind.startsWith("voice."))
    q = "select pet from voice_notes where id=$1";
  else if (kind.startsWith("subscription."))
    q = "select pet from cards where id=$1";
  return q ? ((await sql(q, [ref]))[0]?.pet ?? null) : null;
}
export async function stageNotice(
  sql: SQL,
  user: string,
  kind: string,
  ref: string,
  now: number,
  pet?: string,
  eventId?: string,
) {
  // Preserve historical non-commercial placement decisions for audit. They
  // stay outside the current inbox and cannot generate a delayed prompt.
  if (
    (obsolete.test(kind) && !kind.startsWith("placement.")) ||
    retiredBadge(kind, ref)
  )
    return;
  if (
    kind.startsWith("poll.") &&
    !(await pollDeliveryActive(sql, user, kind, ref, now))
  )
    return;
  const id = uuid(),
    group = category(kind);
  const eventKey =
    kind === "refund" || kind === "shop.refund" || kind === "order.deferred"
      ? (eventId ?? ref)
      : kind === "ticket.updated"
        ? id
        : kind === "diary.ready" ||
            kind === "subscription.skipped" ||
            kind === "stay.checkin_due" ||
            kind === "resident.appeared"
          ? JSON.stringify([ref, day(now)])
          : kind === "stay.collar" ||
              kind === "bond.level" ||
              kind === "community.unmuted" ||
              kind === "community.muted"
            ? JSON.stringify([ref, now])
            : ref;
  const created = await sql(
    `insert into notices(id,user_id,kind,ref,ts,category,pet,event_key)
    values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(user_id,kind,event_key) do nothing returning id`,
    [
      id,
      user,
      kind,
      ref,
      now,
      group,
      pet ?? (await resident(sql, kind, ref)),
      eventKey,
    ],
  );
  if (!created.length) return;
  await sql(
    "insert into notification_deliveries(notice_id,channel,state,finished_ms) values ($1,'inbox','delivered',$2),($1,'push','pending',null)",
    [id, now],
  );
  if (group === "transaction")
    await sql(
      "insert into notification_deliveries(notice_id,channel,state) values ($1,'email','pending')",
      [id],
    );
}
function clock(timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    timeZone,
  });
}
function local(fmt: Intl.DateTimeFormat, ms: number) {
  const fields = Object.fromEntries(
    fmt.formatToParts(ms).map((x) => [x.type, x.value]),
  );
  return {
    date: [fields.year, fields.month, fields.day].join("-"),
    hour: Number(fields.hour),
  };
}
async function pushReason(sql: SQL, n: Row, prefs: Preferences, now: number) {
  if (!prefs[n.category as Category]) return "category_off";
  if (n.pet && prefs.muted_pets.includes(n.pet)) return "resident_off";
  const fmt = clock(prefs.time_zone),
    { date, hour } = local(fmt, now),
    { quiet_start: a, quiet_end: b } = prefs;
  if (a !== b && (a < b ? hour >= a && hour < b : hour >= a || hour < b))
    return "quiet_hours";
  if (n.category === "transaction") return null;
  const recent = await sql(
    `select d.finished_ms from notification_deliveries d join notices n on n.id=d.notice_id
    where n.user_id=$1 and d.channel='push' and d.state='simulated' and n.category<>'transaction'
      and d.finished_ms>=$2 and d.finished_ms<=$3`,
    [n.user_id, now - 2 * DAY, now],
  );
  return recent.filter((x) => local(fmt, Number(x.finished_ms)).date === date)
    .length >= prefs.daily_limit
    ? "daily_limit"
    : null;
}
export async function dispatchNotifications(sql: SQL, now: number) {
  const reminders = await sql(
    `select s.id,s.pet,a.user_id from slots s join feeding_slot_access fa on fa.id=s.id and fa.can_dispatch join pets p on p.id=s.pet
   join companionship_reminders a on a.pet=s.pet join users u on u.id=a.user_id
   where u.deletion_ms is null and s.kind='meal' and s.due_ms>$1 and s.due_ms<=$2
   and p.health='active' and p.fault='none' and not p.maintenance and not p.stream_paused and coalesce((p.policy->>'allow_meal')::boolean,true) and not exists(select 1 from environment_locks el where el.habitat_id=p.habitat and (el.leak or el.low_water or el.interlock)) and not exists(
    select 1 from notices n where n.user_id=a.user_id and n.kind='meal.soon' and n.event_key=s.id)
   order by s.due_ms,a.user_id limit 100`,
    [now, now + 600000],
  );
  reminders.push(
    ...(await sql(
      `select s.id,s.pet,a.user_id from gh_fish_meals($1) s
    join companionship_reminders a on a.pet=s.pet join users u on u.id=a.user_id
    where u.deletion_ms is null and s.eligible and s.due_ms>$1 and s.due_ms<=$2
    and not exists(select from notices n where n.user_id=a.user_id and n.kind='meal.soon' and n.event_key=s.id)
    order by s.due_ms,a.user_id limit 100`,
      [now, now + 600000],
    )),
  );
  for (const r of reminders)
    await stageNotice(sql, r.user_id, "meal.soon", r.id, now, r.pet);
  const rows = await sql(
    `select d.notice_id,d.channel,n.user_id,n.category,n.kind,n.pet,n.ref,n.ts,
      u.guest,u.deletion_ms,u.email is not null as has_email,p.prefs
    from notification_deliveries d join notices n on n.id=d.notice_id
    join users u on u.id=n.user_id left join notification_preferences p on p.user_id=n.user_id
    where d.state='pending' and d.retry_ms<=$1 order by n.ts,n.id,d.channel limit 200`,
    [now],
  );
  const activeStays = new Map<string, boolean>();
  for (const n of rows) {
    let reason: string | null = null;
    if (n.kind.startsWith("stay.") && !activeStays.has(n.notice_id))
      activeStays.set(
        n.notice_id,
        await stayDeliveryActive(
          sql,
          n.user_id,
          n.kind,
          n.ref,
          Number(n.ts),
          now,
        ),
      );
    if (obsolete.test(n.kind) || retiredBadge(n.kind, n.ref))
      reason = "retired";
    else if (
      n.pet &&
      n.kind !== "resident.departed" &&
      (
        await sql("select 1 from pets where id=$1 and health='departed'", [
          n.pet,
        ])
      ).length
    )
      reason = "expired";
    else if (n.deletion_ms != null) reason = "deletion_pending";
    else if (
      n.kind === "resident.appeared" &&
      (now - Number(n.ts) >= 600000 ||
        !(
          await sql(
            "select 1 from pets p join companionship_reminders a on a.pet=p.id where p.id=$1 and a.user_id=$2 and p.health='active' and p.fault='none' and not p.maintenance and not p.stream_paused",
            [n.pet, n.user_id],
          )
        ).length)
    )
      reason = "expired";
    else if (n.guest) reason = "guest";
    else if (activeStays.get(n.notice_id) === false) reason = "expired";
    else if (
      n.kind.startsWith("poll.") &&
      !(await pollDeliveryActive(sql, n.user_id, n.kind, n.ref, now))
    )
      reason = "expired";
    else if (
      n.kind.startsWith("anniversary.") &&
      !(await anniversaryDeliveryActive(sql, n.user_id, n.kind, n.ref, now))
    )
      reason = "expired";
    else if (
      n.kind === "placement.approved" &&
      !(
        await sql(
          "select 1 from applications a join placement_reviews r on r.application=a.id join adoptions f on f.certificate=r.certificate and f.active join pets p on p.id=a.pet where a.id=$1 and a.owner_id=$2 and a.state='approved' and p.health<>'departed'",
          [n.ref, n.user_id],
        )
      ).length
    )
      reason = "expired";
    else if (
      n.kind === "meal.soon" &&
      !(
        await sql(
          `select 1 from gh_fish_meals($3) f join companionship_reminders c on c.pet=f.pet and c.user_id=$2
           where f.id=$1 and f.eligible and f.due_ms>$3
           union all select 1 from slots s join feeding_slot_access fa on fa.id=s.id and fa.can_dispatch join pets p on p.id=s.pet join companionship_reminders a on a.pet=s.pet and a.user_id=$2 where s.id=$1 and s.due_ms>$3 and p.health='active' and p.fault='none' and not p.maintenance and not p.stream_paused and coalesce((p.policy->>'allow_meal')::boolean,true) and not exists(select 1 from environment_locks el where el.habitat_id=p.habitat and (el.leak or el.low_water or el.interlock))`,
          [n.ref, n.user_id, now],
        )
      ).length
    )
      reason = "expired";
    else if (n.channel === "email") reason = n.has_email ? null : "no_email";
    else reason = await pushReason(sql, n, n.prefs ?? defaults, now);
    if (reason === "quiet_hours" && n.kind.startsWith("anniversary.")) {
      // Cards are issued at UTC midnight. Keep the inbox immediate and let the
      // next quarter-hour worker recheck local quiet hours, consent and expiry.
      const retry = (Math.floor(now / 900000) + 1) * 900000;
      await sql(
        "update notification_deliveries set retry_ms=$2 where notice_id=$1 and channel='push' and state='pending'",
        [n.notice_id, retry],
      );
      continue;
    }
    // Both external channels terminate in this transactional local outbox. They
    // never call SMTP, APNs or an unverified device token.
    await sql(
      `update notification_deliveries set state=$3,reason=$4,finished_ms=$5
      where notice_id=$1 and channel=$2 and state='pending'`,
      [
        n.notice_id,
        n.channel,
        reason ? "suppressed" : "simulated",
        reason,
        now,
      ],
    );
  }
}
export async function notifications(op: Op, c: Context) {
  const { sql, body: b, user: u } = c;
  if (op === "notices") {
    const { cursor, category, seen } = c.query;
    if (
      category != null &&
      !["transaction", "relationship", "activity"].includes(category)
    )
      deny(422, "INVALID_CATEGORY");
    if (seen != null && seen !== "true" && seen !== "false")
      deny(422, "INVALID_SEEN");
    if (
      cursor != null &&
      (typeof cursor !== "string" || !/^\d{1,16}\|[a-f0-9-]{36}$/.test(cursor))
    )
      deny(422, "INVALID_CURSOR");
    const [ms, id] = String(cursor ?? "").split("|");
    const rows = await sql(
      `select id,kind,ref,seen,ts::float8 as ts,category,pet from current_companion_inbox where user_id=$1
       and ($2::bigint is null or (ts,id)<($2::bigint,$3::text))
       and ($4::text is null or category=$4) and ($5::boolean is null or seen=$5)
       order by ts desc,id desc limit 101`,
      [
        u!.id,
        cursor == null ? null : ms,
        id ?? "",
        category ?? null,
        seen == null ? null : seen === "true",
      ],
    );
    const items = rows.slice(0, 100),
      last = items.at(-1);
    const [n] = await sql(
      "select count(*)::int as unread from current_companion_inbox where user_id=$1 and not seen",
      [u!.id],
    );
    return {
      items,
      unread: n.unread,
      next_cursor: rows.length > 100 && last ? last.ts + "|" + last.id : null,
    };
  }
  if (op === "noticesReadAll" || op === "noticesRead") {
    await sql(
      "update notices set seen=true where id in(select id from current_companion_inbox where user_id=$1 and not seen and ($2::text[] is null or id=any($2::text[])))",
      [u!.id, op === "noticesReadAll" ? null : b.ids],
    );
    return ok;
  }
  if (op === "notificationSettings")
    return (
      (
        await sql(
          "select prefs from notification_preferences where user_id=$1",
          [u!.id],
        )
      )[0]?.prefs ?? defaults
    );
  if (op === "updateNotificationSettings") {
    try {
      clock(b.time_zone);
    } catch {
      deny(422, "INVALID_TIME_ZONE");
    }
    const muted = [...new Set<string>(b.muted_pets)];
    if (
      muted.length !== b.muted_pets.length ||
      (await sql("select id from pets where id=any($1::text[])", [muted]))
        .length !== muted.length
    )
      deny(422, "INVALID_RESIDENT");
    await sql(
      "insert into notification_preferences values($1,$2) on conflict(user_id) do update set prefs=excluded.prefs",
      [u!.id, JSON.stringify(b)],
    );
    await sql(
      "update notification_deliveries set retry_ms=0 where retry_ms>0 and state='pending' and notice_id in (select id from notices where user_id=$1)",
      [u!.id],
    );
    return ok;
  }
  if (op === "notificationDeliveries") {
    if (!c.env.local) deny(404, "NOT_FOUND");
    return {
      items: await sql(
        `select d.notice_id||'|'||d.channel as id,n.kind,n.category,n.pet,n.ts::float8 as created_ms,d.channel,d.state,d.reason,d.finished_ms::float8 as finished_ms
    from notification_deliveries d join current_companion_inbox n on n.id=d.notice_id
    where n.user_id=$1 order by n.ts desc,n.id,d.channel limit 100`,
        [u!.id],
      ),
    };
  }
}
