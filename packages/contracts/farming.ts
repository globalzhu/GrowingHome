import { z } from "zod";

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes("\0"));
const id = text(180),
  label = text(80),
  source = text(160);
const stamp = z.number().int().nonnegative().max(8640000000000000);
const count = z.number().int().nonnegative();
const amount = count.max(2147483647);
const mode = z.enum(["simulation", "real"]);
const grade = z.enum(["premium", "standard"]);
const stage = z.enum(["hatchling", "juvenile", "subadult", "adult"]);
const disposition = z.enum(["growing", "premium_hold", "breeding", "for_sale"]);
const classification = z.enum(["fact", "ai"]);
const gradeCounts = { count, graded: count, premium: count, ungraded: count };
const overview = z.object({
  ...gradeCounts,
  premium_yield_count: count,
  standard_version: count,
  early_sold: count,
  dispositions: z.object({
    growing: count,
    premium_hold: count,
    breeding: count,
    for_sale: count,
    sold: count,
    lost: count,
  }),
  stages: z.array(
    z.object({
      stage,
      ...gradeCounts,
      sold: count,
      lost: count,
      breeding: count,
      early_sold: count,
    }),
  ),
});
const revision = z.number().int().min(1).max(2147483647);
const policy = z.object({
  species: label,
  sale_stages: z.array(stage).max(4),
  version: count,
  source: source.nullable(),
  standard_version: revision,
  stages: z.array(stage).min(1).max(4),
});
const category = z.enum([
  "stock",
  "feed",
  "utilities",
  "labor",
  "medical",
  "depreciation",
  "loss",
  "operations",
]);
const basis = z.enum(["actual", "budget"]);
const rule = z.enum(["direct", "equal"]);
const batch = z.object({
  id,
  mode,
  name: label,
  species: label,
  source: source.nullable(),
  started_ms: stamp,
});
const event = z.object({
  id,
  kind: z.enum([
    "growth",
    "adult",
    "grade",
    "observation",
    "sale",
    "loss",
    "stage",
    "disposition",
  ]),
  stage,
  disposition: disposition.nullable(),
  classification,
  evidence_ref: id.nullable(),
  corrects: id.nullable(),
  superseded_by: id.nullable(),
  model_version: label.nullable(),
  standard_version: revision,
  at_ms: stamp,
  source,
  note: text(500),
  weight_g: count.nullable(),
  carapace_mm: count.nullable(),
  scale_mm: count.nullable(),
  grade: grade.nullable(),
  actor: id,
  habitat_id: id.nullable(),
  device_id: id.nullable(),
  gateway_id: id.nullable(),
  readings: z
    .record(z.string(), z.union([z.number(), z.boolean(), z.string()]))
    .nullable(),
  observed_ms: stamp.nullable(),
  recorded_ms: stamp,
});
const animal = z.object({
  id,
  batch_id: id,
  tag: label,
  pet: id.nullable(),
  source: source.nullable(),
  started_ms: stamp,
  state: z.enum(["active", "sold", "lost"]),
  stage,
  disposition: disposition.nullable(),
  grade_event_id: id.nullable(),
  adult_ms: stamp.nullable(),
  grade: grade.nullable(),
  graded_ms: stamp.nullable(),
  ended_ms: stamp.nullable(),
  departed_ms: stamp.nullable(),
  events: z.array(event),
});
const summary = z.object({
  ...overview.shape,
  survived: count,
  sold: count,
  lost: count,
  active: count,
  cycle_days: count,
  actual_minor: count,
  budget_minor: count.nullable(),
  labor_minutes: count.nullable(),
  revenue_minor: count,
  unsettled_minor: count.nullable(),
  realized_profit_minor: z.number().int().nullable(),
  unit_cost_minor: count.nullable(),
  break_even_minor: count.nullable(),
  missing: z.array(category),
  categories: z.array(
    z.object({
      category,
      actual_minor: count.nullable(),
      budget_minor: count.nullable(),
    }),
  ),
});
const allocation = z.object({
  animal_id: id,
  amount_minor: amount,
  minutes: count.nullable(),
});
const cost = z.object({
  id,
  category,
  basis,
  source,
  amount_minor: amount,
  minutes: count.nullable(),
  at_ms: stamp,
  rule,
  allocations: z.array(allocation),
  recorded_ms: stamp,
});
const request_id = z.uuid();
const observationToken = z.string().min(1).max(4096);
const timed = { request_id, at_ms: stamp, source };
const eventInput = { ...timed, note: text(500), evidence_ref: id.optional() };
const reviewInput = {
  ...eventInput,
  classification: classification.default("fact"),
  corrects: id.optional(),
  model_version: label.optional(),
};
const weight_g = count.min(1).max(1000000);
const growth = z.discriminatedUnion("kind", [
  z.strictObject({
    ...reviewInput,
    kind: z.literal("growth"),
    weight_g: weight_g.optional(),
    carapace_mm: count.min(1).max(10000).optional(),
    scale_mm: count.min(1).max(10000).optional(),
  }),
  z.strictObject({ ...eventInput, kind: z.literal("adult") }),
  z.strictObject({ ...reviewInput, kind: z.literal("grade"), grade }),
  z.strictObject({ ...eventInput, kind: z.literal("stage"), stage }),
  z.strictObject({
    ...eventInput,
    kind: z.literal("disposition"),
    disposition,
  }),
  z.strictObject({
    ...reviewInput,
    kind: z.literal("observation"),
    device_id: id.optional(),
    observation_token: observationToken.optional(),
  }),
]);
const exit = z.discriminatedUnion("kind", [
  z.strictObject({
    ...eventInput,
    kind: z.literal("sale"),
    amount_minor: amount.min(1),
    buyer: source.optional(),
  }),
  z.strictObject({ ...eventInput, kind: z.literal("loss") }),
]);
const expense = z
  .strictObject({
    ...timed,
    category,
    basis,
    rule,
    amount_minor: amount,
    minutes: amount.optional(),
    animal_ids: z.array(id).min(1).max(500),
    loss_type: z.literal("incremental").optional(),
  })
  .refine(
    (b) =>
      (b.category === "labor") === (b.minutes !== undefined) &&
      (b.category === "loss" || b.loss_type === undefined),
  );
export function farmingRoutes(route: typeof import("./registry").route) {
  const root = "/admin/v1/farming",
    empty = z.strictObject({}),
    saved = z.object({ id });
  return {
    farmingDesk: route(
      "get",
      root,
      "staff",
      empty,
      z.object({
        mode,
        as_of_ms: stamp,
        batches: z.array(
          batch.extend({ overview: overview.nullable(), brood: z.boolean() }),
        ),
        rules: z.array(policy),
        animals: z.array(animal),
        pets: z.array(
          z.object({
            id,
            name: z.string(),
            habitat: id,
            species: z.string(),
            devices: z.array(
              z.object({
                id,
                type: id,
                last_seen_ms: stamp.nullable(),
                observation_token: observationToken.nullable(),
              }),
            ),
          }),
        ),
      }),
      ["finance", "keeper", "vet"],
    ),
    farmingReport: route(
      "get",
      root + "/batches/{id}/report",
      "staff",
      empty,
      z.object({
        batch,
        as_of_ms: stamp,
        currency: z.literal("CNY"),
        summary,
        animals: z.array(
          animal.extend({
            summary,
            sale: z
              .object({
                amount_minor: amount,
                buyer: source.nullable(),
                source,
                at_ms: stamp,
              })
              .nullable(),
          }),
        ),
        costs: z.array(cost),
      }),
      ["finance"],
    ),
    saveFarmRule: route(
      "post",
      root + "/rules",
      "staff",
      policy
        .extend({
          request_id,
          mode,
          source,
          standard_version: revision.optional(),
          stages: policy.shape.stages.optional(),
        })
        .strict(),
      saved,
      ["vet"],
    ),
    createFarmBatch: route(
      "post",
      root + "/batches",
      "staff",
      z.strictObject({
        request_id,
        name: label,
        species: label,
        source,
        started_ms: stamp,
        mode,
      }),
      saved,
    ),
    createFarmAnimal: route(
      "post",
      root + "/batches/{id}/animals",
      "staff",
      z.strictObject({
        request_id,
        tag: label,
        pet: id.optional(),
        source,
        started_ms: stamp,
      }),
      saved,
    ),
    recordFarmGrowth: route(
      "post",
      root + "/animals/{id}/growth",
      "staff",
      growth,
      saved,
      ["keeper", "vet"],
    ),
    recordFarmExit: route(
      "post",
      root + "/animals/{id}/exit",
      "staff",
      exit,
      saved,
    ),
    recordFarmCost: route(
      "post",
      root + "/batches/{id}/costs",
      "staff",
      expense,
      saved,
    ),
  };
}
