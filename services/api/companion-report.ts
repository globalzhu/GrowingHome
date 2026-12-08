import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, day, one } from "./base";
import type { Row } from "./db";
import { publicReceiptMedia } from "./product";

// Count a meal once, regardless of the number of witnesses. A receipt is
// evidence only when its exact media and the single serving share a source.
// The legacy fallback room poster is never evidence of that serving.
const mealFields = `s.id slot,s.due_ms::float8,j.state,j.served_ms::float8,
  (j.state='served' and j.served_ms<=$2 and l.job is not null) executed,
  e.source execution_source,r.id receipt,r.kind media_kind,r.media,p.source media_source,
  p.media_ref,p.recorded_ms::float8 media_ms,ob.outcome`;
const mealSources = `left join lateral (
    select x.* from jobs x where x.slot=s.id and x.pet=s.pet
    order by (x.state='served' and x.served_ms is not null) desc,x.served_ms,x.id limit 1
  ) j on true
  left join ledger l on l.job=j.id and l.kind='served' and l.units=1 and l.ts<=$2
  left join meal_execution_provenance e on e.job=j.id and e.recorded_ms between j.served_ms and $2
  left join receipts r on r.job=j.id
  left join receipt_provenance p on p.receipt=r.id and p.job=j.id and p.recorded_ms between j.served_ms and $2
    and (p.source='simulator' or exists(select 1 from field_media_evidence fm where fm.receipt=r.id
       and fm.command_id=e.execution_ref and fm.started_ms<=j.served_ms and fm.ended_ms>j.served_ms
       and p.media_ref='field-'||fm.output_sha256||'.mp4'))
    and ${publicReceiptMedia}
  left join meal_observations ob on ob.job=j.id and ob.observed_ms between j.served_ms and $2 and btrim(ob.evidence)<>''`;
function provenance(row: Row, local: boolean) {
  const source = row.executed ? row.execution_source : null;
  const simulated = source === "simulator";
  const verified = !local && source === "field";
  const file = row.media_ref;
  const linked =
    (verified || simulated) &&
    source === row.media_source &&
    typeof file === "string" &&
    !file.startsWith("poster-") &&
    !file.includes("..") &&
    ((row.media_kind === "video" &&
      file === row.media?.landscape &&
      /^[a-zA-Z0-9_-]+\.mp4$/.test(file)) ||
      (row.media_kind === "snapshot" &&
        file === row.media?.image &&
        /^[a-zA-Z0-9_-]+\.(png|jpe?g)$/.test(file)));
  return { simulated, verified, linked };
}

function windowUTC(c: Context) {
  const today = Date.parse(day(c.now) + "T00:00:00Z");
  return {
    today,
    start: today - 6 * DAY,
    span: {
      from_day: day(today - 6 * DAY),
      to_day: day(c.now),
      as_of_ms: c.now,
      simulation: c.env.local,
    },
  };
}

// Extract only from the already-authorized projection. Each sentence carries
// the exact rows behind it, never free text, a staff note or a media URL.
function summarize(items: Row[]) {
  const lines: Row[] = [];
  function line(topic: string, facts: Row[], text: string, text_en: string) {
    lines.push({
      topic,
      text,
      text_en,
      sources: facts.map(({ kind, source_id, day }) => ({
        kind,
        source_id,
        day,
      })),
    });
  }
  const witnesses = items.filter((f) => f.kind === "witness");
  if (witnesses.length) {
    const parts: string[] = [],
      english: string[] = [];
    for (const [outcome, zh, en] of [
      [
        "group_observed",
        "次观察到鱼群取食，无法确认单条鱼",
        "with group feeding observed, individual intake unknown",
      ],
      ["observed", "次已有进食观察记录", "with eating observed"],
      [
        "executed",
        "次已有执行记录，尚未确认进食",
        "with execution recorded but eating unconfirmed",
      ],
      ["joined", "次正在等待执行结果", "awaiting a result"],
      ["unknown", "次结果无法确认", "with an unknown outcome"],
    ]) {
      const n = witnesses.filter((f) => f.outcome === outcome).length;
      if (n) {
        parts.push(n + " " + zh);
        english.push(n + " " + en);
      }
    }
    const n = witnesses.length;
    line(
      "witness",
      witnesses,
      `你加入了 ${n} 次用餐观察。${parts.join("，")}。`,
      `You joined ${n} meal observation${n === 1 ? "" : "s"}. ${english.join(", ")}.`,
    );
  }
  const receipts = items.filter((f) => f.kind === "receipt");
  if (receipts.length) {
    const linked = receipts.filter(
      (f) => f.media_kind === "video" || f.media_kind === "snapshot",
    ).length;
    const groups = receipts.filter(
      (f) => f.media_kind === "group_observation",
    ).length;
    const absent = receipts.length - linked - groups;
    const zh = [],
      en = [];
    if (groups) {
      zh.push(`${groups} 份仅记录鱼群取食，不能证明单条鱼进食`);
      en.push(`${groups} group records do not establish individual intake`);
    }
    if (linked) {
      zh.push(`${linked} 份回执能关联到当餐影像`);
      en.push(
        `${linked} care record${linked === 1 ? " links" : "s link"} to mealtime media`,
      );
    }
    if (absent) {
      zh.push(`${absent} 份回执缺少可核对的影像`);
      en.push(
        `${absent} care record${absent === 1 ? " has" : "s have"} no traceable media`,
      );
    }
    line("receipt", receipts, zh.join("，") + "。", en.join(". ") + ".");
  }
  const milestones = items.filter((f) =>
    ["weigh_in", "new_home", "arrival", "first_climb"].includes(f.kind),
  );
  if (milestones.length) {
    const n = milestones.length;
    const weight = milestones.find(
      (f) => f.kind === "weigh_in" && f.grams != null,
    );
    line(
      "milestone",
      milestones,
      `有 ${n} 条成长记录。` +
        (weight
          ? `最近一次称重是 ${weight.day}，记录为 ${weight.grams} 克。`
          : ""),
      `There ${n === 1 ? "is 1 growth record" : "are " + n + " growth records"}.` +
        (weight
          ? ` The latest weigh-in was ${weight.grams} g on ${weight.day}.`
          : ""),
    );
  }
  const diaries = items.filter((f) => f.kind === "diary");
  if (diaries.length) {
    const n = diaries.length,
      photos = diaries.filter((f) => f.photo_ids.length > 0).length;
    line(
      "diary",
      diaries,
      `本周有 ${n} 篇公开日记，` +
        (photos ? `其中 ${photos} 篇附有照片。` : "暂时没有可查看的照片。"),
      `${n} public diary ${n === 1 ? "entry" : "entries"} this week. ` +
        (photos ? `${photos} with photos.` : "No photos are available."),
    );
  }
  const cards = items.filter((f) => f.kind === "anniversary");
  if (cards.length)
    line(
      "anniversary",
      cards,
      `本周有 ${cards.length} 张属于你的纪念卡。`,
      `You have ${cards.length} anniversary card${cards.length === 1 ? "" : "s"} this week.`,
    );
  return lines;
}

async function week(c: Context) {
  const {
    sql,
    now,
    params: { id },
    env,
  } = c;
  const who = c.user!.id;
  const { start, span } = windowUTC(c);
  const pet = await one(sql, "select name from pets where id=$1", [id]);
  const items: Row[] = [];
  function add(
    kind: string,
    source_id: string,
    at_ms: number,
    extra: Row = {},
  ) {
    const item: Row = {
      kind,
      source_id,
      at_ms,
      day: day(at_ms),
      photo_ids: [],
      grams: null,
      anniversary_kind: null,
      years: null,
      outcome: null,
      media_kind: null,
      provenance: env.local ? "simulation" : "unknown",
      ...extra,
    };
    item.simulation = item.provenance === "simulation";
    items.push(item);
  }

  // The public diary and each member's own anniversary cards remain available
  // after a departure. No chart text, certificate or staff notes are copied.
  const diaries = await sql(
    `select d.day,d.published_ms::float8,d.generated_by,
    coalesce((select json_agg(p.id order by p.camera) from diary_photos p
      where p.pet=d.pet and p.day=d.day and btrim(p.image)<>''),'[]') photos
    from diaries d where d.pet=$1 and d.day between $2 and $3 and d.published_ms between $4 and $5`,
    [id, span.from_day, span.to_day, start, now],
  );
  for (const d of diaries)
    add("diary", d.day, d.published_ms, {
      day: d.day,
      photo_ids: d.photos,
      provenance:
        env.local || d.generated_by === "simulation" ? "simulation" : "unknown",
    });
  const cards = await sql(
    `select c.id,c.day,c.kind,c.years,c.created_ms::float8
    from anniversary_cards c join users u on u.id=c.user_id
    where c.pet=$1 and c.user_id=$2 and not u.guest and u.deletion_ms is null
      and c.day between $3 and $4 and c.created_ms between $5 and $6`,
    [id, who, span.from_day, span.to_day, start, now],
  );
  for (const card of cards)
    add("anniversary", card.id, card.created_ms, {
      day: card.day,
      anniversary_kind: card.kind,
      years: card.years,
    });
  const milestones = await sql(
    `select id,kind,at_ms::float8,grams from member_resident_milestones
    where pet=$1 and at_ms between $2 and $3 and recorded_ms<=$3`,
    [id, start, now],
  );
  for (const m of milestones) add(m.kind, m.id, m.at_ms, { grams: m.grams });

  const meals = await sql(
    `select ${mealFields},w.joined_ms::float8
    from meal_witnesses w join slots s on s.id=w.slot ${mealSources}
    where s.pet=$1 and w.user_id=$3 and s.kind='meal' and w.joined_ms<=least($2,j.served_ms)
      and (w.joined_ms>=$4 or j.served_ms between $4 and $2 or p.recorded_ms between $4 and $2)`,
    [id, now, who, start],
  );
  const watches = await sql(
    `select w.plan,w.simulation,w.joined_ms,w.due_ms,r.observed_ms from aquatic_watches w
   left join aquatic_meal_reviews r on r.plan=w.plan and r.pet=w.pet and r.due_ms=w.due_ms and r.reviewed_ms<=$2
   where w.pet=$1 and w.user_id=$3 and w.joined_ms<=$2 and w.joined_ms<w.due_ms
   and (w.joined_ms>=$4 or r.observed_ms>=$4)`,
    [id, now, who, start],
  );
  for (const w of watches) {
    const provenance = env.local || w.simulation ? "simulation" : "unknown";
    const outcome =
      w.observed_ms != null
        ? "group_observed"
        : Number(w.due_ms) > now
          ? "joined"
          : "unknown";
    if (Number(w.joined_ms) >= start)
      add("witness", w.plan, Number(w.joined_ms), { outcome, provenance });
    if (w.observed_ms != null && Number(w.observed_ms) >= start)
      add("receipt", w.plan, Number(w.observed_ms), {
        outcome,
        provenance,
        media_kind: "group_observation",
      });
  }
  const missing = new Set<string>();
  for (const m of meals) {
    const executed = m.executed && m.joined_ms <= m.served_ms;
    const { simulated, verified, linked } = provenance(m, env.local);
    const outcome = executed
      ? (m.outcome ?? "executed")
      : m.due_ms <= now || m.state === "refunded"
        ? "unknown"
        : "joined";
    const source =
      env.local || simulated ? "simulation" : verified ? "verified" : "unknown";
    if (m.joined_ms >= start)
      add("witness", m.slot, m.joined_ms, { outcome, provenance: source });
    if (!executed) continue;
    if (!m.receipt) {
      missing.add("receipt");
      continue;
    }
    const at = m.media_ms ?? m.served_ms;
    if (at < start) continue;
    if (!linked) missing.add("receipt_media");
    add("receipt", m.receipt, at, {
      outcome,
      media_kind: linked ? m.media_kind : "missing",
      provenance: linked
        ? source
        : env.local || simulated
          ? "simulation"
          : "unknown",
    });
  }
  for (const kind of ["diary", "anniversary", "witness", "receipt"])
    if (!items.some((x) => x.kind === kind)) missing.add(kind);
  if (!milestones.length) missing.add("milestone");
  if (!diaries.length || diaries.some((d) => !d.photos.length))
    missing.add("diary_photo");
  items.sort(
    (a, b) =>
      b.at_ms - a.at_ms ||
      a.kind.localeCompare(b.kind) ||
      a.source_id.localeCompare(b.source_id),
  );
  return {
    ...span,
    pet: id,
    name: pet.name,
    items,
    summary: summarize(items),
    missing: [...missing],
  };
}

async function metrics(c: Context) {
  const { sql, now } = c;
  const { today, start, span } = windowUTC(c);
  // One first follow per member/resident. The entire next seven UTC days
  // must have elapsed. A qualified return is a server-confirmed watch visit
  // during the original follow period, never a signup-day impression.
  const since = today - 14 * DAY,
    until = today - 7 * DAY;
  const cohort = await one(
    sql,
    `with first_follow as (
    select distinct on (p.user_id,p.pet) p.user_id,p.pet,p.started,p.ended_ms,
      p.started-(p.started%86400000) as day_start
    from adoption_periods p join users u on u.id=p.user_id
    where not u.guest and u.deletion_ms is null and p.started<$2
    order by p.user_id,p.pet,p.started,p.certificate
  ) select count(*)::int followed,count(*) filter(where exists(
      select 1 from bond_events v where v.user_id=f.user_id and v.pet=f.pet and v.kind='visit'
        and v.ts>=f.day_start+86400000 and v.ts<f.day_start+691200000
        and (f.ended_ms is null or v.ts<f.ended_ms)
    ))::int returned from first_follow f where started>=$1`,
    [since, until],
  );
  // A delayed or corrected execution may predate a purported witness.
  // Keep such a row out of both the cohort and the per-meal denominator.
  const witnessesFrom = `from meal_witnesses w join slots s on s.id=w.slot
    where s.kind='meal' and s.due_ms between $1 and $2 and w.joined_ms<=s.due_ms
      and not exists(select 1 from jobs x where x.slot=s.id and x.pet=s.pet
        and x.state='served' and x.served_ms<w.joined_ms)`;
  const rows = await sql(
    `with groups_by_meal as (
    select w.slot,count(*)::int members ${witnessesFrom} group by w.slot
  ) select ${mealFields},g.members from groups_by_meal g join slots s on s.id=g.slot ${mealSources}`,
    [start, now],
  );
  const { witnesses } = await one(
    sql,
    `select count(distinct w.user_id)::int witnesses ${witnessesFrom}`,
    [start, now],
  );
  const executed = rows.filter((r) => r.executed);
  const sources = executed.map((r) => ({
    ...provenance(r, c.env.local),
    receipt: r.receipt,
  }));
  const field = sources.filter((r) => r.verified),
    simulated = sources.filter((r) => r.simulated);
  const unknown_executions = sources.length - field.length - simulated.length;
  const missing_receipts = sources.filter((r) => !r.linked).length;
  const missing = [];
  if (!cohort.followed) missing.push("follow_cohort");
  if (!rows.length) missing.push("witnessed_meals");
  if (!field.length) missing.push("field_executions");
  if (unknown_executions) missing.push("execution_source");
  if (missing_receipts) missing.push("receipt_media");
  return {
    ...span,
    cohort_from_day: day(since),
    cohort_to_day: day(until - DAY),
    ...cohort,
    witnesses,
    witnessed_meals: rows.length,
    shared_meals: rows.filter((r) => r.members >= 2).length,
    executed_meals: executed.length,
    simulated_executions: simulated.length,
    simulated_receipts: simulated.filter((r) => r.linked).length,
    unknown_executions,
    unknown_receipts: sources.filter((r) => r.receipt && !r.linked).length,
    real_executions: field.length || null,
    verified_real_receipts: field.length
      ? field.filter((r) => r.linked).length
      : null,
    missing_receipts,
    missing,
  };
}
export async function companionReport(op: Op, c: Context) {
  if (op === "companionWeek") return week(c);
  if (op === "companionMetrics") return metrics(c);
}
