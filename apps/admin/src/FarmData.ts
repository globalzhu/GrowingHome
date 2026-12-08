import type { Desk } from "./SupportCommon";
export type FarmProps = Desk & {
  selectedId?: string;
  go: (tab: string, id?: string) => void;
};
export const modes = { simulation: "模拟数据", real: "真实经营" };
export type Mode = keyof typeof modes;
export const grades = { premium: "精品", standard: "普通" };
export const stages = {
  hatchling: "幼苗",
  juvenile: "幼体",
  subadult: "亚成体",
  adult: "成年",
};
export type Stage = keyof typeof stages;
export const directions = {
  growing: "继续养",
  premium_hold: "保留精品",
  breeding: "留种",
  for_sale: "待售",
};
export type Direction = keyof typeof directions;
export type FarmRule = {
  species: string;
  version: number;
  standard_version: number;
  stages: Stage[];
  sale_stages: Stage[];
  source: string | null;
};
export type Overview = {
  standard_version: number;
  early_sold: number;
  premium_yield_count: number;
  count: number;
  graded: number;
  premium: number;
  ungraded: number;
  dispositions: Record<Direction | "sold" | "lost", number>;
  stages: {
    stage: Stage;
    sold: number;
    early_sold: number;
    lost: number;
    breeding: number;
    count: number;
    graded: number;
    premium: number;
    ungraded: number;
  }[];
};
export const states = { active: "在养", sold: "已售", lost: "死亡" };
export const actions = {
  batch: "新建批次",
  animal: "登记个体",
  cost: "记录成本",
  observation: "记录观察",
  growth: "记录成长",
  adult: "确认成年",
  grade: "阶段评级",
  stage: "更新阶段",
  disposition: "调整去向",
  sale: "登记成交",
  loss: "登记死亡",
};
export const expenses = {
  stock: "苗种",
  feed: "饲料",
  utilities: "水电",
  labor: "人工",
  medical: "医疗",
  depreciation: "设备折旧",
  loss: "损耗处置",
  operations: "其他运营",
};
export type Action = keyof typeof actions;
export type Category = keyof typeof expenses;
export type Batch = {
  id: string;
  name: string;
  mode: Mode;
  overview?: Overview | null;
  brood?: boolean;
  species: string;
  started_ms: number;
  source: string | null;
};
export type Event = {
  id: string;
  kind: Exclude<Action, "batch" | "animal" | "cost">;
  at_ms: number;
  recorded_ms: number;
  source: string;
  note: string;
  actor: string;
  stage: Stage;
  classification: "fact" | "ai";
  model_version: string | null;
  standard_version: number;
  evidence_ref: string | null;
  disposition: Direction | null;
  corrects: string | null;
  superseded_by: string | null;
  weight_g: number | null;
  carapace_mm: number | null;
  scale_mm: number | null;
  grade: keyof typeof grades | null;
  habitat_id: string | null;
  gateway_id: string | null;
  device_id: string | null;
  observed_ms: number | null;
  readings: Record<string, string | boolean | number> | null;
};
export type Animal = {
  id: string;
  batch_id: string;
  tag: string;
  pet: string | null;
  source: string | null;
  started_ms: number;
  state: keyof typeof states;
  adult_ms: number | null;
  stage: Stage;
  disposition: Direction | null;
  grade_event_id: string | null;
  grade: keyof typeof grades | null;
  graded_ms: number | null;
  ended_ms: number | null;
  departed_ms: number | null;
  events: Event[];
};
export type Snapshot = {
  as_of_ms: number;
  mode: Mode;
  batches: Batch[];
  rules: FarmRule[];
  animals: Animal[];
  pets: {
    id: string;
    name: string;
    habitat: string;
    species: string;
    devices: {
      id: string;
      type: string;
      last_seen_ms: number | null;
      observation_token: string | null;
    }[];
  }[];
};
type Totals = Overview & {
  survived: number;
  sold: number;
  lost: number;
  active: number;
  cycle_days: number;
  actual_minor: number;
  budget_minor: number | null;
  labor_minutes: number | null;
  revenue_minor: number;
  unsettled_minor: number | null;
  realized_profit_minor: number | null;
  unit_cost_minor: number | null;
  break_even_minor: number | null;
  missing: Category[];
  categories: {
    category: Category;
    actual_minor: number | null;
    budget_minor: number | null;
  }[];
};
export type Sale = {
  amount_minor: number;
  buyer: string | null;
  source: string;
  at_ms: number;
};
export type Report = {
  batch: Batch;
  as_of_ms: number;
  summary: Totals;
  animals: (Animal & { summary: Totals; sale: Sale | null })[];
  costs: {
    id: string;
    category: Category;
    basis: "actual" | "budget";
    source: string;
    amount_minor: number;
    minutes: number | null;
    at_ms: number;
    recorded_ms: number;
    rule: "direct" | "equal";
    allocations: {
      animal_id: string;
      amount_minor: number;
      minutes: number | null;
    }[];
  }[];
};
const cny = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "CNY",
});
export const yuan = (value: number | null, fallback = "未录") =>
  value == null ? fallback : cny.format(value / 100);

export function ruleFor(data: Snapshot, species: string): FarmRule {
  return (
    data.rules?.find((r) => r.species === species) ?? {
      species,
      version: 0,
      standard_version: 1,
      stages: Object.keys(stages) as Stage[],
      sale_stages: ["adult"],
      source: null,
    }
  );
}
export const percentage = (n: number, d: number) =>
  d ? ((n / d) * 100).toFixed(1).replace(/\.0$/, "") + "%" : "—";
