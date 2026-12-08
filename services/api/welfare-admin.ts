import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, deny, log, one } from "./base";
import type { SQL, Row } from "./db";
import { latestWeight } from "./vet-health";
import {
  afterReturn,
  canBuy,
  demoPolicy,
  snackLimit,
  seedSlots,
} from "./welfare";
import { refund } from "./orders";
import { advance, endPlay } from "./play";
import { finishVoice } from "./voice";

const defaults = {
  ...demoPolicy,
  play_daily_seconds: 1200,
  play_seat_seconds: 60,
  play_cooldown_seconds: 300,
  voice_per_hour: 6,
  voice_volume_percent: 20,
  allow_meal: true,
  allow_snack: true,
  weight_min_g: null,
  weight_max_g: null,
};
function settings(p: Row) {
  return Object.fromEntries(
    Object.entries(defaults).map(([key, value]) => [
      key,
      p.policy[key] ?? value,
    ]),
  );
}
async function usage(sql: SQL, p: Row, now: number) {
  const start = Date.parse(day(now) + "T00:00:00Z");
  const [totals] = await sql(
    `select
    count(*) filter(where s.kind='snack')::int as snacks,count(*) filter(where s.kind='meal')::int as meals,
    (select count(*)::int from voice_notes where pet=$1 and state='played' and played_ms > $4 and played_ms<=$3) voice_hour,
    (select floor(coalesce(sum(greatest(0,least(coalesce(ended_ms,$3),deadline_ms,$3)-greatest(started_ms,$2))),0)/1000)::int
      from controls where pet=$1 and started_ms is not null and deadline_ms>$2) play_seconds
    from jobs j join slots s on s.id=j.slot where j.pet=$1 and j.state='served' and j.served_ms between $2 and $3`,
    [p.id, start, now, now - 3600000],
  );
  return { ...totals, limit: snackLimit(p) };
}
export async function publicBudget(sql: SQL, p: Row, now: number) {
  const policy = settings(p);
  const ledger = await sql(
    `select s.kind,j.served_ms::float8,h.grams from jobs j join slots s on s.id=j.slot left join hopper_dispenses h on h.job=j.id
    where j.pet=$1 and j.state='served' and j.served_ms between $2 and $3 order by j.served_ms desc,j.id`,
    [p.id, Date.parse(day(now) + "T00:00:00Z"), now],
  );
  return {
    waiting_for_pet:
      p.health === "active" &&
      !p.maintenance &&
      !p.stream_paused &&
      !p.policy.onboarding_hold &&
      p.fault === "absent",
    usage: await usage(sql, p, now),
    play_daily_seconds: ["cat", "dog"].includes(p.species)
      ? policy.play_daily_seconds
      : 0,
    voice_per_hour: ["cat", "dog", "parrot"].includes(p.species)
      ? policy.voice_per_hour
      : 0,
    quiet_start: policy.quiet_start,
    quiet_end: policy.quiet_end,
    allow_meal: canBuy(p, "meal"),
    allow_snack: canBuy(p, "snack"),
    ledger,
    public_note: p.public_note,
    return_ms: p.return_ms == null ? null : Number(p.return_ms),
  };
}
async function view(sql: SQL, p: Row, now: number) {
  const pending = await one(
    sql,
    `select count(*) filter(where o.state='paid')::int paid,count(*) filter(where o.state='pending' and o.hold_until>$2)::int pending
   from orders o join slots s on o.slot=s.id where s.pet=$1`,
    [p.id, now],
  );
  const decisions = await sql(
    `select ts::float8,case when action like 'welfare.play.%' or action='welfare.voice' then 'welfare.interaction' else action end as action,coalesce(detail->>'reason',detail->>'result') reason, detail->>'slot' slot from audit where target=$1
   and action in ('welfare.dispatch','welfare.reserve','welfare.weight','welfare.adjust','welfare.play.queue','welfare.play.command','welfare.voice') order by ts desc,id desc limit 25`,
    [p.id],
  );
  const [gateway] = await sql(
    "select version<>ack_version or not online as pending from gateways where habitat_id=$1",
    [p.habitat],
  );
  return {
    id: p.id,
    name: p.name,
    species: p.species,
    health: p.health,
    version: p.welfare_version,
    maintenance: p.maintenance,
    public_note: p.public_note,
    return_ms: p.return_ms == null ? null : Number(p.return_ms),
    policy: settings(p),
    usage: await usage(sql, p, now),
    weight_g: (await latestWeight(sql, p.id, now))?.grams ?? null,
    weight_alert: !!p.policy.weight_limited,
    gateway_pending: gateway?.pending ?? true,
    pending,
    decisions,
  };
}
async function pet(sql: SQL, id: string) {
  return one(sql, "select * from pets where id=$1 for update", [id]);
}

export async function checkLegacyWelfare(c: Context, id: string) {
  const p = await pet(c.sql, id);
  if (p.health === "departed") deny(409, "RESIDENT_DEPARTED");
  if (p.welfare_managed) deny(409, "WELFARE_CHANGED");
}

// Keep completed portions and then the oldest paid bookings before unpaid holds.
// The regular meal belongs to the resident even when every sponsor is refunded.
async function reconcile(sql: SQL, p: Row, now: number) {
  const orders = await sql(
    `select o.*,s.kind,s.due_ms,s.day,s.capacity from orders o join slots s on o.slot=s.id
   where s.pet=$1 and (o.state in ('paid','pending') or (o.state='served' and s.day>=$2))
   order by s.day,case o.state when 'served' then 0 when 'paid' then 1 else 2 end,o.created_ms,o.id`,
    [p.id, day(now)],
  );
  const taken = new Map<string, number>();
  for (const o of orders) {
    const count = taken.get(o.day) ?? 0;
    if (o.state === "served") {
      if (o.kind === "snack") taken.set(o.day, count + 1);
      continue;
    }
    const unavailable = p.health !== "active" && !afterReturn(p, o, now);
    const capped =
      o.kind === "snack" && count >= Math.min(o.capacity, snackLimit(p));
    if (!unavailable && canBuy(p, o.kind) && !capped) {
      if (
        o.kind === "snack" &&
        (o.state === "paid" || Number(o.hold_until) > now)
      )
        taken.set(o.day, count + 1);
      continue;
    }
    if (o.state === "pending")
      await sql(
        "update orders set state='cancelled',cancel_reason='welfare' where id=$1",
        [o.id],
      );
    else
      await refund(sql, o, now, unavailable ? "health" : "welfare-adjustment");
    await log(
      sql,
      "welfare",
      "welfare.adjust",
      p.id,
      {
        slot: o.slot,
        reason: unavailable
          ? "PET_UNAVAILABLE"
          : capped
            ? "MEAL_SLOT_FULL"
            : "PRODUCT_RESTRICTED",
      },
      now,
    );
  }
}
export async function refreshWeight(sql: SQL, id: string, now: number) {
  const p = await pet(sql, id);
  if (p.health === "departed") return;
  const policy = p.policy;
  const weight = await latestWeight(sql, id, now);
  const limited = !!(
    weight &&
    policy.weight_min_g != null &&
    policy.weight_max_g != null &&
    (weight.grams < policy.weight_min_g || weight.grams > policy.weight_max_g)
  );
  if (!!policy.weight_limited === limited) return;
  p.policy = { ...policy, weight_limited: limited };
  await sql("update pets set policy=$1 where id=$2", [
    JSON.stringify(p.policy),
    id,
  ]);
  await log(
    sql,
    "welfare",
    "welfare.weight",
    id,
    { reason: limited ? "WEIGHT_LIMIT" : "WEIGHT_RESET" },
    now,
  );
  await reconcile(sql, p, now);
}
export async function updatePolicy(
  c: Context,
  id: string,
  policy: Row,
  reviewed: boolean,
) {
  const { sql, now } = c,
    p = await pet(sql, id);
  if (p.health === "departed") deny(409, "RESIDENT_DEPARTED");
  const { weight_min_g: a, weight_max_g: b } = policy;
  if ((a == null) !== (b == null) || a > b) deny(422, "INVALID_WEIGHT_RANGE");
  const next = { ...p.policy, ...policy };
  if (reviewed) delete next.onboarding_hold;
  await sql("update pets set policy=$1 where id=$2", [
    JSON.stringify(next),
    id,
  ]);
  if (p.policy.onboarding_hold && reviewed) await seedSlots(sql, now, id);
  await sql(
    "update slots set capacity=$2 where pet=$1 and kind='snack' and day>=$3",
    [id, Math.max(1, next.snacks), day(now)],
  );
  await refreshWeight(sql, id, now);
  const fresh = await pet(sql, id);
  await reconcile(sql, fresh, now);
  await advance(sql, fresh, now, !!c.env.fleet);
  if (fresh.policy.voice_per_hour === 0)
    await stopVoices(sql, id, now, "VOICE_HOURLY_LIMIT");
}
async function stopVoices(sql: SQL, id: string, now: number, reason: string) {
  for (const n of await sql(
    "select * from voice_notes where pet=$1 and state in ('review','approved','transcribing')",
    [id],
  ))
    await finishVoice(sql, n, "suppressed", reason, now);
}
export async function setStatus(
  c: Context,
  id: string,
  health: string,
  note = "",
  back: number | null = null,
  emergency = false,
) {
  const { sql, now } = c;
  const old = await pet(sql, id);
  if (old.health === "departed") deny(409, "RESIDENT_DEPARTED");
  if (emergency && old.health === "resting") note = old.public_note;
  if (health === "active" && old.policy.onboarding_hold)
    deny(409, "WELFARE_REVIEW_REQUIRED");
  if (
    health === "active" &&
    (
      await sql("select 1 from applications where pet=$1 and state='away'", [
        id,
      ])
    ).length
  )
    deny(409, "STILL_AWAY");
  const p = await one(
    sql,
    "update pets set health=$1,public_note=$2,return_ms=$3 where id=$4 returning *",
    [health, note, back, id],
  );
  if (health !== "active") {
    await sql("delete from watch_tickets where pet=$1", [id]);
    await stopVoices(sql, id, now, "PET_UNAVAILABLE");
    await endPlay(
      sql,
      p,
      emergency ? "EMERGENCY_STOP" : "PET_UNAVAILABLE",
      now,
    );
    await reconcile(sql, p, now);
    await sql(
      `update jobs j set state='refunded',cause='PET_UNAVAILABLE' from slots s where j.slot=s.id and j.pet=$1
     and j.state in ('scheduled','queued','manual','waiting_pet','retrying') and s.kind='snack'
     and not exists(select 1 from job_orders jo join orders o on o.id=jo.order_id where jo.job=j.id and o.state='paid')`,
      [id],
    );
  }
}
function publicNote(text: string) {
  const value = text.normalize("NFKC").replace(/[\s\u200b-\u200f\ufeff]/g, "");
  if (
    /[\x00-\x1f@<>]|https?:|www\.|[a-z0-9]+\.[a-z]{2,}|\d{4,}|联系|微信|电话|地址|坐标|经度|纬度|路\d|街道|区.{0,12}路|医院|处方|用药|[a-z]+(street|avenue|road|hospital)|\d+[,，]\d+/i.test(
      value,
    ) ||
    /[\x00-\x1f]/.test(text)
  )
    deny(422, "UNSAFE_PUBLIC_NOTE");
  return text;
}
export async function welfareAdmin(op: Op, c: Context) {
  const {
    sql,
    params: { id },
    body: b,
    now,
  } = c;
  if (op === "weightAlerts")
    return one(
      sql,
      "select count(*)::int as open from pets where health<>'departed' and policy->>'weight_limited'='true'",
    );
  if (op === "welfareDesk") {
    const items = [];
    for (const p of await sql("select * from pets order by name,id"))
      items.push(await view(sql, p, now));
    return { items };
  }
  if (op !== "saveWelfare" && op !== "setResidence") return;
  const p = await pet(sql, id);
  if (p.health === "departed") deny(409, "RESIDENT_DEPARTED");
  if (p.welfare_version !== b.version) deny(409, "WELFARE_CHANGED");
  if (op === "saveWelfare") await updatePolicy(c, id, b.policy, true);
  else {
    if (
      b.health === "away"
        ? b.return_ms == null ||
          b.return_ms <= now ||
          b.return_ms > now + 30 * DAY
        : b.return_ms !== null
    )
      deny(422, "INVALID_RETURN");
    await setStatus(c, id, b.health, publicNote(b.public_note), b.return_ms);
  }
  await sql(
    "update pets set welfare_managed=true where id=$1 and not welfare_managed",
    [id],
  );
  return view(sql, await pet(sql, id), now);
}
