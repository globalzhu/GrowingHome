import { z } from "zod";
const day = z.iso.date(),
  stamp = z.number().int().nonnegative(),
  count = stamp;
const span = {
  from_day: day,
  to_day: day,
  as_of_ms: stamp,
  simulation: z.boolean(),
};
const fact = z.strictObject({
  kind: z.enum([
    "diary",
    "anniversary",
    "witness",
    "receipt",
    "arrival",
    "first_climb",
    "weigh_in",
    "new_home",
  ]),
  at_ms: stamp,
  source_id: z.string().min(1),
  day,
  simulation: z.boolean(),
  provenance: z.enum(["simulation", "verified", "unknown"]),
  photo_ids: z.array(z.string()),
  grams: count.nullable(),
  anniversary_kind: z.enum(["arrival", "adoption", "birthday"]).nullable(),
  years: count.nullable(),
  outcome: z
    .enum(["joined", "executed", "observed", "group_observed", "unknown"])
    .nullable(),
  media_kind: z
    .enum(["video", "snapshot", "missing", "group_observation"])
    .nullable(),
});
const summaryLine = z.strictObject({
  topic: z.enum(["witness", "receipt", "milestone", "diary", "anniversary"]),
  text: z.string().min(1),
  text_en: z.string().min(1),
  sources: z
    .array(fact.pick({ kind: true, source_id: true, day: true }))
    .min(1),
});
export function companionReportRoutes(
  route: typeof import("./registry").route,
) {
  const empty = z.strictObject({});
  return {
    companionWeek: route(
      "get",
      "/api/v1/pets/{id}/companion-week",
      "member",
      empty,
      z.strictObject({
        ...span,
        pet: z.string(),
        name: z.string(),
        items: z.array(fact),
        summary: z.array(summaryLine),
        missing: z.array(
          z.enum([
            "diary",
            "diary_photo",
            "milestone",
            "receipt",
            "receipt_media",
            "anniversary",
            "witness",
          ]),
        ),
      }),
    ),
    companionMetrics: route(
      "get",
      "/admin/v1/companion/metrics",
      "staff",
      empty,
      z.strictObject({
        ...span,
        cohort_from_day: day,
        cohort_to_day: day,
        followed: count,
        returned: count,
        witnessed_meals: count,
        shared_meals: count,
        witnesses: count,
        executed_meals: count,
        simulated_receipts: count,
        simulated_executions: count,
        unknown_executions: count,
        unknown_receipts: count,
        verified_real_receipts: count.nullable(),
        real_executions: count.nullable(),
        missing_receipts: count,
        missing: z.array(
          z.enum([
            "follow_cohort",
            "witnessed_meals",
            "field_executions",
            "execution_source",
            "receipt_media",
          ]),
        ),
      }),
      ["operations"],
    ),
  };
}
