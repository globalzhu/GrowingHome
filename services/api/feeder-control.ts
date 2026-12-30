import { z } from "zod";
import {
  feederAction,
  feederPlan,
  feederSample,
  memberFeederAction,
} from "../../packages/contracts/unit-power";
import { DAY, deny, log, ok, sha, uuid } from "./base";
import type { SQL } from "./db";
import { activeProfiles } from "./trial-people";
import { publishedUnitCamera } from "./unit-live";

type Plan = z.infer<typeof feederPlan>;
type Sample = Extract<z.infer<typeof feederSample>, { v: 2 }>;
type Action = z.infer<typeof feederAction>;
type Room = { pet: string; channel: string };
type Reply = {
  ok: boolean;
  command?: {
    id: string;
    kind: "feed" | "stop";
    seconds: 0 | Plan["seconds"];
    expires: number;
  };
};
export type Monitor = {
  kit_id: string;
  asset: string;
  device: string;
  kit_part: boolean;
  revision: number;
  review: boolean;
  plan: Plan | null;
  approval: string | null;
  enabled_ms: number | null;
  waiting_slot: number | null;
  observed_ms: number;
  received_ms: number;
  pulse: number | null;
  half_second: boolean;
  switch_on: boolean | null;
};
type Run = {
  id: string;
  kind: "feed" | "stop";
  actor: string;
  room: Room | null;
  revision: number;
  status:
    "sent" | "queued" | "expired" | "cancelled" | "off" | "blocked" | "unknown";
  expires_ms: number;
};
type Installation = { selected: boolean; scope: string };
const minute = 60000,
  zone = 8 * 3600000;
export const freshMs = 15000;
const startDay = (now: number) => Math.floor((now + zone) / DAY) * DAY - zone;
const weekday = (now: number) => new Date(now + zone).getUTCDay() || 7;
const timeOfDay = (now: number) =>
  new Date(now + zone).toISOString().slice(11, 16);
const dayEnd = (now: number) => startDay(now) + DAY;
const enabled = (p: Plan | null) => !!(p?.automatic || p?.remote);
// The physical switch always needs the 1s cutout. Only a capable edge may
// shorten it, and losing that capability must never lengthen an approved meal.
const supports = (f: Monitor, p: Plan | null) =>
  f.pulse === 1 && (p?.seconds === 1 || (p?.seconds === 0.5 && f.half_second));
const paused = (plan: Plan | null) =>
  plan && { ...plan, automatic: false, remote: false };
export const current = (f: Monitor, now: number) =>
  Number(f.observed_ms) > now - freshMs && Number(f.observed_ms) <= now + 2000;

// Keep reading older keeper tags: only a positive manual allowance proves
// that hand feeding was authorized. An automatic pulse alone never does.
function grant(f: Monitor) {
  const tag =
    /^(keeper|manual):([1-9]\d*):([1-9]|1[0-2]):([0-9a-f]{64})(?::([0-9]|1[0-2]):([1-7]{1,7}))?$/.exec(
      f.approval ?? "",
    );
  const p = f.plan;
  const limit = Number(tag?.[3] ?? p?.dailyLimit ?? 0);
  const manual = tag ? Number(tag[5] ?? 0) : p?.remote ? limit : 0;
  const days = tag?.[6]?.split("").map(Number) ?? p?.weekdays ?? [];
  const scope = tag?.[4] ?? f.approval;
  return {
    mode: tag?.[1],
    revision: Number(tag?.[2]),
    scope,
    limit,
    manual,
    days,
    tag: (mode: "keeper" | "manual", revision: number) =>
      [mode, revision, limit, scope, manual, days.join("")].join(":"),
  };
}
const approved = (f: Monitor, scope: string) => grant(f).scope === scope;

async function keeperMatches(sql: SQL, f: Monitor) {
  const auth = grant(f);
  if (auth.mode !== "keeper" || !f.plan?.automatic) return false;
  const { context } = await import("./keeper-routine");
  const { enabled, revision, schedule } = await context(sql, f.kit_id);
  return (
    enabled &&
    revision === auth.revision &&
    schedule.smart?.feed === true &&
    [schedule.mealAt, ...(schedule.smart.extraTimes ?? [])].join() ===
      f.plan.times.join() &&
    f.plan.times.length === f.plan.dailyLimit &&
    f.plan.dailyLimit <= Math.min(4, auth.limit) &&
    !f.plan.remote &&
    f.plan.reserveAutomatic === true &&
    schedule.smart.weekdays.join() === f.plan.weekdays.join()
  );
}

function planIssue(plan: Plan) {
  const { times, weekdays } = plan;
  if (
    new Set(weekdays).size !== weekdays.length ||
    new Set(times).size !== times.length ||
    (plan.automatic && (!times.length || times.length > plan.dailyLimit))
  )
    return "FEEDER_PLAN";
  if (!plan.automatic) return;
  const slots = weekdays
    .flatMap((d) =>
      times.map((t) => {
        const [h, m] = t.split(":").map(Number);
        return (d - 1) * 1440 + h * 60 + m;
      }),
    )
    .sort((a, b) => a - b);
  if (
    slots.some(
      (t, i) => (slots[i + 1] ?? slots[0] + 7 * 1440) - t < plan.minGapMinutes,
    )
  )
    return "FEEDER_GAP";
}

function checkPlan(plan: Plan) {
  const issue = planIssue(plan);
  if (issue) deny(422, issue);
}

async function active(sql: SQL, kit: string) {
  const [r] = await sql<Run>(
    "select * from gh_feeder_runs where kit_id=$1 and status in ('queued','sent')",
    [kit],
  );
  return r;
}
function overdue(r: Run, now: number) {
  return Number(r.expires_ms) + (r.status === "sent" ? freshMs : 0) <= now;
}

// A late receipt must still belong to the original unit and physical
// pairing. Keep this local identifier out of the staff and mobile payloads.
const timingSource = (f: Monitor) =>
  sha(JSON.stringify([f.kit_id, f.asset, f.device]));

export async function recordReadbacks(sql: SQL, f: Monitor, sample: Sample) {
  const receipt = sample.receipt;
  if (!receipt?.timing || receipt.status === "blocked") return;
  const { onAt, offAt, durationMs } = receipt.timing;
  if (onAt === null && offAt === null) return;
  const [r] = await sql(
    `select sent_ms,expires_ms,on_ms,off_ms from gh_feeder_runs
     where kit_id=$1 and id=$2 and kind='feed' and sent_ms is not null
       and timing_source=$3 and status in ('off','unknown')`,
    [f.kit_id, receipt.id, timingSource(f)],
  );
  if (!r) return;
  // Allow the same 2s of clock skew as ingress. A delayed upload does not
  // extend the original pulse and readback window.
  const earliest = Number(r.sent_ms) - 2000;
  const latest = Math.min(sample.at, Number(r.expires_ms) + freshMs);
  if (
    (onAt !== null &&
      (onAt < earliest ||
        onAt > latest ||
        onAt > Number(r.expires_ms) + 2000 ||
        (r.on_ms !== null && onAt !== Number(r.on_ms)))) ||
    (offAt !== null &&
      (offAt < earliest ||
        offAt > latest ||
        (r.off_ms !== null && offAt !== Number(r.off_ms))))
  )
    return;
  const start = onAt ?? (r.on_ms === null ? null : Number(r.on_ms));
  const end = offAt ?? (r.off_ms === null ? null : Number(r.off_ms));
  if (start !== null && end !== null && end < start) return;
  // The duration comes only from the device's monotonic clock. The two
  // wall readings guard against jumps, never serve as a substitute.
  if (
    durationMs !== null &&
    (onAt === null ||
      offAt === null ||
      Math.abs(offAt - onAt - durationMs) > 100)
  )
    return;
  await sql(
    `update gh_feeder_runs set on_ms=coalesce(on_ms,$3),
      off_ms=coalesce(off_ms,$4), duration_ms=coalesce(duration_ms,$5)
      where kit_id=$1 and id=$2`,
    [f.kit_id, receipt.id, onAt, offAt, durationMs],
  );
}

export async function feederHistory(
  sql: SQL,
  kit: string,
  now: number,
  before?: string,
) {
  const rows = await sql(
    `select id,actor='automatic' scheduled,created_ms::float8 requested,
       sent_ms::float8 sent,on_ms::float8 started,off_ms::float8 stopped,duration_ms,target_ms,
       case when status='sent' and expires_ms<=$2 then 'unknown' else status end as status
     from gh_feeder_runs where kit_id=$1 and kind='feed' and sent_ms is not null
       and ($3::text is null or (sent_ms,id)<(
         select sent_ms,id from gh_feeder_runs
         where kit_id=$1 and kind='feed' and sent_ms is not null and id=$3))
     order by sent_ms desc,id desc limit 30`,
    [kit, now - freshMs, before ?? null],
  );
  return rows.map((r) => ({
    id: r.id,
    source: r.scheduled ? "automatic" : "manual",
    requestedAt: r.requested,
    sentAt: r.sent,
    targetMs: r.target_ms,
    onAt: r.started,
    offAt: r.stopped,
    durationMs: r.duration_ms,
    status: r.status,
  }));
}
async function finish(sql: SQL, id: string, status: Run["status"]) {
  await sql(
    "update gh_feeder_runs set status=$2 where id=$1 and status in ('queued','sent')",
    [id, status],
  );
}
async function configure(
  sql: SQL,
  f: Monitor,
  plan: Plan | null,
  approval: string | null,
  review: boolean,
  now: number,
) {
  await sql(
    "update gh_feeder_runs set status='cancelled' where kit_id=$1 and kind='feed' and status='queued'",
    [f.kit_id],
  );
  await sql(
    `update gh_unit_feeder set revision=revision+1,plan=$2,approval=$3,enabled_ms=$4,review=$5,waiting_slot=null where kit_id=$1`,
    [
      f.kit_id,
      plan && JSON.stringify(plan),
      approval,
      approval && enabled(plan) ? now : null,
      review,
    ],
  );
}

async function smartBlock(sql: SQL, f: Monitor, scope: string, now: number) {
  const r = await active(sql, f.kit_id);
  if (f.review || (r?.status === "sent" && overdue(r, now)))
    return "喂食结果待核实，请管理员现场复核。";
  if (r) return "喂食器正等待回执，请稍后刷新。";
  if (!f.plan || !approved(f, scope))
    return "请管理员先核实出粮量并开启远程或定时喂食。";
  if (!current(f, now)) return "喂食器暂无新读数。";
  if (f.switch_on !== false || !supports(f, f.plan))
    return "请核对喂食器关停状态和点动保护。";
  const { feedingHold } = await import("./painted-care");
  if (await feedingHold(sql, f.kit_id, now))
    return "同缸近期有拒食记录，暂停自动投喂，请人工复核。";
  return null;
}

export async function keeperFeederStatus(
  sql: SQL,
  f: Monitor,
  scope: string,
  now: number,
) {
  const blocked = await smartBlock(sql, f, scope, now);
  const auth = grant(f);
  const linked = auth.mode === "keeper";
  const active = linked && approved(f, scope) && (await keeperMatches(sql, f));
  const remote = !f.review && approved(f, scope) && auth.manual > 0;
  return {
    revision: f.revision,
    ready: !blocked,
    linked,
    active,
    remote,
    automatic: linked ? active : !!f.plan?.automatic,
    dailyLimit: auth.limit,
    minGapMinutes: f.plan?.minGapMinutes ?? 0,
    seconds: f.plan?.seconds ?? null,
    times: f.plan?.times ?? [],
    weekdays: f.plan?.weekdays ?? [],
    reason:
      blocked ??
      (active
        ? `智能饲养已接管，所选日期全缸每天分 ${f.plan!.times.length} 次投喂，手动喂食权限不变，错过不补喂。`
        : auth.mode === "manual" && !f.plan?.automatic
          ? remote
            ? "已停止定时投喂，可在设备面板按原授权手动喂食。"
            : "已停止定时投喂。远程手喂需管理员授权。"
          : `启用后将替换原喂食时间，手动喂食权限不变。全缸每天最多自动投喂 ${Math.min(4, auth.limit)} 次，错过不补喂。`),
  };
}

export type KeeperMeal = {
  feederRevision: number;
  mealAt: string;
  extraTimes?: string[];
  weekdays: number[];
};

export async function configureKeeperFeeder(
  sql: SQL,
  f: Monitor,
  scope: string | null,
  now: number,
  revision: number,
  meal: KeeperMeal | "manual" | null,
) {
  const auth = grant(f);
  if (!meal) {
    // A keeper pause may retain the calibrated pulse for an explicit restart.
    // Never touch a replacement schedule authored on the staff console.
    if (auth.mode === "keeper" && f.plan?.automatic)
      await configure(sql, f, paused(f.plan), f.approval, f.review, now);
    return;
  }
  if (meal === "manual") {
    // An explicit manual choice cancels independent timers too. An all-
    // manual plan intentionally has no enabled_by. Check its stored revision.
    const [confirmed] = await sql(
      `select 1 from gh_keeper_plans where kit_id=$1 and revision=$2
       and jsonb_typeof(data#>'{smart,devices}')='object'
       and data#>'{smart,feed}'='false'::jsonb`,
      [f.kit_id, revision],
    );
    if (!confirmed) deny(409, "FEEDER_STALE");
    if (!f.plan) return;
    if (!scope || !approved(f, scope) || f.review) {
      if (enabled(f.plan) || f.approval)
        await configure(sql, f, paused(f.plan), null, f.review, now);
      return;
    }
    const plan = {
      ...f.plan,
      automatic: false,
      remote: auth.manual > 0,
      dailyLimit: auth.limit,
      // Keep the last timetable so the device panel can show it before
      // an explicit restart. Manual requests do not use these weekdays.
      reserveAutomatic: false,
    };
    await configure(sql, f, plan, auth.tag("manual", revision), false, now);
    return;
  }
  if (f.revision !== meal.feederRevision) deny(409, "FEEDER_STALE");
  if (!scope || !f.plan || (await smartBlock(sql, f, scope, now)))
    deny(409, "FEEDER_UNSAFE");
  const times = [meal.mealAt, ...(meal.extraTimes ?? [])];
  if (times.length > Math.min(4, auth.limit)) deny(422, "FEEDER_PLAN");
  const plan = feederPlan.parse({
    ...f.plan,
    times,
    weekdays: meal.weekdays,
    dailyLimit: times.length,
    // Enforce the gap across edits as well as between scheduled slots.
    minGapMinutes: Math.max(60, f.plan.minGapMinutes),
    // Manual permission lives in the scoped grant, independent of the timer.
    remote: false,
    automatic: true,
    reserveAutomatic: true,
  });
  checkPlan(plan);
  const approval = auth.tag("keeper", revision);
  if (!(await keeperMatches(sql, { ...f, plan, approval })))
    deny(409, "FEEDER_STALE");
  await configure(sql, f, plan, approval, false, now);
}
function describe(r: Run, now: number) {
  const kind = r.kind === "feed" ? "喂食" : "关停";
  const status =
    (r.status === "queued" || r.status === "sent") && overdue(r, now)
      ? r.status === "sent"
        ? "unknown"
        : "expired"
      : r.status;
  if (status === "off")
    return r.kind === "feed"
      ? "喂食器已回读关闭，出粮情况待现场确认"
      : "已回读关闭";
  return (
    kind +
    {
      queued: "请求等待送达",
      sent: "指令已发送，等待回读",
      expired: "请求已过期，未发送",
      cancelled: "请求已取消",
      blocked: "指令被设备拦截，需现场核实",
      unknown: "结果待现场核实",
    }[status]
  );
}

// Count all deliveries for the history/confirmation snapshot. Only scheduled
// deliveries consume an automatic portion or impose a gap on a future slot.
async function usage(sql: SQL, kit: string, now: number) {
  const [u] = await sql(
    `select
    count(*) filter(where sent_ms>=$2)::int used,
    count(*) filter(where sent_ms>=$2 and actor<>'automatic')::int manual,
    min(daily_limit) filter(where sent_ms>=$2 and actor='automatic') ceiling,
    max(sent_ms) filter(where actor='automatic')::float8 last_ms,
    max(sent_ms + gap_minutes*60000) filter(where actor='automatic')::float8 until_ms
    from gh_feeder_runs where kit_id=$1 and kind='feed' and sent_ms>=$3`,
    [kit, startDay(now), now - DAY],
  );
  return u;
}

function earliest(p: Plan, quota: Awaited<ReturnType<typeof usage>>) {
  return Math.max(
    quota.until_ms ?? 0,
    (quota.last_ms ?? 0) + p.minGapMinutes * minute,
  );
}

function deviceBlock(f: Monitor, scope: string, now: number) {
  if (f.review) return "请管理员核实现场";
  if (!f.plan || !approved(f, scope))
    return "请管理员在「喂食设置」重新确认设备和授权";
  if (!current(f, now)) return "喂食器暂无新读数";
  if (f.switch_on !== false) return "喂食器尚未确认关闭";
  if (f.pulse !== 1) return "尚未确认设备支持安全的 1 秒点动";
  if (!supports(f, f.plan)) return "缸边机未确认支持当前喂食时长";
  return null;
}

// Check at display, enqueue and delivery. No schedule setting is a condition
// for a hand feed. A previous pulse must still have a confirmed OFF receipt.
async function manualBlock(sql: SQL, f: Monitor, scope: string, now: number) {
  const block = deviceBlock(f, scope, now);
  if (block) return block;
  const auth = grant(f);
  if (!auth.manual) return "请管理员在「喂食设置」允许远程手动喂食";
  if (auth.mode) {
    const { feedingHold } = await import("./painted-care");
    if (await feedingHold(sql, f.kit_id, now))
      return "同缸近期有拒食记录，暂缓手动投喂";
  }
  return null;
}

async function automaticBlock(
  sql: SQL,
  f: Monitor,
  scope: string,
  now: number,
) {
  if (!f.plan || !approved(f, scope))
    return "请管理员在「喂食设置」重新确认设备和授权";
  // A fresh OFF reading is needed to start, never to disable a schedule.
  if (f.plan.automatic) return null;
  if (!f.plan.times.length) return "请先在「喂食设置」添加自动喂食时间";
  const plan = { ...f.plan, automatic: true };
  if (planIssue(plan)) return "请在「喂食设置」核对餐数和间隔";
  if (grant(f).mode === "keeper" && !(await keeperMatches(sql, { ...f, plan })))
    return "关联计划已暂停或变更，请在「智能饲养计划」中重新启用";
  const block = deviceBlock(f, scope, now);
  if (block) return block;
  const { feedingHold } = await import("./painted-care");
  if (await feedingHold(sql, f.kit_id, now))
    return "同缸近期有拒食记录，暂停自动投喂，请人工复核";
  return null;
}

export async function control(
  sql: SQL,
  f: Monitor,
  scope: string,
  now: number,
) {
  const [latest] = await sql<Run>(
    `select * from gh_feeder_runs where kit_id=$1 order by created_ms desc,
    case when status in ('queued','sent') then 1 else 0 end desc limit 1`,
    [f.kit_id],
  );
  const r = await active(sql, f.kit_id);
  const pending = Boolean(r && !overdue(r, now));
  const review = f.review || Boolean(r?.status === "sent" && !pending);
  const linked = grant(f).mode === "keeper";
  const managed =
    linked && !review && approved(f, scope) && (await keeperMatches(sql, f));
  const quota = await usage(sql, f.kit_id, now);
  const busy = review ? "请管理员核实现场" : pending ? "等待设备回执" : null;
  const why = busy ?? (await manualBlock(sql, f, scope, now));
  const automaticReason =
    busy ??
    (linked && !managed && f.plan?.automatic
      ? "关联计划已暂停或变更，请在「智能饲养计划」中重新启用"
      : await automaticBlock(sql, f, scope, now));
  const plan = f.plan && {
    ...f.plan,
    automatic: !review && (linked ? managed : f.plan.automatic),
    remote: !review && approved(f, scope) && grant(f).manual > 0,
  };
  return {
    revision: f.revision,
    linked,
    active: managed,
    pulse: current(f, now) ? f.pulse : null,
    halfSecond: current(f, now) && f.half_second,
    plan,
    canSetAutomatic: !automaticReason,
    automaticReason,
    usedCount: quota.used,
    manualUsed: quota.manual,
    manualLimit: null,
    manualIndependent: true,
    canFeed: !why,
    reason: why ?? `可申请喂食 ${f.plan?.seconds} 秒`,
    pending,
    review,
    latest: latest ? describe(latest, now) : null,
  };
}

async function allowed(sql: SQL, kit: string, uid: string, room: Room) {
  const [grant] = await sql(
    `select 1 from gh_unit_power p join (${activeProfiles}) m on m.id=p.adopter
    join (${publishedUnitCamera}) l on l.kit_id=p.kit_id
    where m.user_id=$2 and l.channel=$3 and p.kit_id=$4`,
    [room.pet, uid, room.channel, kit],
  );
  return Boolean(grant);
}

async function queue(
  sql: SQL,
  f: Monitor,
  id: string,
  kind: "feed" | "stop",
  actor: string,
  room: Room | null,
  now: number,
  slot: number | null = null,
) {
  const expiry = slot
    ? Math.min(now + 12000, dayEnd(now) - 1000, slot + minute)
    : now + 12000;
  await sql(
    `insert into gh_feeder_runs(id,kit_id,revision,kind,actor,room,created_ms,expires_ms,status,slot_ms,daily_limit,gap_minutes,timing_source)
    values($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$10,$11,$12)`,
    [
      id,
      f.kit_id,
      f.revision,
      kind,
      actor,
      room && JSON.stringify(room),
      now,
      expiry,
      slot,
      kind === "feed" ? f.plan!.dailyLimit : null,
      kind === "feed" ? f.plan!.minGapMinutes : null,
      kind === "feed" ? timingSource(f) : null,
    ],
  );
}

export async function act(
  sql: SQL,
  f: Monitor,
  installed: Installation,
  now: number,
  a: Action,
  member?: { uid: string; room: Room },
) {
  const kit = f.kit_id;
  if (member) {
    memberFeederAction.parse({ ...a, kit });
    if (!(await allowed(sql, kit, member.uid, member.room)))
      deny(403, "FORBIDDEN");
  }
  const actor = member ? "member:" + member.uid : "admin";
  const fingerprint = sha(JSON.stringify([kit, actor, member?.room, a]));
  const [previous] = await sql(
    "select fingerprint from gh_feeder_actions where request=$1",
    [a.request],
  );
  if (previous) {
    if (previous.fingerprint !== fingerprint) deny(409, "CONFLICT");
    return ok;
  }
  if (a.kind !== "stop" && a.revision !== f.revision) deny(409, "FEEDER_STALE");
  const r = await active(sql, kit);
  const pending = r && !overdue(r, now);
  const uncertain = r?.status === "sent" && !pending;
  const review = f.review || uncertain;
  if (r && !pending) await finish(sql, r.id, uncertain ? "unknown" : "expired");
  if (a.kind === "save") {
    checkPlan(a.plan);
    const enable = enabled(a.plan);
    if (
      enable &&
      (!a.confirmed ||
        review ||
        pending ||
        !current(f, now) ||
        f.switch_on !== false ||
        !supports(f, a.plan))
    )
      deny(409, "FEEDER_UNSAFE");
    await configure(
      sql,
      f,
      a.plan,
      enable ? installed.scope : null,
      review,
      now,
    );
  } else if (a.kind === "autoOn" || a.kind === "autoOff") {
    const automatic = a.kind === "autoOn";
    if (!f.plan || f.plan.automatic === automatic) deny(409, "FEEDER_STALE");
    if (
      review ||
      pending ||
      (await automaticBlock(sql, f, installed.scope, now))
    )
      deny(409, "FEEDER_UNSAFE");
    // Keep the exact original grant, including any keeper revision. Starting
    // only arms future slots. Neither operation ever queues a device command.
    await configure(sql, f, { ...f.plan, automatic }, f.approval, false, now);
  } else if (a.kind === "pause") {
    await configure(sql, f, paused(f.plan), null, review, now);
  } else if (a.kind === "review") {
    if (!review || pending || !current(f, now) || f.switch_on !== false)
      deny(409, "FEEDER_UNSAFE");
    await configure(sql, f, paused(f.plan), null, false, now);
  } else if (a.kind === "stop") {
    // A dispatched pulse may already have delivered food. Never refund it.
    if (pending && r.kind === "feed")
      await finish(sql, r.id, r.status === "sent" ? "unknown" : "cancelled");
    await configure(
      sql,
      f,
      paused(f.plan),
      null,
      review || Boolean(pending && r.kind === "feed" && r.status === "sent"),
      now,
    );
    if (!pending || r.kind !== "stop")
      await queue(sql, f, a.request, "stop", actor, null, now);
  } else {
    if (review || pending || (await manualBlock(sql, f, installed.scope, now)))
      deny(409, "FEEDER_BLOCKED");
    await queue(sql, f, a.request, "feed", actor, member?.room ?? null, now);
  }
  await sql(
    "insert into gh_feeder_actions(request,kit_id,actor,kind,fingerprint,created_ms) values($1,$2,$3,$4,$5,$6)",
    [a.request, kit, actor, a.kind, fingerprint, now],
  );
  await log(sql, actor, "unit_feeder_" + a.kind, kit, a, now);
  return ok;
}

async function send(
  sql: SQL,
  r: Run,
  now: number,
  plan: Plan | null,
): Promise<Reply> {
  if (r.kind === "feed" && !plan) return ok;
  const seconds = r.kind === "feed" ? plan!.seconds : 0;
  const expires = Math.min(now + 8000, Number(r.expires_ms));
  const sent = await sql(
    `update gh_feeder_runs set status='sent',sent_ms=$2,expires_ms=$3,target_ms=$4
    where id=$1 and status='queued' and expires_ms>$2 returning id`,
    [r.id, now, expires, seconds === 0 ? null : seconds * 1000],
  );
  if (!sent.length) return ok;
  return {
    ok: true,
    command: {
      id: r.id,
      kind: r.kind,
      seconds,
      expires,
    },
  };
}

// Each response is committed before transmission. A sent command is never
// returned again, even if the response or its receipt is lost.
export async function dispatch(
  sql: SQL,
  f: Monitor,
  scope: string,
  now: number,
  sample: Sample | null,
): Promise<Reply> {
  const kit = f.kit_id;
  const r = await active(sql, kit);
  const alert = async () => {
    if (!f.review || enabled(f.plan))
      await configure(sql, f, paused(f.plan), null, true, now);
    return ok;
  };
  if (r && overdue(r, now)) {
    await finish(sql, r.id, r.status === "sent" ? "unknown" : "expired");
    if (r.status === "sent" || f.switch_on) return alert();
    return ok;
  }
  // The first live poll crossing a scheduled minute can arm it. When
  // a manual pulse overlaps a scheduled meal, wait for its OFF receipt
  // and a subsequent fresh poll within that same minute.
  const slot = Math.floor(now / minute) * minute;
  const due =
    sample &&
    f.plan?.automatic &&
    Number(f.enabled_ms) < slot &&
    (Number(f.received_ms) < slot || Number(f.waiting_slot) === slot) &&
    Number(f.received_ms) > now - freshMs &&
    now - sample.at <= 8000 &&
    f.plan.times.includes(timeOfDay(now));
  const keepSlot = () =>
    sql("update gh_unit_feeder set waiting_slot=$2 where kit_id=$1", [
      kit,
      slot,
    ]);
  if (r?.status === "sent") {
    if (sample?.receipt?.id === r.id) {
      const status = f.switch_on ? "unknown" : sample.receipt.status;
      await finish(sql, r.id, status);
      if (status !== "off") return alert();
    } else if (f.switch_on && now > Number(r.expires_ms) + 1000) {
      await finish(sql, r.id, "unknown");
      return alert();
    } else {
      if (due && r.kind === "feed" && r.actor !== "automatic") await keepSlot();
      return ok;
    }
  }
  if (r?.kind === "stop" && r.status === "queued")
    return sample ? send(sql, r, now, null) : ok;
  if (f.switch_on) return alert();
  if (
    (enabled(f.plan) || f.approval) &&
    (!approved(f, scope) || !supports(f, f.plan))
  ) {
    await configure(sql, f, paused(f.plan), null, f.review, now);
    return ok;
  }
  if (!sample || f.review) return ok;
  if (r?.kind === "feed" && r.status === "queued") {
    if (
      r.revision !== f.revision ||
      now - sample.at > 8000 ||
      (r.room &&
        !(await allowed(sql, kit, r.actor.slice("member:".length), r.room))) ||
      (await manualBlock(sql, f, scope, now))
    ) {
      await finish(sql, r.id, "cancelled");
      return ok;
    }
    if (due) await keepSlot();
    return send(sql, r, now, f.plan);
  }
  if (due && f.plan?.automatic) {
    if (r) {
      if (r.kind === "feed" && r.actor !== "automatic") await keepSlot();
      return ok;
    }
    if (
      grant(f).mode === "keeper" &&
      (!(await keeperMatches(sql, f)) || (await smartBlock(sql, f, scope, now)))
    ) {
      await configure(sql, f, paused(f.plan), f.approval, f.review, now);
      return ok;
    }
    const quota = await usage(sql, kit, now);
    if (
      deviceBlock(f, scope, now) ||
      !f.plan.weekdays.includes(weekday(now)) ||
      quota.used - quota.manual >=
        Math.min(quota.ceiling ?? f.plan.dailyLimit, f.plan.dailyLimit) ||
      dayEnd(now) - now <= 2000
    )
      return ok;
    const ready = earliest(f.plan, quota);
    if (now < ready) {
      if (ready < slot + minute) await keepSlot();
      return ok;
    }
    if (
      (
        await sql(
          "select 1 from gh_feeder_runs where kit_id=$1 and slot_ms=$2",
          [kit, slot],
        )
      ).length
    )
      return ok;
    await queue(sql, f, uuid(), "feed", "automatic", null, now, slot);
    return send(sql, await active(sql, kit), now, f.plan);
  }
  return ok;
}
