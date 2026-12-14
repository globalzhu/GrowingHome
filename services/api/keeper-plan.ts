import { z } from "zod";
import {
  keeperPlanEdit,
  keeperSchedule,
  type KeeperSchedule,
  type KeeperPlanEdit,
  type KeeperPlanView,
} from "../../packages/contracts/keeper-plan";
import { DAY, deny, log, uuid, type Context } from "./base";
import type { Row, SQL } from "./db";
import { keeperArchive, type KeeperArchive } from "./keeper-archive";
import {
  context,
  planEvent,
  slots,
  standard,
  unitFacts,
  validateTiming,
} from "./keeper-routine";
import { installed } from "./unit-power";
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
  const canEdit = viewer.admin || canEnable || (viewer.owner && !ctx.enabled);
  const checked = Boolean(r.strip && (await installed(sql, r, true)));
  const online = Boolean(
    checked &&
    Number(r.observed_ms) > now - 15000 &&
    r.states?.length === 3 &&
    r.states.every((x: unknown) => typeof x === "boolean"),
  );
  return { ...ctx, canEnable, canEdit, online, checked };
}

async function editPlan(
  sql: SQL,
  kit: string,
  viewer: Viewer,
  now: number,
  edit: KeeperPlanEdit,
) {
  const {
    row: r,
    revision,
    fingerprint,
    canEdit,
    canEnable,
    online,
    enabled,
  } = await access(sql, kit, viewer, now);
  if (edit.revision !== revision) deny(409, "CONFLICT");
  if (edit.action === "suggest") {
    if (canEdit || !viewer.pet) deny(403, "FORBIDDEN");
    const [n] = await sql(
      "select count(*)::int n from gh_keeper_suggestions where user_id=$1 and at_ms>$2",
      [viewer.user, now - 3600000],
    );
    if (n.n >= 8) deny(429, "SLOW_DOWN");
    await sql(
      "insert into gh_keeper_suggestions(id,kit_id,pet_id,user_id,at_ms,note) values($1,$2,$3,$4,$5,$6)",
      [uuid(), kit, viewer.pet, viewer.user, now, edit.note],
    );
    return;
  }
  if (!canEdit) deny(403, "FORBIDDEN");
  if (edit.action === "resolve") {
    const rows = await sql(
      "update gh_keeper_suggestions set resolved_ms=$3 where id=$1 and kit_id=$2 and resolved_ms is null returning id",
      [edit.id, kit, now],
    );
    if (!rows.length) deny(409, "CONFLICT");
    return;
  }
  const start = edit.action === "enable";
  if (start || edit.action === "pause") {
    if (!canEnable) deny(403, "FORBIDDEN");
    if (start && (enabled || edit.approvalToken !== fingerprint))
      deny(409, "CONFLICT");
    if (start && (!online || r.kit_data.unit.purpose === "bench"))
      deny(409, "POWER_STALE");
  }
  let data: KeeperSchedule | null = r.schedule ?? null;
  if (edit.action === "save") {
    const { action, revision, ...fields } = edit;
    data = validateTiming(keeperSchedule.parse(fields));
  }
  if (edit.action === "reset") data = null;
  const updated = await sql(
    `insert into gh_keeper_plans(kit_id,revision,data,enabled_by,enabled_at,binding,updated_ms)
     values($1,1,$2,$3,$4,$5,$6) on conflict(kit_id) do update set revision=gh_keeper_plans.revision+1,
     data=excluded.data,enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at,binding=excluded.binding,
     updated_ms=excluded.updated_ms where gh_keeper_plans.revision=$7 returning revision`,
    [
      kit,
      data ? JSON.stringify(data) : null,
      start ? (viewer.admin ? "admin" : viewer.profile) : null,
      start ? now : null,
      start ? fingerprint : null,
      now,
      revision,
    ],
  );
  if (!updated.length) deny(409, "CONFLICT");
  const revised = data ?? standard(r.kit_data);
  const title = {
    enable: "启用自动执行",
    pause: "暂停自动执行",
    reset: "恢复小比兜推荐",
    save: "调整饲养计划",
  }[edit.action];
  const detail = start
    ? "从下一个计划时间开始执行。"
    : edit.action === "pause"
      ? "保持各路当前状态。"
      : "照明 " +
        revised.lightOn +
        "–" +
        revised.lightOff +
        "，喂养观察 " +
        revised.mealAt +
        "。自动执行已暂停。";
  await planEvent(sql, kit, now, title, detail);
  await log(
    sql,
    viewer.admin ? "admin" : viewer.user,
    "keeper_plan_" + edit.action,
    kit,
    { revision: revision + 1 },
    now,
  );
}

function agenda(
  r: Row,
  s: KeeperSchedule,
  archive: KeeperArchive | null,
  now: number,
  enabled: boolean,
) {
  const { species, age, turtle, fish, young, adult, wet } = unitFacts(
    r.kit_data,
  );
  const basis = [
    species + " · " + age + " · 同单元共享一份计划",
    r.schedule
      ? "采用已保存的人工修正"
      : "按登记物种和生长阶段生成，执行前请核对实际灯具及环境。",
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
  const tasks = slots(r.kit_data, s).map((t) => ({
    time: t.time,
    title: t.title,
    mode: enabled ? "设备自动" : "待启用",
    detail:
      t.outlet === 2
        ? "已开则不重复操作，夜间不自动停氧。"
        : t.on
          ? "仅控制照明插孔，请确认灯具适合本单元。"
          : "仅关闭照明，其他插孔保持原状。",
  }));
  tasks.push(
    {
      time: s.mealAt,
      title: "喂养与进食观察",
      detail: food + " 未接入投喂器，需人工完成。",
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
  const reason = enabled
    ? online
      ? "已启用，按北京时间执行，人工操作优先。"
      : "采集暂时中断，可暂停，过期任务不补发。"
    : !r.strip
      ? "未绑定插排，可先安排人工照护。"
      : !canEnable
        ? "只有获设备授权的成员或管理员能启用自动执行。"
        : r.kit_data.unit.purpose === "bench"
          ? "测试环境不能启用。"
          : !ctx.checked
            ? "请管理员核对单元及插排、三路设备的安装和在库状态。"
            : !online
              ? "等待三路开关的最新读数。"
              : "请确认排插对应设备。启用后从下一项开始执行。";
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
      reason,
      ...schedule,
      ...agenda(r, schedule, archive, now, enabled),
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
  const { pet, kit, ...change } = z
    .object({ pet: petID, kit: z.string().optional() })
    .passthrough()
    .parse(raw);
  const a = await mobileAccess(sql, user, pet);
  if (!a) {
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
