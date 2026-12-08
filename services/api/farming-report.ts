import { DAY, deny, one, type Context } from "./base";
import type { Row, SQL } from "./db";
import { deviceSample, residentOrigin } from "./farming-samples";

export const farmStages = ["hatchling", "juvenile", "subadult", "adult"];
export async function farmRule(
  sql: SQL,
  mode: string,
  species: string,
  now: number,
) {
  const [row] = await sql(
    "select * from farm_rules where mode=$1 and species=$2 and recorded_ms<=$3 order by version desc limit 1",
    [mode, species, now],
  );
  return (
    row ?? {
      version: 0,
      stages: farmStages,
      sale_stages: ["adult"],
      standard_version: 1,
    }
  );
}
function latest(e: Row, standard: number) {
  return (
    e.kind === "grade" &&
    e.classification === "fact" &&
    !e.superseded_by &&
    e.standard_version === standard
  );
}
function overview(list: Row[], standard: number) {
  const dispositions: Record<string, number> = {
    growing: 0,
    premium_hold: 0,
    breeding: 0,
    for_sale: 0,
    sold: 0,
    lost: 0,
  };
  let graded = 0,
    premium = 0,
    early_sold = 0;
  const stages = farmStages.map((stage) => ({
    stage,
    count: 0,
    graded: 0,
    premium: 0,
    ungraded: 0,
    sold: 0,
    lost: 0,
    breeding: 0,
    early_sold: 0,
  }));
  for (const a of list) {
    const state = a.state === "active" ? a.disposition : a.state;
    dispositions[state]++;
    const early = state === "sold" && a.stage !== "adult";
    if (early) early_sold++;
    const grades = a.events.filter((e: Row) => latest(e, standard));
    if (grades.length) graded++;
    if (grades[0]?.grade === "premium") premium++;
    for (const row of stages) {
      if (
        row.stage !== "hatchling" &&
        row.stage !== a.stage &&
        !a.events.some((e: Row) => e.stage === row.stage)
      )
        continue;
      row.count++;
      const grade = grades.find((e: Row) => e.stage === row.stage);
      if (grade) row.graded++;
      else row.ungraded++;
      if (grade?.grade === "premium") row.premium++;
      if (a.stage === row.stage) {
        if (state === "sold") row.sold++;
        if (state === "lost") row.lost++;
        if (state === "breeding") row.breeding++;
        if (early) row.early_sold++;
      }
    }
  }
  return {
    count: list.length,
    graded,
    premium,
    ungraded: list.length - graded,
    premium_yield_count: premium,
    standard_version: standard,
    early_sold,
    dispositions,
    stages,
  };
}
const categories = [
  "stock",
  "feed",
  "utilities",
  "labor",
  "medical",
  "depreciation",
  "loss",
  "operations",
];
const batchFields = "id,mode,name,species,started_ms::float8";
// Replay only knowledge recorded at the requested time. An appended
// correction does not rewrite yesterday's report or a prior grade standard.
async function animals(
  sql: SQL,
  batches: string[],
  business: boolean,
  now: number,
): Promise<Row[]> {
  if (!batches.length) return [];
  const list = await sql(
    `select a.id,a.batch_id,a.tag,a.pet,a.started_ms::float8,
   case when $2 then a.source end source from farm_animals a
   where a.batch_id=any($1::text[]) and a.recorded_ms<=$3 and ($2 or a.state='active') order by a.started_ms,a.tag,a.id`,
    [batches, business, now],
  );
  const events = await sql(
    `select e.id,e.animal_id,e.kind,e.source,e.note,e.actor,e.at_ms::float8,e.recorded_ms::float8,e.weight_g,e.carapace_mm,e.scale_mm,e.grade,
   e.habitat_id,e.device_id,e.gateway_id,e.readings,e.observed_ms::float8,e.stage,e.classification,e.evidence_ref,e.model_version,
   e.standard_version,e.corrects,n.id superseded_by,case when $2 then e.disposition end disposition,e.sequence_no
   from farm_events e left join farm_events n on n.corrects=e.id and n.recorded_ms<=$3
   where e.animal_id=any($1::text[]) and ($2 or e.kind not in ('sale','loss','disposition')) and e.recorded_ms<=$3
   order by e.at_ms desc,e.recorded_ms desc,e.sequence_no desc`,
    [list.map((a) => a.id), business, now],
  );
  const history = new Map<string, Row[]>();
  for (const { animal_id, ...event } of events) {
    if (!history.has(animal_id)) history.set(animal_id, []);
    history.get(animal_id)!.push(event);
  }
  return list.map((a) => {
    const events = history.get(a.id) ?? [];
    const stage =
      events.find((e) => e.kind === "stage" || e.kind === "adult")?.stage ??
      "hatchling";
    const adult = events.find(
      (e) => (e.kind === "adult" || e.kind === "stage") && e.stage === "adult",
    );
    const grade = events.find(
      (e) =>
        e.kind === "grade" &&
        e.stage === stage &&
        e.classification === "fact" &&
        !e.superseded_by,
    );
    const exit = events.find((e) => e.kind === "sale" || e.kind === "loss");
    const choice = events
      .filter((e) => e.disposition)
      .sort(
        (x, y) =>
          y.recorded_ms - x.recorded_ms ||
          Number(y.sequence_no) - Number(x.sequence_no),
      )[0];
    return {
      ...a,
      stage,
      adult_ms: adult?.at_ms ?? null,
      grade: grade?.grade ?? null,
      graded_ms: grade?.at_ms ?? null,
      grade_event_id: grade?.id ?? null,
      disposition: business ? (choice?.disposition ?? "growing") : null,
      state: exit ? (exit.kind === "sale" ? "sold" : "lost") : "active",
      ended_ms: exit?.at_ms ?? null,
      departed_ms: exit?.recorded_ms ?? null,
      events,
    };
  });
}

export async function farmingDesk(c: Context) {
  const {
    sql,
    now,
    query: { mode },
  } = c;
  if (mode !== "simulation" && mode !== "real") deny(422, "FARM_MODE");
  const business = ["admin", "finance"].includes(c.staff!.actor);
  const batches = await sql(
    `select ${batchFields},case when $2 then source end as source,
    exists(select 1 from farm_broods b where b.batch_id=farm_batches.id) as brood
    from farm_batches where mode=$1 order by started_ms desc,name,id`,
    [mode, business],
  );
  const list = await animals(
    sql,
    batches.map((b) => b.id),
    business,
    now,
  );
  const rules = await sql(
    `select distinct on(species) species,sale_stages,stages,standard_version,version,
    case when $2 then source end source from farm_rules where mode=$1 and recorded_ms<=$3 order by species,version desc`,
    [mode, c.staff!.actor !== "keeper", now],
  );
  for (const b of batches)
    b.overview = business
      ? overview(
          list.filter((a) => a.batch_id === b.id),
          rules.find((r) => r.species === b.species)?.standard_version ?? 1,
        )
      : null;
  const pets =
    (mode === "simulation") === c.env.local
      ? await sql(
          `select p.id,p.name,p.habitat,p.species,
    coalesce((select json_agg(json_build_object('id',d.id,'type',d.type,'last_seen_ms',case when $1='real' then raw.at_ms else d.last_seen_ms end,
      'trusted_field',raw.at_ms is not null,'gateway_id',d.gateway_id,'readings',case when $1='real' then raw.readings else d.readings end) order by d.id)
      from devices d join gateways g on g.id=d.gateway_id and g.habitat_id=d.habitat_id
      left join lateral (select r.at_ms,r.readings from care_telemetry_raw r join farm_verified_residents f on f.pet=r.pet
       where $1='real' and r.pet=p.id and r.device=d.id and r.gateway=g.id and r.trusted_field and r.origin='telemetry'
       and r.at_ms between f.verified_ms and $2 and r.recorded_ms<=$2 and f.habitat_id=p.habitat order by r.at_ms desc limit 1) raw on true
      where d.habitat_id=p.habitat),'[]') devices from pets p
    where p.health<>'departed' and ${residentOrigin} and (not exists(select 1 from farm_animals a where a.pet=p.id)
      or exists(select 1 from farm_animals a join farm_batches b on b.id=a.batch_id
        where a.pet=p.id and a.state='active' and b.mode=$1))
    order by p.id`,
          [mode, now],
        )
      : [];
  for (const pet of pets)
    pet.devices = pet.devices.map((d: Row) => deviceSample(c, pet, d));
  return { mode, as_of_ms: now, batches, animals: list, pets, rules };
}

type Amounts = Map<string, number>;
type Account = {
  animal: Row;
  actual: Amounts;
  budget: Amounts;
  minutes: number | null;
  revenue: number;
};
function sum(values: number[]) {
  const total = values.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(total)) deny(409, "FARM_TOTAL_LIMIT");
  return total;
}
function present(
  rows: Account[],
  bucket: "actual" | "budget",
  category: string,
) {
  const values = rows.flatMap((r) =>
    r[bucket].has(category) ? [r[bucket].get(category)!] : [],
  );
  return values.length ? sum(values) : null;
}
function complete(rows: Account[]) {
  return rows.every((r) => categories.every((k) => r.actual.has(k)));
}
function knownCost(rows: Account[]) {
  return sum(rows.flatMap((r) => [...r.actual.values()]));
}
// Realization uses sold and lost inventory only. A mortality retires its
// accrued costs once. Only separately documented disposal expenses add cost.
function summarize(
  rows: Account[],
  now: number,
  started: number,
  standard: number,
) {
  const growing = rows.filter((r) => r.animal.state === "active");
  const closed = rows.filter((r) => r.animal.state !== "active");
  const sold = closed.filter((r) => r.animal.state === "sold").length;
  const survived = sold + growing.length;
  const missing = categories.filter(
    (k) => !rows.length || rows.some((r) => !r.actual.has(k)),
  );
  const actual = knownCost(rows);
  const budget = rows.flatMap((r) => [...r.budget.values()]);
  const revenue = sum(rows.map((r) => r.revenue));
  const minutes = rows.flatMap((r) => (r.minutes === null ? [] : [r.minutes]));
  const last = rows.reduce(
    (end, r) => Math.max(end, r.animal.ended_ms ?? now),
    started,
  );
  return {
    ...overview(
      rows.map((r) => r.animal),
      standard,
    ),
    survived,
    sold,
    lost: closed.length - sold,
    active: growing.length,
    cycle_days: Math.ceil((last - started) / DAY),
    actual_minor: actual,
    budget_minor: budget.length ? sum(budget) : null,
    labor_minutes: minutes.length ? sum(minutes) : null,
    revenue_minor: revenue,
    unsettled_minor: complete(growing) ? knownCost(growing) : null,
    realized_profit_minor:
      sold && complete(closed) ? revenue - knownCost(closed) : null,
    unit_cost_minor:
      !missing.length && survived ? Math.ceil(actual / survived) : null,
    break_even_minor:
      !missing.length && growing.length
        ? Math.ceil(Math.max(0, actual - revenue) / growing.length)
        : null,
    missing,
    categories: categories.map((category) => ({
      category,
      actual_minor: present(rows, "actual", category),
      budget_minor: present(rows, "budget", category),
    })),
  };
}

export async function farmingReport(c: Context) {
  const {
    sql,
    params: { id },
  } = c;
  const at = c.query.as_of_ms;
  const now = at === undefined ? c.now : Number(at);
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > c.now ||
    (at !== undefined && !/^\d+$/.test(at))
  )
    deny(422, "FARM_AS_OF");
  const batch = await one(
    sql,
    `select ${batchFields},source from farm_batches where id=$1 and recorded_ms<=$2`,
    [id, now],
  );
  const rule = await farmRule(sql, batch.mode, batch.species, now);
  const standard = Number(c.query.standard_version ?? rule.standard_version);
  if (
    !Number.isInteger(standard) ||
    standard < 1 ||
    standard > 2147483647 ||
    (standard !== 1 &&
      standard !== rule.standard_version &&
      !(
        await sql(
          "select 1 from farm_rules where mode=$1 and species=$2 and recorded_ms<=$3 and standard_version=$4",
          [batch.mode, batch.species, now, standard],
        )
      ).length)
  )
    deny(422, "FARM_STANDARD_VERSION");
  const list = await animals(sql, [id], true, now);
  const sales = await sql(
    `select s.animal_id,s.amount_minor,s.buyer,e.at_ms::float8,e.source
    from farm_sales s join farm_events e on e.id=s.event_id join farm_animals a on a.id=s.animal_id
    where a.batch_id=$1 and e.recorded_ms<=$2`,
    [id, now],
  );
  const saleByID = new Map(sales.map(({ animal_id, ...s }) => [animal_id, s]));
  const accounts = new Map<string, Account>(
    list.map((a) => [
      a.id,
      {
        animal: a,
        actual: new Map(),
        budget: new Map(),
        minutes: null,
        revenue: saleByID.get(a.id)?.amount_minor ?? 0,
      },
    ]),
  );
  const costs = await sql(
    `select id,category,basis,source,amount_minor,minutes,at_ms::float8,rule,recorded_ms::float8
    from farm_costs where batch_id=$1 and recorded_ms<=$2 order by at_ms desc,recorded_ms desc,id`,
    [id, now],
  );
  const allocations = await sql(
    `select cost_id,animal_id,amount_minor,minutes from farm_allocations
    where batch_id=$1 and cost_id in(select id from farm_costs where batch_id=$1 and recorded_ms<=$2) order by cost_id,animal_id`,
    [id, now],
  );
  const costByID = new Map(costs.map((cost) => [cost.id, cost]));
  for (const cost of costs) cost.allocations = [];
  for (const { cost_id, ...part } of allocations) {
    const cost = costByID.get(cost_id)!;
    cost.allocations.push(part);
    const account = accounts.get(part.animal_id)!;
    const totals = cost.basis === "actual" ? account.actual : account.budget;
    totals.set(
      cost.category,
      sum([totals.get(cost.category) ?? 0, part.amount_minor]),
    );
    if (cost.basis === "actual" && part.minutes !== null)
      account.minutes = sum([account.minutes ?? 0, part.minutes]);
  }
  return {
    batch,
    as_of_ms: now,
    currency: "CNY",
    costs,
    summary: summarize([...accounts.values()], now, batch.started_ms, standard),
    animals: list.map((a) => ({
      ...a,
      sale: saleByID.get(a.id) ?? null,
      summary: summarize([accounts.get(a.id)!], now, a.started_ms, standard),
    })),
  };
}
