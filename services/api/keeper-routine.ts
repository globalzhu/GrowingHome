import { DAY, day, deny, sha, uuid } from "./base";
import type { SQL, Row } from "./db";
import type { KeeperSchedule } from "../../packages/contracts/keeper-plan";
import { activeProfiles } from "./trial-people";
import { syncSmartFeeder } from "./unit-feeder";

// The existing keeper diary and care days use Beijing time. No local host TZ.
const zone = 8 * 3600000;
export const minutes = (value: string) =>
  Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
export function anyAutomatic(s: KeeperSchedule) {
  const modes = s.smart?.devices;
  return !modes || modes.light || modes.oxygen || modes.bask || !!s.smart?.feed;
}
export function validateTiming(s: KeeperSchedule) {
  const duration = minutes(s.lightOff) - minutes(s.lightOn);
  const smart = s.smart;
  const light = smart?.devices?.light !== false;
  const bask = smart?.devices?.bask !== false;
  if (light && (duration < (smart ? 600 : 480) || duration > 720))
    deny(422, "INPUT");
  if (
    smart &&
    ((bask &&
      light &&
      (smart.baskOn < s.lightOn || smart.baskOff > s.lightOff)) ||
      (bask && minutes(smart.baskOff) - minutes(smart.baskOn) < 60) ||
      (smart.feed &&
        [s.mealAt, ...smart.extraTimes].some(
          (t, i, times) =>
            (bask && (t < smart.baskOn || t >= smart.baskOff)) ||
            (light && (t < s.lightOn || t >= s.lightOff)) ||
            (i > 0 && minutes(t) - minutes(times[i - 1]) < 60),
        )) ||
      new Set(smart.weekdays).size !== smart.weekdays.length)
  )
    deny(422, "INPUT");
  return s;
}
export function unitFacts(data: Row, schedule?: KeeperSchedule) {
  const unit = data.unit,
    species = String(unit.species ?? "未登记"),
    age = String(unit.age ?? "未登记");
  const dry = data.profile === "dry" || unit.habitat === "dry";
  const painted =
    !dry &&
    data.profile !== "fish" &&
    /^(?:东部锦龟|东锦龟?|eastern painted turtle|chrysemys picta picta)$/i.test(
      species.trim(),
    );
  // Recognizing the short name 东锦 must not change a legacy default
  // schedule's fingerprint or give an existing grant a new pump task.
  const turtle =
    (!!schedule?.smart && painted) ||
    (!dry &&
      /龟|turtle|chrysemys/i.test(species) &&
      !/陆龟|箱龟/.test(species));
  const fish = !dry && (data.profile === "fish" || /鱼|fish/i.test(species));
  const young = /幼|苗|稚|juvenile|hatchling/i.test(age);
  const adult =
    !young && !/亚成|subadult/i.test(age) && /成年|成体|成龟|adult/i.test(age);
  const wet =
    !dry &&
    (turtle || fish || ["water", "fish", "aquatic"].includes(data.profile));
  return { species, age, turtle, fish, young, adult, wet, painted };
}
export function standard(data: Row): KeeperSchedule {
  const { turtle, fish, young } = unitFacts(data);
  return {
    lightOn: "08:00",
    lightOff: turtle ? "20:00" : fish ? "17:00" : "18:00",
    oxygenAt: "06:00",
    mealAt: young ? "10:00" : "11:00",
    note: "",
  };
}
export function slots(data: Row, s: KeeperSchedule) {
  const modes = s.smart?.devices;
  return [
    ...(unitFacts(data, s).wet && modes?.oxygen !== false
      ? [
          {
            slot: "oxygen",
            time: s.oxygenAt,
            title: "检查并开启打氧泵",
            outlet: 2,
            on: true,
          },
        ]
      : []),
    ...(modes?.light === false
      ? []
      : [
          {
            slot: "day",
            time: s.lightOn,
            title: "打开照明",
            outlet: 3,
            on: true,
          },
        ]),
    ...(s.smart && modes?.bask !== false && unitFacts(data).painted
      ? [
          {
            slot: "bask",
            time: s.smart.baskOn,
            title: "开启晒背灯",
            outlet: 4,
            on: true,
          },
          {
            slot: "rest",
            time: s.smart.baskOff,
            title: "关闭晒背灯",
            outlet: 4,
            on: false,
          },
        ]
      : []),
    ...(modes?.light === false
      ? []
      : [
          {
            slot: "night",
            time: s.lightOff,
            title: "关闭照明",
            outlet: 3,
            on: false,
          },
        ]),
  ];
}

// The consent set covers the whole unit. A designated adopter represents that
// pet. Without one, its current private adopters must agree. Never use a power
// grant (or a staff account) as a substitute for an adoption.
export function binding(r: Row, schedule: KeeperSchedule) {
  return sha(
    JSON.stringify([
      r.id,
      r.kit_rev,
      r.occupants,
      r.adopter,
      r.strip,
      r.device,
      r.assets,
      schedule.lightOn,
      schedule.lightOff,
      schedule.mealAt,
      schedule.note,
      schedule.oxygenAt,
      r.reviewers,
      r.hardware,
      // Preserve the exact legacy grant. Only explicit smart plans bind S4.
      ...(schedule.smart
        ? [
            schedule.smart.baskOn,
            schedule.smart.baskOff,
            schedule.smart.weekdays,
            schedule.smart.extraTimes,
            schedule.smart.feed,
            ...(schedule.smart.devices?.bask === false
              ? []
              : [r.basking_asset, r.bask_hardware]),
            ...(schedule.smart.devices
              ? [
                  schedule.smart.devices.light,
                  schedule.smart.devices.bask,
                  schedule.smart.devices.oxygen,
                ]
              : []),
          ]
        : []),
    ]),
  );
}

export async function context(sql: SQL, kit: string) {
  const [r] = await sql(
    `select k.id,k.revision kit_rev,k.data kit_data,
    p.kit_id,p.strip,p.device,p.assets,p.adopter,p.states,p.observed_ms,
    p.basking_asset,p.basking_kit_part,k.data#>>'{unit,name}' name,
    (select jsonb_build_array(e.id,e.plan_id,e.data,
        (select max(hx.revision) from equipment_history hx where hx.plan_id=e.plan_id and hx.asset_ids ? e.id))
      from equipment_assets e where e.id=p.basking_asset) bask_hardware,
    (select jsonb_build_array(f.asset,f.device) from gh_unit_feeder f where f.kit_id=k.id) feeder_identity,
    a.id operator,h.revision,h.data schedule,h.enabled_by,h.enabled_at,h.binding,h.rationale,h.consent_binding,
    (select coalesce(jsonb_agg(distinct coalesce(t.adopter,pr.public_id,'unavailable:'||x.user_id)
         order by coalesce(t.adopter,pr.public_id,'unavailable:'||x.user_id)) filter(where t.adopter is not null or x.user_id is not null),'[]'::jsonb)
     from gh_trial_pet_units l join gh_trial_pets t on t.id=l.pet_id
     left join gh_trial_adoptions x on t.adopter is null and x.pet_id=t.id
     left join gh_trial_profiles pr on pr.user_id=x.user_id where l.kit_id=k.id) reviewers,
    (select jsonb_agg(jsonb_build_array(e.id,e.data->'state',e.data->'location',
        e.data#>'{inventory,condition}',e.data#>'{inventory,in_stock}',
        (select max(hx.revision) from equipment_history hx where hx.plan_id=e.plan_id
           and hx.asset_ids ? e.id and hx.kind in ('maintain','install','disable','retire','return','calibrate')))
      order by e.id) from equipment_assets e where e.id=p.strip or p.assets ? e.id) hardware,
    (select jsonb_agg(jsonb_build_array(t.id,t.adopter,t.published,t.content->'members') order by t.id)
       from gh_trial_pet_units l join gh_trial_pets t on t.id=l.pet_id where l.kit_id=k.id) occupants
    from gh_unit_kits k left join gh_unit_power p on p.kit_id=k.id
    left join (${activeProfiles}) a on a.id=p.adopter
    left join gh_keeper_plans h on h.kit_id=k.id where k.id=$1`,
    [kit],
  );
  if (!r) deny(404, "UNIT");
  const schedule: KeeperSchedule = r.schedule
    ? { oxygenAt: "06:00", ...r.schedule }
    : standard(r.kit_data);
  const scope = sha(JSON.stringify([kit, r.occupants, r.kit_data.unit]));
  const fingerprint = binding(r, schedule);
  const enabled = Boolean(
    r.enabled_by &&
    r.binding === fingerprint &&
    anyAutomatic(schedule) &&
    (!schedule.smart ||
      ((schedule.smart.devices?.bask === false || r.basking_asset) &&
        unitFacts(r.kit_data).painted)) &&
    r.kit_data.phase !== "paused" &&
    (r.enabled_by === "admin" || r.enabled_by === r.operator),
  );
  return {
    row: r,
    revision: Number(r.revision ?? 0),
    scope,
    schedule,
    fingerprint,
    enabled,
  };
}
export async function memory(
  sql: SQL,
  kit: string,
  id: string,
  at: number,
  kind: "execution" | "plan",
  action: string,
  result: string,
) {
  await sql(
    `insert into gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
   select pet_id,kit_id,$3,'小比兜',$2,$4,$5::jsonb from gh_trial_pet_units where kit_id=$1
   on conflict do nothing`,
    [kit, id, kind, at, JSON.stringify({ action, result })],
  );
}

export async function planEvent(
  sql: SQL,
  kit: string,
  now: number,
  title: string,
  detail: string,
) {
  const id = uuid();
  await sql(
    "insert into gh_keeper_runs(id,kit_id,at_ms,title,result,detail) values($1,$2,$3,$4,'计划变更',$5)",
    [id, kit, now, title, detail],
  );
  await memory(sql, kit, id, now, "plan", title, detail);
}

export async function suspend(sql: SQL, kit: string, now: number) {
  const changed = await sql(
    `update gh_keeper_plans set enabled_by=null,enabled_at=null,binding=null,
    revision=revision+1,updated_ms=$2 where kit_id=$1 and enabled_by is not null returning kit_id`,
    [kit, now],
  );
  if (changed.length) {
    await syncSmartFeeder(sql, kit, now, 0, null);
    await planEvent(
      sql,
      kit,
      now,
      "已暂停自动执行",
      "单元、成员或设备授权发生变化，请重新核对计划。",
    );
  }
}

// Receipts belong to an existing command. Never infer successful execution from
// a later coincidental state, and never send the same slot again on lost ACK.
export async function settleRuns(sql: SQL, kit: string, now: number) {
  const rows = await sql(
    `select r.id,r.title,q.status,q.expires_ms from gh_keeper_runs r
    join gh_unit_switch_requests q on q.id=r.request_id and q.kit_id=r.kit_id
    where r.kit_id=$1 and r.result in ('已发送','待核实') and (q.status<>'sent' or q.expires_ms<=$2)
    and (r.result='已发送' or q.status in ('confirmed','blocked','cancelled'))`,
    [kit, now],
  );
  for (const r of rows) {
    const [result, detail] =
      r.status === "confirmed"
        ? ["已确认", "插排已回读目标状态。"]
        : ["blocked", "cancelled"].includes(r.status)
          ? ["未执行", "保护条件不满足或指令已取消。"]
          : ["待核实", "未收到有效回执，请核对现场。不会自动重发。"];
    await sql("update gh_keeper_runs set result=$2,detail=$3 where id=$1", [
      r.id,
      result,
      detail,
    ]);
    await sql(
      `update gh_keeper_memory set detail=jsonb_set(detail,'{result}',to_jsonb($3::text))
       where kit_id=$1 and slot=$2 and kind='execution' and source='小比兜'`,
      [kit, r.id, result],
    );
  }
}

// Executed inside the same serialized transaction as a verified edge poll.
// Missed events are logged, never replayed in a burst after a long outage.
export async function runDue(
  sql: SQL,
  kit: string,
  now: number,
  states: boolean[],
  manual: boolean,
  verified: () => Promise<boolean>,
) {
  const [plan] = await sql(
    "select 1 from gh_keeper_plans where kit_id=$1 and enabled_by is not null",
    [kit],
  );
  if (!plan) return null;
  const { row: r, schedule, enabled } = await context(sql, kit);
  if (!enabled || r.kit_data.unit.purpose === "bench" || !(await verified())) {
    await suspend(sql, kit, now);
    return null;
  }
  const today = day(now + zone);
  const midnight = Date.parse(today + "T00:00:00+08:00");
  const done = await sql(
    "select day::text as d,slot from gh_keeper_runs where kit_id=$1 and day>=$2::date",
    [kit, day(now + zone - DAY)],
  );
  const seen = new Set(done.map((x) => x.d + "/" + x.slot));
  for (const base of [midnight - DAY, midnight]) {
    if (base + DAY <= Number(r.enabled_at)) continue;
    const date = day(base + zone);
    for (const task of slots(r.kit_data, schedule)) {
      const due = base + minutes(task.time) * 60000;
      if (
        due <= Number(r.enabled_at) ||
        due > now ||
        seen.has(date + "/" + task.slot)
      )
        continue;
      const id = uuid();
      let result = "已发送",
        detail = "等待插排回读。",
        request: string | null = null;
      if (now - due >= 5 * 60000) {
        result = "已错过";
        detail = "计划窗口内未能下发，不补执行。";
      } else if (task.outlet === 4 && states.length < 4) {
        // edgePoll strips S4 on a failed installation check. Wait for a
        // verified reading within this slot; never infer that a lamp is off.
        continue;
      } else if (
        (
          await sql(
            `select 1 from gh_unit_switch_requests where kit_id=$1 and
        outlet=$3 and actor<>'keeper' and created_ms>=$2::bigint-900000 limit 1`,
            [kit, now, task.outlet],
          )
        ).length
      ) {
        result = "已跳过";
        detail = "保留最近 15 分钟内的人工操作。";
      } else if (
        manual ||
        (
          await sql(
            "select 1 from gh_unit_switch_requests where kit_id=$1 and status in ('sent','queued') and expires_ms>$2 limit 1",
            [kit, now],
          )
        ).length
      ) {
        // Wait for the next fresh poll rather than consuming a simultaneous slot.
        return null;
      } else if (states[task.outlet - 1] === task.on) {
        result = "已符合";
        detail = "插排已处于目标状态，未发送指令。";
      } else {
        request = uuid();
        await sql(
          `insert into gh_unit_switch_requests(id,kit_id,actor,outlet,desired,created_ms,expires_ms,status)
          values($1,$2,'keeper',$3,$4,$5,$6,'sent')`,
          [request, kit, task.outlet, task.on, now, now + 12000],
        );
      }
      await sql(
        `insert into gh_keeper_runs(id,kit_id,day,slot,at_ms,title,result,detail,request_id)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, kit, date, task.slot, now, task.title, result, detail, request],
      );
      await memory(sql, kit, id, now, "execution", task.title, result);
      if (request)
        return {
          id: request,
          outlet: task.outlet,
          on: task.on,
          expires: now + 12000,
        };
    }
  }
  return null;
}
