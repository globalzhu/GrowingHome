import { z } from "zod";
const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const id = z.uuid(),
  n = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const qty = z.number().int().positive().max(1_000_000);
const money = z.number().int().nonnegative().max(2_147_483_647);
const mode = z.enum(["simulation", "real"]),
  stage = z.enum(["hatchling", "juvenile", "subadult", "adult"]);
const direction = z.enum(["growing", "breeding", "premium_hold", "for_sale"]);
const kind = z.enum(["fish", "turtle"]);
const common = { mode, request_id: id, revision: n, at_ms: n, source: label };
const input = {
  name: label,
  tank_id: id,
  quantity: qty,
  amount_minor: money.optional(),
};
export const aquaticInput = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("tank"),
    name: label,
    animal_kind: kind,
    species: label,
    stage,
    habitat_id: label.optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("intake"), ...input }),
  z.strictObject({
    ...common,
    kind: z.literal("brood"),
    ...input,
    parents: z.array(id).max(8),
    unknown: label.optional(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("move"),
    group_id: id,
    tank_id: id,
    quantity: qty,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("merge"),
    group_id: id,
    other_id: id,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("promote"),
    group_id: id,
    tag: label,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("grade"),
    group_id: id,
    standard: label,
    assessed: qty,
    premium: n,
    sample: z.boolean(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("direction"),
    group_id: id,
    disposition: direction,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("sale"),
    group_id: id,
    quantity: qty,
    amount_minor: money.min(1),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("loss"),
    group_id: id,
    quantity: qty,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("cost"),
    group_id: id,
    category: z.enum([
      "stock",
      "feed",
      "utilities",
      "labor",
      "medical",
      "depreciation",
      "loss",
      "operations",
    ]),
    basis: z.enum(["actual", "budget"]),
    amount_minor: money,
    minutes: money.optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("reverse"), event_id: id }),
  z.strictObject({
    ...common,
    kind: z.literal("census"),
    group_id: id,
    quantity: qty,
    sample_size: n,
    distribution: label,
    evidence: label,
    reviewed: z.boolean(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("shared"),
    category: z.enum([
      "feed",
      "utilities",
      "labor",
      "medical",
      "depreciation",
      "operations",
    ]),
    basis: z.enum(["actual", "budget"]),
    amount_minor: money,
    minutes: money.optional(),
    method: z.enum(["fish_days", "tank_days", "measured"]),
    shares: z
      .array(z.strictObject({ group_id: id, weight: qty }))
      .min(1)
      .max(200),
  }),
  z.strictObject({ ...common, kind: z.literal("stage"), tank_id: id, stage }),
  z.strictObject({
    ...common,
    kind: z.literal("turtle"),
    tank_id: id,
    animal_id: id,
  }),
]);
const tank = z.object({
  id,
  kind,
  name: label,
  mode,
  species: label,
  stage,
  quantity: n,
  revision: n,
  habitat_id: label.nullable(),
});
const group = z.object({
  id,
  tank_id: id,
  name: label,
  species: label,
  stage,
  tag: label.nullable(),
  quantity: n,
  lot_ids: z.array(id),
  mixed: z.boolean(),
  disposition: direction,
  actual_minor: n,
  budget_minor: n,
  minutes: n,
  missing: z.array(z.string()),
  standard: label.nullable(),
  premium: n.nullable(),
  assessed: n,
});
const summary = z.object({
  initial: n,
  active: n,
  sold: n,
  lost: n,
  actual_minor: n,
  budget_minor: n,
  revenue_minor: n,
  closed_minor: n,
  group_minor: n,
  individual_minor: n,
  sold_minor: n,
  lost_minor: n,
  individuals: n,
  grouped: n,
  breeding: n,
  early_sold: n,
  realized_profit_minor: z.number().int().nullable(),
  minutes: n,
  missing: z.array(z.string()),
  unit_cost_minor: n.nullable(),
  break_even_minor: n.nullable(),
});
const quality = z.object({
  lot_id: id.nullable(),
  species: label,
  unknown: n,
  stage,
  standard: label,
  assessed: n,
  premium: n.nullable(),
  initial: n,
  ungraded: n,
  sampled: n,
  sample_premium: n,
});
export const aquaticSnapshot = z.object({
  mode,
  as_of_ms: n,
  revision: n,
  tanks: z.array(tank),
  groups: z.array(group),
  lots: z.array(
    z.object({
      id,
      name: label,
      species: label,
      initial: n,
      started_ms: n,
      parents: z.array(id),
      unknown: label.nullable(),
      active: n.nullable(),
      sold: n.nullable(),
      lost: n.nullable(),
      mixed: z.boolean(),
      minutes: n.nullable(),
      missing: z.array(z.string()),
      actual_minor: n.nullable(),
      revenue_minor: n.nullable(),
      realized_profit_minor: z.number().int().nullable(),
    }),
  ),
  summary,
  quality: z.array(quality),
  events: z.array(
    z.object({
      id,
      actor: z.string(),
      recorded_ms: n,
      data: aquaticInput,
      turtle_effect: z
        .union([stage, z.literal("exit")])
        .nullable()
        .optional(),
      contributions: z
        .array(
          z.object({
            group_id: id,
            lot_ids: z.array(id),
            quantity: n,
            actual_minor: n,
            minutes: n,
          }),
        )
        .optional(),
      allocated_minor: n.nullable(),
      lot_ids: z.array(id),
    }),
  ),
  habitats: z.array(z.object({ id: label, name: label, kind })),
  turtles: z.array(
    z.object({ id, tag: label, species: label, stage, tank_id: id.nullable() }),
  ),
});
export type AquaticSnapshot = z.infer<typeof aquaticSnapshot>;
export type AquaticInput = z.infer<typeof aquaticInput>;
export function aquaticRoutes(route: typeof import("./registry").route) {
  const base = "/admin/v1/aquatic";
  return {
    aquaticDesk: route(
      "get",
      base,
      "staff",
      z.strictObject({}),
      aquaticSnapshot,
      ["finance"],
    ),
    recordAquaticEvent: route(
      "post",
      base + "/events",
      "staff",
      aquaticInput,
      z.strictObject({ id }),
    ),
  };
}
