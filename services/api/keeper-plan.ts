import { z } from "zod";
import {
  keeperPlanEdit,
  keeperAssessment,
  keeperSchedule,
  storedSchedule,
  type KeeperSchedule,
  type KeeperPlanEdit,
  type KeeperPlanView,
} from "../../packages/contracts/keeper-plan";
import { DAY, deny, log, uuid, type Context } from "./base";
import type { Row, SQL } from "./db";
import { keeperArchive, type KeeperArchive } from "./keeper-archive";
import {
  anyAutomatic,
  context,
  binding,
  planEvent,
  slots,
  standard,
  unitFacts,
  validateTiming,
} from "./keeper-routine";
import { installed, outletReadings } from "./unit-power";
import { publishedUnitCamera } from "./unit-live";
import { syncSmartFeeder } from "./unit-feeder";
import { feedingDays, paintedPlan, paintedRoutine } from "./painted-care";
import { activeProfiles } from "./trial-people";

export const petID = z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/);
type Viewer = {
  user: string;
  admin: boolean;
  pet: string | null;
  profile: string | null;
  owner: boolean;
  name: string;
};
export async function mobileAccess(sql: SQL, user: string, pet: string) {
  const [p] = await sql(
    `select u.kit_id,m.id,m.id=p.adopter as owner,p.content->>'name' name
   from gh_trial_pets p join gh_trial_pet_units u on u.pet_id=p.id
   join (${activeProfiles}) m on m.user_id=$2
   left join gh_unit_power w on w.kit_id=u.kit_id
   where p.id=$1 and p.published and (m.id=p.adopter or m.id=w.adopter or
    exists (select 1 from gh_trial_adoptions a where a.pet_id=p.id and a.user_id=$2))`,
    [pet, user],
  );
  if (!p) return null;
  const viewer: Viewer = {
    user,
    admin: false,
    pet,
    profile: p.id,
    owner: !!p.owner,
    name: p.name,
  };
  return { viewer, kit: String(p.kit_id) };
}

type Access = Awaited<ReturnType<typeof access>>;
export async function access(
  sql: SQL,
  kit: string,
  viewer: Viewer,
  now: number,
) {
  const ctx = await context(sql, kit),
    r = ctx.row;
  const canEnable = Boolean(
    r.strip &&
    (viewer.admin || (viewer.profile && viewer.profile === r.operator)),
  );
  const reviewers: string[] = r.reviewers;
  const canReview =
    viewer.profile !== null && reviewers.includes(viewer.profile);
  const canEdit =
    viewer.admin || canEnable || ((viewer.owner || canReview) && !ctx.enabled);
  const checked = Boolean(r.strip && (await installed(sql, r, true)));
  const online = Boolean(
    r.strip &&
    Number(r.observed_ms) > now - 15000 &&
    Number(r.observed_ms) <= now + 2000 &&
    (r.states?.length === 3 || r.states?.length === 4) &&
    r.states.every((x: unknown) => typeof x === "boolean"),
  );
  const ready = online && checked && r.kit_data.unit.purpose !== "bench";
  const painted = await paintedPlan(
    sql,
    r,
    ctx.fingerprint,
    now,
    ready,
    viewer.admin || viewer.owner || canReview,
  );
  const [pending] = await sql(
    `select * from gh_keeper_proposals
    where kit_id=$1 and revision=$2 and
      (case when data ? 'smart' then binding=coalesce($5::text,binding) else binding=$3 end)
      and created_ms>$4`,
    [kit, ctx.revision, ctx.fingerprint, now - DAY * 7, painted?.token ?? null],
  );
  const [ai] = await sql(
    `select * from gh_keeper_assessments where kit_id=$1 and scope=$2`,
    [kit, ctx.scope],
  );
  const assessment = ai ? keeperAssessment.parse(ai.data) : null;
  const assessmentCurrent = Boolean(
    ai &&
    ai.binding === ctx.fingerprint &&
    ai.revision === ctx.revision &&
    Number(ai.at_ms) > now - 3600000 &&
    Number(ai.at_ms) <= now,
  );
  return {
    ...ctx,
    painted,
    canEnable,
    canEdit,
    online,
    ready,
    checked,
    canReview,
    reviewers,
    pending,
    canAssess: viewer.admin || viewer.owner || canEnable || canReview,
    assessment,
    assessmentCurrent,
  };
}

function cause(ctx: Access) {
  const {
    row: r,
    checked,
    online,
    enabled,
    canEnable,
    reviewers,
    canReview,
    pending,
  } = ctx;
  if (!r.strip) return "尚未绑定插排，暂不能自动执行。";
  if (r.kit_data.phase === "paused") return "单元已暂停，请管理员核对后恢复。";
  if (r.kit_data.unit.purpose === "bench") return "测试单元不能自动执行。";
  if (!checked)
    return "安装信息不匹配、设备故障或维修后待复检。请管理员核对设备台账。";
  if (!online)
    return enabled
      ? "暂未收到新读数，恢复后不补发过期指令。"
      : "等候插排回报三路最新读数。";
  if (enabled && ctx.schedule.smart && ctx.painted) {
    if (ctx.schedule.smart.devices?.bask !== false && !ctx.painted.baskReady)
      return "晒背灯暂无有效读数，请现场核对灯具通断。";
    if (
      ctx.schedule.smart.feed &&
      (!ctx.painted.feeder?.active || ctx.painted.hold)
    )
      return "自动投喂已暂停，请核对喂食器和进食记录。";
  }
  if (enabled) return "按北京时间执行，人工操作优先。";
  if (pending) return "新安排等待认养人同意，当前计划保持不变。";
  if (!anyAutomatic(ctx.schedule))
    return "四项均已选手动，智能计划没有自动任务。";
  if (!canEnable) return "启用设备需管理员或获设备授权的成员确认。";
  if (!reviewers.length)
    return "暂无认养人，确认保存后自动执行。请先核对插孔。";
  if (
    r.consent_binding !== ctx.fingerprint &&
    (!canReview || reviewers.length > 1)
  )
    return "首次启用需先取得认养人同意。";
  return "设备已连接。核对插孔并授权后，从下一个计划时间开始执行。";
}

function scheduleText(s: KeeperSchedule, wet: boolean) {
  const modes = s.smart?.devices;
  const parts = [
    modes?.light === false
      ? "照明手动"
      : "照明 " + s.lightOn + "–" + s.lightOff,
  ];
  if (wet)
    parts.push(modes?.oxygen === false ? "打氧泵手动" : "打氧泵 " + s.oxygenAt);
  if (s.smart) {
    parts.push(
      modes?.bask === false
        ? "晒背手动"
        : "晒背 " + s.smart.baskOn + "–" + s.smart.baskOff,
    );
    parts.push(
      s.smart.feed
        ? "喂食器 " +
            feedingDays(s.smart.weekdays) +
            " " +
            [s.mealAt, ...s.smart.extraTimes].join("、")
        : modes
          ? "喂食器手动"
          : "喂食器未联动",
    );
  }
  return parts.join("，") + "。";
}
const identity = (v: Viewer) => (v.admin ? "admin" : v.profile!);
const withdrawable = (v: Viewer, p: Row) => v.admin || p.author === identity(v);

async function applyPlan(
  sql: SQL,
  ctx: Access,
  v: Viewer,
  now: number,
  title: string,
  data: KeeperSchedule | null,
  rationale: string,
  automaticBy: string | null,
  consent: boolean,
) {
  const r = ctx.row,
    kit = r.id;
  const schedule = data ?? standard(r.kit_data);
  const fingerprint = binding(r, schedule);
  // A confirmed all-manual change still has to stop prior timers. It leaves
  // no running schedule and must never grant future automatic execution.
  const runningBy = anyAutomatic(schedule) ? automaticBy : null;
  if (automaticBy && automaticBy !== "admin" && automaticBy !== r.operator)
    deny(409, "CONFLICT");
  if (automaticBy && (!ctx.checked || r.kit_data.unit.purpose === "bench"))
    deny(409, "POWER_STALE");
  const updated = await sql(
    `insert into gh_keeper_plans
    (kit_id,revision,data,enabled_by,enabled_at,binding,updated_ms,rationale,consent_binding)
    values($1,1,$2,$3,$4,$5,$6,$8,$9)
    on conflict(kit_id) do update set revision=gh_keeper_plans.revision+1,
      data=excluded.data,enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at,
      binding=excluded.binding,updated_ms=excluded.updated_ms,rationale=excluded.rationale,
      consent_binding=excluded.consent_binding
      where gh_keeper_plans.revision=$7 returning revision`,
    [
      kit,
      data ? JSON.stringify(data) : null,
      runningBy,
      runningBy ? now : null,
      runningBy ? fingerprint : null,
      now,
      ctx.revision,
      rationale,
      consent ? fingerprint : null,
    ],
  );
  if (!updated.length) deny(409, "CONFLICT");
  if (schedule.smart || ctx.schedule.smart) {
    const meal = automaticBy && schedule.smart?.feed;
    if (
      automaticBy &&
      schedule.smart?.devices?.bask !== false &&
      !ctx.painted?.baskReady
    )
      deny(409, "POWER_STALE");
    if (meal && !ctx.painted?.feeder?.ready) deny(409, "FEEDER_UNSAFE");
    await syncSmartFeeder(
      sql,
      kit,
      now,
      Number(updated[0].revision),
      meal && schedule.smart
        ? {
            mealAt: schedule.mealAt,
            extraTimes: schedule.smart.extraTimes,
            weekdays: schedule.smart.weekdays,
            feederRevision: ctx.painted!.feeder!.revision,
          }
        : automaticBy && schedule.smart?.devices
          ? "manual"
          : null,
    );
  }
  await sql("delete from gh_keeper_proposals where kit_id=$1", [kit]);
  const detail =
    scheduleText(schedule, unitFacts(r.kit_data, schedule).wet) +
    (runningBy
      ? "从下一项开始执行。"
      : automaticBy
        ? "已切换为全手动。"
        : "自动执行已暂停。");
  await planEvent(sql, kit, now, title, detail);
  await log(
    sql,
    v.admin ? "admin" : v.user,
    "keeper_plan_change",
    kit,
    { revision: ctx.revision + 1, title },
    now,
  );
}

async function editPlan(
  sql: SQL,
  kit: string,
  v: Viewer,
  now: number,
  edit: KeeperPlanEdit,
) {
  const ctx = await access(sql, kit, v, now);
  const {
    row: r,
    revision,
    fingerprint,
    canEdit,
    canEnable,
    ready,
    enabled,
    canReview,
    pending: p,
    reviewers,
  } = ctx;
  const actor = identity(v);
  if (edit.revision !== revision) deny(409, "CONFLICT");
  if (edit.action === "suggest") {
    if (canEdit || !v.pet) deny(403, "FORBIDDEN");
    const [n] = await sql(
      "select count(*)::int n from gh_keeper_suggestions where user_id=$1 and at_ms>$2",
      [v.user, now - 3600000],
    );
    if (n.n >= 8) deny(429, "SLOW_DOWN");
    await sql(
      "insert into gh_keeper_suggestions(id,kit_id,pet_id,user_id,at_ms,note) values($1,$2,$3,$4,$5,$6)",
      [uuid(), kit, v.pet, v.user, now, edit.note],
    );
    return;
  }
  if (edit.action === "resolve") {
    if (!canEdit) deny(403, "FORBIDDEN");
    const rows = await sql(
      "update gh_keeper_suggestions set resolved_ms=$3 where id=$1 and kit_id=$2 and resolved_ms is null returning id",
      [edit.id, kit, now],
    );
    if (!rows.length) deny(409, "CONFLICT");
    return;
  }
  if (edit.action === "pause") {
    if (!canEnable) deny(403, "FORBIDDEN");
    return applyPlan(
      sql,
      ctx,
      v,
      now,
      "暂停自动执行",
      r.schedule ? ctx.schedule : null,
      r.rationale ?? "",
      null,
      r.consent_binding === fingerprint,
    );
  }
  if ("id" in edit) {
    if (!p || p.id !== edit.id) deny(409, "CONFLICT");
    if (edit.action === "withdraw" ? !withdrawable(v, p) : !canReview)
      deny(403, "FORBIDDEN");
    if (
      edit.action === "approve" &&
      p.data.smart &&
      (edit.smartToken !== p.binding ||
        (p.data.smart.devices && !edit.modesConfirmed))
    )
      deny(409, "CONFLICT");
    await log(
      sql,
      v.user,
      "keeper_plan_" + edit.action,
      kit,
      { proposal: p.id },
      now,
    );
    if (edit.action !== "approve") {
      await sql("delete from gh_keeper_proposals where id=$1", [p.id]);
      return planEvent(
        sql,
        kit,
        now,
        edit.action === "withdraw" ? "已撤回调整" : "认养人未同意",
        "保留原关爱计划。",
      );
    }
    if (p.approvals.includes(actor)) deny(409, "CONFLICT");
    const votes = [...p.approvals, actor];
    if (!reviewers.every((id) => votes.includes(id))) {
      await sql("update gh_keeper_proposals set approvals=$2 where id=$1", [
        p.id,
        JSON.stringify(votes),
      ]);
      return planEvent(sql, kit, now, "认养人已同意", "等待其余认养人确认。");
    }
    if (p.automatic_by && !ready) deny(409, "POWER_STALE");
    const proposed = validateTiming(storedSchedule.parse(p.data));
    return applyPlan(
      sql,
      ctx,
      v,
      now,
      "认养人已同意关爱计划",
      proposed,
      p.rationale,
      p.automatic_by,
      true,
    );
  }
  const smart = edit.action === "smart";
  if (
    smart
      ? !ctx.painted?.canEdit || (edit.start && !canEnable)
      : !canEdit || (edit.action === "enable" && !canEnable)
  )
    deny(403, "FORBIDDEN");
  // A client unaware of S4 or the feeder must not overwrite or reactivate
  // a combined plan through a simple lighting edit.
  if (
    ctx.schedule.smart &&
    !smart &&
    !(edit.action === "reset" && v.admin && !unitFacts(r.kit_data).painted)
  )
    deny(409, "CONFLICT");
  if (edit.approvalToken !== undefined && edit.approvalToken !== fingerprint)
    deny(409, "CONFLICT");
  if (p) deny(409, "CONFLICT");
  const enable = edit.action === "enable";
  if (enable && enabled) deny(409, "CONFLICT");
  if (enable && !ready) deny(409, "POWER_STALE");
  let data: KeeperSchedule | null = enable && r.schedule ? ctx.schedule : null;
  let rationale = enable ? (r.rationale ?? "") : "";
  if (smart) {
    const {
      action,
      approvalToken,
      smartToken,
      revision,
      start,
      confirmed,
      ...fields
    } = edit;
    if (smartToken !== ctx.painted?.token) deny(409, "CONFLICT");
    if (ctx.schedule.smart?.devices && !fields.smart.devices)
      deny(409, "CONFLICT");
    if (start && !confirmed) deny(422, "INPUT");
    if (
      start &&
      (!ready ||
        (fields.smart.devices?.bask !== false && !ctx.painted.baskReady))
    )
      deny(409, "POWER_STALE");
    if (start && fields.smart.feed && !ctx.painted.feeder?.ready)
      deny(409, "FEEDER_UNSAFE");
    data = validateTiming(storedSchedule.parse(fields));
    rationale =
      "东锦白天活动，上岸晒背调节体温，夜间关灯休息。" +
      (fields.smart.feed
        ? "启用后替换原定时，手动喂食权限不变，所选日期每天自动投喂 " +
          (1 + fields.smart.extraTimes.length) +
          " 次。"
        : fields.smart.devices && start
          ? "喂食器切换为手动，停止原定时投喂。"
          : "不接管独立喂食计划，已关联的投喂会暂停。");
  } else if (edit.action === "save") {
    const { action, approvalToken, assessmentAt, revision, ...fields } = edit;
    data = validateTiming(keeperSchedule.parse(fields));
    if (assessmentAt !== undefined) {
      const ai = ctx.assessment;
      if (
        !ctx.assessmentCurrent ||
        !ai ||
        ai.at !== assessmentAt ||
        binding(r, ai.recommendation) !== binding(r, data)
      )
        deny(409, "CONFLICT");
      rationale = ai.reason;
    }
  }
  // Pre-v36 clients had no automatic-save warning. Never grant a switch
  // action based solely on an older client's unbound edit.
  const automaticBy = smart
    ? edit.start
      ? actor
      : null
    : enable ||
        (!ctx.schedule.smart &&
          !reviewers.length &&
          canEnable &&
          edit.approvalToken &&
          ctx.checked &&
          r.kit_data.unit.purpose !== "bench")
      ? actor
      : null;
  const votes = canReview ? [actor] : [];
  if (
    reviewers.length &&
    !(enable && r.consent_binding === fingerprint) &&
    !reviewers.every((id) => votes.includes(id))
  ) {
    const proposed = data ?? standard(r.kit_data),
      id = uuid();
    await sql(
      `insert into gh_keeper_proposals(kit_id,id,revision,binding,author,created_ms,data,rationale,automatic_by,approvals)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict(kit_id) do update set id=excluded.id,revision=excluded.revision,binding=excluded.binding,
       author=excluded.author,created_ms=excluded.created_ms,data=excluded.data,rationale=excluded.rationale,
       automatic_by=excluded.automatic_by,approvals=excluded.approvals`,
      [
        kit,
        id,
        revision,
        smart ? edit.smartToken : fingerprint,
        actor,
        now,
        JSON.stringify(proposed),
        rationale,
        automaticBy,
        JSON.stringify(votes),
      ],
    );
    await log(sql, v.user, "keeper_plan_propose", kit, { proposal: id }, now);
    return planEvent(
      sql,
      kit,
      now,
      "等待认养人同意",
      scheduleText(proposed, unitFacts(r.kit_data, proposed).wet) +
        "原计划保持不变。",
    );
  }
  return applyPlan(
    sql,
    ctx,
    v,
    now,
    smart
      ? edit.start
        ? "应用智能饲养设置"
        : "保存智能饲养计划"
      : enable
        ? "启用自动执行"
        : edit.action === "reset"
          ? "恢复关爱建议"
          : "调整关爱计划",
    data,
    rationale,
    automaticBy,
    reviewers.length > 0,
  );
}

function agenda(
  r: Row,
  s: KeeperSchedule,
  archive: KeeperArchive | null,
  now: number,
  enabled: boolean,
  painted: Access["painted"],
) {
  const {
    species,
    age,
    turtle,
    fish,
    young,
    adult,
    wet,
    painted: eastern,
  } = unitFacts(r.kit_data, s);
  const basis = [
    species + " · " + age + " · 同单元共享一份计划",
    r.schedule
      ? r.rationale || "按确认的日程执行，时间可由照护者调整。"
      : turtle
        ? "水龟有白天活动、晒背的习性，初始日程分出白天照明和夜间休息时段。"
        : fish
          ? "鱼类按昼夜安排照明与休息，须依实际鱼种复核。"
          : "依据登记的物种和生长阶段拟定基础日程，执行前请核对实际环境。",
  ];
  const people = archive?.people ?? [];
  const ate = people.filter(
    (x) => x.meal === "观察到进食" && x.mealAt && x.mealAt >= now - DAY,
  );
  const refused = people.filter(
    (x) => x.meal === "观察到拒食" && x.mealAt && x.mealAt >= now - 2 * DAY,
  );
  let food = turtle
    ? young
      ? "幼龟每日核对食欲和摄食情况，按个体记录确认今天是否已喂。"
      : adult
        ? "成龟先核对上次进食日期及既定间隔，再决定今天是否喂食。"
        : "核对龟的实际成长阶段与既有喂养记录，再决定是否投喂。"
    : fish
      ? "核对鱼种、体型和上次投喂，观察摄食与残饵。"
      : "按物种核对食谱、年龄和上次进食记录。";
  if (ate.length) food += " 近一天有进食记录，逐只核对，避免重复投喂。";
  if (refused.length)
    food = "近两天有拒食记录，请先人工复核个体状态和环境，不自动加餐。";
  if (archive) {
    basis.push(
      "档案 " +
        archive.count +
        " 条 · 进食观察 " +
        people.reduce((n, x) => n + x.meals, 0) +
        " 次 · 称重 " +
        people.reduce((n, x) => n + x.masses, 0) +
        " 次",
    );
    if (
      archive.waterAt &&
      archive.waterC != null &&
      now - archive.waterAt <= 3600000
    )
      basis.push(
        "近一小时水温记录 " + archive.waterC.toFixed(1) + " °C，仅供观察。",
      );
  }
  const routine = s.smart
    ? (painted ?? paintedRoutine(r.kit_data, !!refused.length))
    : null;
  if (routine && s.smart) {
    const modes = s.smart.devices;
    if (modes?.light !== false) basis.push(routine.lightReason);
    if (modes?.bask !== false) basis.push(routine.baskReason);
    if (modes?.oxygen !== false) basis.push(routine.oxygenReason);
    if (s.smart.feed) basis.push(routine.feedReason);
  } else if (!eastern) {
    basis.push(food);
    if (wet)
      basis.push(
        "未接入溶氧监测，打氧泵到点只检查并按需开启，不在夜间自动停氧。",
      );
  }
  const tasks = slots(r.kit_data, s).map((t) => ({
    time: t.time,
    title: t.title,
    mode: enabled ? "设备自动" : "待启用",
    detail:
      t.outlet === 4
        ? t.on
          ? "只开启晒背灯，请实测晒台温度，核对防过热保护。"
          : "只关闭晒背灯，保留其他插孔的状态。"
        : t.outlet === 2
          ? "已开则不重复操作，夜间不自动停氧。"
          : t.on
            ? "仅控制照明插孔，请确认灯具适合本单元。"
            : "仅关闭照明，其他插孔保持原状。",
  }));
  const feeder = painted?.feeder;
  if (feeder?.automatic && !feeder.linked) {
    // Merely opening or saving a recommendation never replaces an independent
    // timer. List the times that can actually run, separately from the draft.
    for (const time of feeder.times)
      tasks.push({
        time,
        title: "喂食器 · " + feedingDays(feeder.weekdays),
        detail: "由独立喂食器定时投喂，错过不补喂。实际执行结果见投喂记录。",
        mode: "设备自动",
      });
  } else if (s.smart?.feed) {
    for (const time of [s.mealAt, ...s.smart.extraTimes])
      tasks.push({
        time,
        title: "喂食器 · " + feedingDays(s.smart.weekdays),
        detail: "自动投喂一份，错过不补喂。实际执行结果见投喂记录。",
        mode: !enabled
          ? "待启用"
          : !painted
            ? "按计划"
            : feeder?.active && !painted.hold
              ? "设备自动"
              : "未联动",
      });
  } else if (!eastern && !s.smart) {
    // Preserve the existing care diary for unrelated species.
    tasks.push(
      {
        time: s.mealAt,
        title: "喂养与进食观察",
        detail:
          food +
          " 此处仅安排观察，不触发投喂。定时喂食以喂食器的独立计划为准。",
        mode: "人工",
      },
      {
        time: "16:00",
        title: wet ? "水温与环境巡查" : "环境巡查",
        detail: wet
          ? "确认温度、过滤和供氧设备实际运行。加温器只看开关状态，不自动调温。"
          : "核对温湿度与活动状态，加温器不自动调温。",
        mode: "人工",
      },
    );
  }
  tasks.sort((a, b) => a.time.localeCompare(b.time));
  return { basis, tasks, species, age };
}

async function view(
  sql: SQL,
  kit: string,
  v: Viewer,
  now: number,
  edit?: KeeperPlanEdit,
): Promise<KeeperPlanView> {
  if (edit) await editPlan(sql, kit, v, now, edit);
  const ctx = await access(sql, kit, v, now);
  const {
    row: r,
    revision,
    enabled,
    online,
    canEdit,
    canEnable,
    schedule,
  } = ctx;
  const archive =
    v.pet && (v.admin || v.owner) ? await keeperArchive(sql, v.pet, now) : null;
  const history = await sql<{
    id: string;
    at: number;
    title: string;
    result: string;
    detail: string;
  }>(
    `select r.id,r.at_ms::float8 at,r.title,
      case when r.result='已发送' and q.expires_ms<=$2 then '待核实' else r.result end as result,
      case when r.result='已发送' and q.expires_ms<=$2 then '未收到有效回执，请核对现场。不会自动重发。' else r.detail end as detail
      from gh_keeper_runs r left join gh_unit_switch_requests q on q.id=r.request_id
      where r.kit_id=$1 order by r.at_ms desc,r.id desc limit 60`,
    [kit, now],
  );
  const suggestions = await sql<{ id: string; at: number; note: string }>(
    `select id,at_ms::float8 at,note from gh_keeper_suggestions where kit_id=$1 and resolved_ms is null
     and ($2::boolean or user_id=$3) order by at_ms desc limit 30`,
    [kit, canEdit, v.user],
  );
  const p = ctx.pending;
  const pending = p
    ? {
        ...storedSchedule.parse(p.data),
        id: String(p.id),
        at: Number(p.created_ms),
        approved: p.approvals.length,
        required: ctx.reviewers.length,
        canApprove: ctx.canReview && !p.approvals.includes(identity(v)),
        canWithdraw: withdrawable(v, p),
        automatic: !!p.automatic_by,
        reason:
          p.rationale ||
          (p.automatic_by
            ? "按当前日程开启设备自动执行。"
            : "照护者提交的关爱安排。"),
      }
    : null;
  return {
    plan: {
      kit,
      approvalToken: ctx.fingerprint,
      unit: v.admin ? r.name : v.name,
      revision,
      enabled,
      online,
      canEdit,
      canEnable: canEnable && (r.kit_data.unit.purpose !== "bench" || enabled),
      canSuggest: !canEdit,
      reason: cause(ctx),
      ready: ctx.ready,
      hasPump: unitFacts(r.kit_data, schedule).wet,
      observedAt: Number(r.observed_ms) || null,
      outlets: r.strip
        ? (await outletReadings(sql, r, online)).map((o) => ({
            ...o,
            label: o.outlet === 2 ? "打氧泵" : o.label,
          }))
        : [],
      requiresConsent: ctx.reviewers.length > 0,
      canReview: ctx.canReview,
      canAssess: ctx.canAssess,
      assessment: ctx.assessment,
      assessmentCurrent: ctx.assessmentCurrent,
      pending,
      painted: ctx.painted,
      ...schedule,
      ...agenda(r, schedule, archive, now, enabled, ctx.painted),
      history,
      suggestions,
    },
    archive,
  };
}

export async function adminPlan(op: string, c: Context) {
  if (op !== "keeperPlanRead" && op !== "keeperPlanEdit") return;
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const kit = c.params.id;
  const [pet] = await c.sql(
    `select p.id from gh_trial_pet_units u join gh_trial_pets p on p.id=u.pet_id
    where u.kit_id=$1 order by (p.kit_id is not null) desc,p.published desc,p.sort_order,p.id limit 1`,
    [kit],
  );
  return view(
    c.sql,
    kit,
    {
      admin: true,
      user: "admin",
      profile: null,
      owner: false,
      pet: pet?.id ?? null,
      name: "",
    },
    c.now,
    op === "keeperPlanEdit" ? keeperPlanEdit.parse(c.body) : undefined,
  );
}

export async function mobilePlan(
  sql: SQL,
  user: string,
  raw: unknown,
  now: number,
  post = false,
) {
  const { pet, kit, channel, ...change } = z
    .object({
      pet: petID,
      kit: z.string().optional(),
      channel: z.uuid().optional(),
    })
    .passthrough()
    .parse(raw);
  const a = await mobileAccess(sql, user, pet);
  if (
    !a ||
    (channel &&
      !(
        await sql(
          `select 1 from (${publishedUnitCamera}) l where l.kit_id=$2 and l.channel=$3`,
          [pet, a.kit, channel],
        )
      ).length)
  ) {
    if (post) deny(403, "FORBIDDEN");
    return { plan: null };
  }
  if (post && kit !== a.kit) deny(409, "CONFLICT");
  const { plan } = await view(
    sql,
    a.kit,
    a.viewer,
    now,
    post ? keeperPlanEdit.parse(change) : undefined,
  );
  return { plan };
}
