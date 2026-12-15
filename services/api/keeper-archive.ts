import { z } from "zod";
import { DAY, deny } from "./base";
import { publishedUnitCamera } from "./unit-live";
import type { SQL } from "./db";

import type { KeeperPlanView } from "../../packages/contracts/keeper-plan";
export type KeeperArchive = NonNullable<KeeperPlanView["archive"]>;
export type KeeperPerson = KeeperArchive["people"][number];

type Evidence = {
  id: string;
  at: number;
  kind: string;
  topic: string;
  detail: Record<string, string | number>;
  n: number;
  first: boolean;
  eaten: number;
  refused: number;
};

const classification = `case when kind<>'individual' then kind
         when jsonb_typeof(detail->'grams')='number' then 'mass'
         when jsonb_typeof(detail->'cm')='number' then 'length'
         when detail->>'meal' in ('观察到进食','观察到拒食','未看清是否进食') then 'meal'
         when jsonb_typeof(detail->'trait')='string' then 'trait' end`;
const personal = ["mass", "length", "meal", "trait"];
const water =
  "coalesce(detail->'water_temperature_c',detail->'water_temp_1',detail->'water_temp_2')";

// Rank across all matching observations before reducing the model input.
// Select endpoints per measurement and subject, never a global recent-N cut.
async function endpoints(
  sql: SQL,
  pet: string,
  start: number,
  end: number,
  topics: string[],
  members: string[],
  question = "",
) {
  const kinds = [
    ...new Set(topics.map((t) => (personal.includes(t) ? "individual" : t))),
  ];
  const telemetryKeys = /水温/.test(question)
    ? ["water_temperature_c", "water_temp_1", "water_temp_2"]
    : /湿度/.test(question)
      ? ["air_humidity", "humidity_percent"]
      : /气温/.test(question)
        ? ["air_temp"]
        : /水质|tds/i.test(question)
          ? ["tds"]
          : [];
  const meal =
    /拒食/.test(question) && !/进食|吃|总共/.test(question)
      ? "观察到拒食"
      : null;
  return sql<Evidence>(
    `with classified as (
      select memory_id,observed_ms,kind,detail,detail->>'member' subject,
       coalesce((detail->>'originalId')::bigint,memory_id) seq,
       ${classification} topic
      from gh_keeper_current where pet_id=$1 and kind=any($7::text[]) and observed_ms between $2 and $3
      and (kind<>'individual' or cardinality($4::text[])=0 or detail->>'member'=any($4::text[]))
      and (kind<>'telemetry' or cardinality($6::text[])=0 or detail ?| $6::text[])
      and ($8::text is null or not (detail ? 'meal') or detail->>'meal'=$8)
    ), ranked as (
      select *, row_number() over w pos, count(*) over w n,
       count(*) filter (where detail->>'meal'='观察到进食') over w eaten,
       count(*) filter (where detail->>'meal'='观察到拒食') over w refused
      from classified where topic=any($5::text[])
      window w as (partition by subject,topic order by observed_ms,seq
        rows between unbounded preceding and unbounded following)
    )
    select memory_id::text id,observed_ms::float8 at,kind,topic,detail-'originalId' detail,
      n::int,eaten::int,refused::int,(pos=1) as first
    from ranked where pos=1 or pos=n
    order by observed_ms desc,seq desc`,
    [pet, start, end, members, topics, telemetryKeys, kinds, meal],
  );
}

// Callers authorize the current viewer and project only shareable fields for self-adoptions.
// Unit age is the registered description, never calculated from the first sighting.
export async function keeperArchive(
  sql: SQL,
  pet: string,
  now: number,
): Promise<KeeperArchive> {
  const [profile] = await sql<{
    name: string;
    species: string;
    age: string | null;
    members: string[];
    videos: number;
  }>(
    `select p.content->>'name' name,p.species,coalesce(p.content->'members','[]'::jsonb) members,
       nullif(trim(k.data#>>'{unit,age}'),'') age,
       (select count(*)::int from gh_trial_videos v where v.pet_id=p.id and v.published
        and v.details->>'format' is distinct from 'album' and v.clip<>'')+
       case when p.published and p.content->>'format'='video' and p.content->>'clip'<>'' then 1 else 0 end videos
     from gh_trial_pets p left join gh_trial_pet_units u on u.pet_id=p.id
     left join gh_unit_kits k on k.id=u.kit_id where p.id=$1`,
    [pet],
  );
  if (!profile) deny(404, "NOT_FOUND");
  const [stats] = await sql<
    Pick<
      KeeperArchive,
      | "count"
      | "since"
      | "telemetry"
      | "reels"
      | "reviews"
      | "plans"
      | "executions"
    >
  >(
    `select count(*)::int count,min(observed_ms)::float8 since,
       count(*) filter(where kind='telemetry')::int telemetry,
       count(*) filter(where kind='reel')::int reels,
       count(*) filter(where kind='review')::int reviews,
       count(*) filter(where kind='plan')::int plans,
       count(*) filter(where kind='execution')::int executions
    from gh_keeper_memory where pet_id=$1 and observed_ms<=$2`,
    [pet, now],
  );
  const [reading] = await sql(
    `select ${water} as c,observed_ms::float8 at from gh_keeper_memory
     where pet_id=$1 and kind='telemetry' and observed_ms<=$2 and jsonb_typeof(${water})='number'
     order by observed_ms desc,memory_id desc limit 1`,
    [pet, now],
  );
  const { members, ...identity } = profile;
  const samples = await endpoints(sql, pet, 0, now, personal, members);
  const people = (members.length ? members : [null]).map((member) => {
    const records = samples.filter((r) => (r.detail.member ?? null) === member);
    const latest = (key: string) => records.find((r) => r.topic === key);
    const first = (key: string) =>
      records.find((r) => r.topic === key && r.first);
    const mass = latest("mass"),
      length = latest("length"),
      trait = latest("trait"),
      meal = latest("meal");
    return {
      name: member ?? profile.name,
      member,
      grams: mass ? Number(mass.detail.grams) : null,
      massAt: mass?.at ?? null,
      firstGrams: mass ? Number(first("mass")!.detail.grams) : null,
      masses: mass?.n ?? 0,
      cm: length ? Number(length.detail.cm) : null,
      lengthAt: length?.at ?? null,
      firstCm: length ? Number(first("length")!.detail.cm) : null,
      lengths: length?.n ?? 0,
      trait: trait ? String(trait.detail.trait) : null,
      traitAt: trait?.at ?? null,
      meal: meal ? String(meal.detail.meal) : null,
      mealAt: meal?.at ?? null,
      meals: meal?.n ?? 0,
      eaten: meal?.eaten ?? 0,
      refused: meal?.refused ?? 0,
    };
  });
  return {
    ...identity,
    people,
    ...stats,
    waterC: reading?.c ?? null,
    waterAt: reading?.at ?? null,
  };
}

const topics: Record<string, RegExp> = {
  mass: /称重|体重|重量|多重|多少克|胖|瘦|长了多少|成长|生长/,
  length: /体长|身长|背甲|甲长|多长|厘米|长了多少|成长|生长/,
  meal: /进食|吃|拒食|喂食|投喂|喂养|食欲/,
  trait: /特征|特性|体色|花纹|外观|颜色|长相|长什么样|辨认|斑纹/,
  telemetry: /水温|气温|温度|读数|湿度|环境|水质|传感器|探头|tds/i,
  review: /复核|评估|巡查|健康|饲养员/,
  reel: /录像|视频|影像|回放|片段/,
  assessment: /心情|情绪|状态|生病|健康|观察结果/,
  plan: /计划|修正|调整|修订|安排/,
  execution: /执行|回执|操作|投喂|喂食|晒背|开灯|关灯/,
};

// Registered names may overlap ("豆", "豆沙"). Match the longest at each position.
export function namedMembers(question: string, members: string[]) {
  const names = [...members]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const found = new Set<string>();
  for (let i = 0; i < question.length;) {
    const name = names.find((n) => question.startsWith(n, i));
    if (name) found.add(name);
    i += name?.length ?? 1;
  }
  return members.filter((n) => found.has(n));
}

const offset = 8 * 3600000;
function period(question: string, now: number) {
  const today = Math.floor((now + offset) / DAY) * DAY - offset;
  const current = new Date(today + offset);
  const date = question.match(
    /(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})[日号]?/,
  );
  if (date) {
    const year = Number(date[1] ?? current.getUTCFullYear());
    const start = Date.UTC(year, Number(date[2]) - 1, Number(date[3])) - offset;
    const valid =
      new Date(start + offset).getUTCMonth() === Number(date[2]) - 1 &&
      Number(date[3]) > 0;
    return [start, valid ? Math.min(now, start + DAY - 1) : start - 1];
  }
  const month = question.match(/(?:(\d{4})年)?(\d{1,2})月/);
  if (month || /上个月|本月|这个月/.test(question)) {
    const y = Number(month?.[1] ?? current.getUTCFullYear());
    const m = month
      ? Number(month[2]) - 1
      : current.getUTCMonth() - Number(question.includes("上个月"));
    if (month && (m < 0 || m > 11)) return [now, now - 1];
    return [
      Date.UTC(y, m) - offset,
      Math.min(now, Date.UTC(y, m + 1) - offset - 1),
    ];
  }
  const year = question.match(/(\d{4})年/);
  if (year || /去年|今年/.test(question)) {
    const y = year
      ? Number(year[1])
      : current.getUTCFullYear() - Number(question.includes("去年"));
    return [
      Date.UTC(y, 0) - offset,
      Math.min(now, Date.UTC(y + 1, 0) - offset - 1),
    ];
  }
  const back = /前天/.test(question)
    ? 2
    : /昨天|昨日/.test(question)
      ? 1
      : /今天|今日/.test(question)
        ? 0
        : null;
  if (back !== null)
    return [today - back * DAY, Math.min(now, today + (1 - back) * DAY - 1)];
  const days = question.match(/(?:近|过去)\s*(\d{1,3})\s*天/);
  if (days || /(?:近|过去)(?:一|1)?周/.test(question))
    return [today - (Number(days?.[1] ?? 7) - 1) * DAY, now];
  return [0, now];
}

export async function keeperEvidence(
  sql: SQL,
  pet: string,
  now: number,
  question: string,
  members: string[],
) {
  const archive = await keeperArchive(sql, pet, now);
  const [start, end] = period(question, now);
  const requested = Object.keys(topics).filter((k) => topics[k].test(question));
  const evidence = await endpoints(
    sql,
    pet,
    start,
    end,
    requested.length ? requested : Object.keys(topics),
    members,
    question,
  );
  const people = archive.people.filter(
    (p) => !members.length || (p.member && members.includes(p.member)),
  );
  return {
    evidence,
    requested,
    start,
    end,
    archive: { ...archive, people },
    now,
  };
}

const when = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "short",
});
const labels: Record<string, string> = {
  mass: "实测体重",
  length: "实测体长",
  trait: "外观特征",
  meal: "进食观察",
  telemetry: "同缸传感器读数",
  review: "饲养员复核意见",
  reel: "同缸影像",
  assessment: "状态与心情（AI 观察）",
  plan: "关爱计划",
  execution: "单元执行回执",
};
const fields: Record<string, string> = {
  water_temperature_c: "水温",
  water_temp_1: "一号探头水温",
  water_temp_2: "二号探头水温",
  air_temp: "气温",
  temperature_c: "温度",
  bask_temp: "晒台温度",
  air_humidity: "空气湿度",
  humidity_percent: "湿度",
  tds: "TDS",
  uv_index: "紫外线指数",
};
function describe(row: Pick<Evidence, "detail" | "topic">) {
  const d = row.detail;
  switch (row.topic) {
    case "mass":
      return d.grams + " 克";
    case "length":
      return d.cm + " 厘米";
    case "trait":
      return "「" + d.trait + "」";
    case "meal":
      return d.meal;
    case "reel":
      return (
        "归档片段" +
        (typeof d.seconds === "number"
          ? " " + Number(d.seconds.toFixed(2)) + " 秒"
          : "") +
        "，片段信息不能证明个体行为"
      );
    case "assessment":
      return [d.health, d.mood, d.confidence].filter(Boolean).join(" · ");
    case "review":
      return [d.feeding, d.health, d.basking].filter(Boolean).join("、");
    case "plan":
    case "execution":
      return [d.action, d.result].filter(Boolean).join("，");
    default:
      return Object.entries(fields)
        .filter(([key]) => typeof d[key] === "number")
        .map(
          ([key, label]) =>
            label +
            " " +
            d[key] +
            (key.includes("temp") ? "℃" : key.includes("humidity") ? "%" : ""),
        )
        .join("，");
  }
}

type Search = Awaited<ReturnType<typeof keeperEvidence>> & { question: string };
export function keeperSummary({
  archive,
  evidence,
  requested,
  question,
  start,
}: Search) {
  const early = /最初|最早|第一|首次|刚来|初次|起初/.test(question);
  const growth = /增加|减少|变化|成长|增长|长了|生长|胖|瘦|对比|比较|趋势/.test(
    question,
  );
  const lines: string[] = [];
  if (/物种|品种|年龄|多大|几岁|档案|成员|几只|介绍/.test(question)) {
    lines.push(
      archive.name +
        "登记的物种是" +
        archive.species +
        "，" +
        (archive.age ? "单元登记年龄为" + archive.age : "未登记年龄") +
        "。",
    );
    if (archive.people[0]?.member)
      lines.push(
        "成员有" + archive.people.map((p) => p.name).join("、") + "。",
      );
    if (!requested.length) return lines.join("").slice(0, 580);
  }
  const wanted = requested.length
    ? requested
    : [early ? evidence.at(-1)?.topic : evidence[0]?.topic].filter(Boolean);
  for (const topic of wanted) {
    if (!topic) continue;
    const individual = personal.includes(topic);
    const targets = individual ? archive.people : [null];
    if (topic === "reel" && !start)
      lines.push(
        "已发布短视频 " +
          archive.videos +
          " 条，历史同缸影像 " +
          archive.reels +
          " 条。",
      );
    for (const person of targets) {
      const group = evidence.filter(
        (e) =>
          e.topic === topic &&
          (!person || (e.detail.member ?? null) === person.member),
      );
      const head = group.at(-1),
        tail = group[0];
      const label = (person ? person.name + "的" : "") + labels[topic];
      if (!head || !tail) {
        lines.push((start ? "所问时段内" : "档案中") + "暂无" + label + "。");
        continue;
      }
      const item = early ? head : tail;
      const first = when.format(head.at) + " " + describe(head);
      if (growth && head !== tail && (topic === "mass" || topic === "length")) {
        const key = topic === "mass" ? "grams" : "cm";
        const diff = Number(
          (Number(tail.detail[key]) - Number(head.detail[key])).toFixed(6),
        );
        lines.push(
          label +
            "共 " +
            item.n +
            " 次，首次 " +
            first +
            "，最近 " +
            when.format(tail.at) +
            " " +
            describe(tail) +
            "，" +
            (diff === 0
              ? "首末相同"
              : (diff > 0 ? "增加 " : "减少 ") +
                Math.abs(diff) +
                (topic === "mass" ? " 克" : " 厘米")) +
            "。",
        );
      } else {
        lines.push(
          label +
            "（北京时间 " +
            when.format(item.at) +
            "）" +
            describe(item) +
            "。",
        );
        if (
          topic === "meal" &&
          !early &&
          /拒食/.test(question) &&
          !/进食|吃|总共/.test(question)
        )
          lines.push("共有 " + item.n + " 次拒食观察。");
        else if (topic === "meal" && !early)
          lines.push(
            "共记录 " +
              item.n +
              " 次，观察到进食 " +
              item.eaten +
              " 次、拒食 " +
              item.refused +
              " 次、未看清 " +
              (item.n - item.eaten - item.refused) +
              " 次。",
          );
        else if (growth && head !== tail)
          lines.push("首次记录为 " + first + "。");
        else if (growth && individual) lines.push("仅一条记录，无法判断变化。");
        else if (/多少次|几次|几条|多少条/.test(question))
          lines.push("共 " + item.n + " 条。");
      }
      if (lines.join("").length > 470)
        return lines.join("").slice(0, 550) + "…";
    }
  }
  return lines.join("").slice(0, 590) || "还没有可核实的相关照护记录。";
}

// The caller checks staff/owner/adoption access in the same transaction.
// Enforce the sharing whitelist and current reel publication *before* paging.
// Never serialize a raw record, source identifier or arbitrary note to adopters.
export async function growthTrack(
  sql: SQL,
  pet: string,
  before: string | undefined,
  member: string | undefined,
  shared: boolean,
  measurements = false,
) {
  const cursor =
    before === undefined
      ? ["9223372036854775807", "9223372036854775807"]
      : z
          .string()
          .regex(/^\d{1,16}-[1-9]\d{0,17}$/)
          .parse(before)
          .split("-");
  if (member !== undefined) {
    const name = z.string().min(1).max(30).parse(member);
    if (
      !(
        await sql(
          "select 1 from gh_trial_pets where id=$1 and (content->'members') ? $2",
          [pet, name],
        )
      ).length
    )
      deny(422, "MEMBER_REQUIRED");
  }
  const rows = await sql<Pick<Evidence, "id" | "at" | "detail" | "topic">>(
    `with candidates as (
      select m.*,${classification} topic from gh_keeper_current m
      where pet_id=$1 and (observed_ms,memory_id)<($2::bigint,$3::bigint)
      and ($4::text is null or kind<>'individual' or detail->>'member'=$4)
      and (not $7::boolean or kind='individual')
    )
    select memory_id::text id, observed_ms::float8 at,topic,detail from candidates m
    where (kind='individual' and (topic in ('mass','length') or
      (not $7 and (topic='meal' or (not $5 and topic='trait')))))
      or (kind='telemetry' and exists(select 1 from jsonb_each(detail) f
        where f.key=any($6::text[]) and jsonb_typeof(f.value)='number'))
      or (not $5 and kind in ('review','execution','plan','assessment'))
      or (kind='reel' and exists(
        select 1 from gh_keeper_reels r join (${publishedUnitCamera}) l
          on l.kit_id=r.kit_id and l.asset_id=r.asset
        where r.visible and $1=any(r.pets) and r.kit_id=m.kit_id and r.asset=m.source
          and r.day=m.slot and r.at_ms=m.observed_ms))
    order by observed_ms desc,memory_id desc limit 41`,
    [pet, ...cursor, member ?? null, shared, Object.keys(fields), measurements],
  );
  const entries = rows.slice(0, 40).map((row) => ({
    id: row.id,
    kind: row.topic,
    at: row.at,
    member:
      personal.includes(row.topic) && typeof row.detail.member === "string"
        ? row.detail.member
        : null,
    title: labels[row.topic],
    detail: String(describe(row)),
    grams: row.topic === "mass" ? Number(row.detail.grams) : null,
    cm: row.topic === "length" ? Number(row.detail.cm) : null,
  }));
  return {
    entries,
    next: rows.length > 40 ? rows[39].at + "-" + rows[39].id : null,
  };
}
