import { z } from "zod";
export const aquaticScope = z.strictObject({
  kind: z.enum(["fish_group", "turtle"]),
  active: z.boolean(),
  observed_ms: z.number().int().optional(),
  simulation: z.boolean().optional(),
});
const card = z.strictObject({
  id: z.string(),
  kind: z.enum(["fish_group", "fish", "turtle"]),
  pet: z.string().nullable(),
  active: z.boolean(),
  following: z.boolean(),
});
const subject = card.extend({
  change: z.enum(["split", "moved", "ended"]).nullable(),
  choices: z.array(card),
});
const list = z.strictObject({ items: z.array(subject) });
const empty = z.strictObject({}),
  ok = z.strictObject({ ok: z.literal(true) });
export function aquaticCompanionRoutes(
  route: typeof import("./registry").route,
) {
  return {
    fishMealDesk: route(
      "get",
      "/admin/v1/aquatic-meals/{id}",
      "staff",
      empty,
      z.strictObject({
        as_of_ms: z.number().int(),
        items: z.array(
          z.strictObject({
            id: z.string(),
            due_ms: z.number().int(),
            reviewed: z.boolean(),
            eligible: z.boolean(),
          }),
        ),
      }),
      ["vet", "keeper"],
    ),
    reviewFishMeal: route(
      "post",
      "/admin/v1/aquatic-meals/{id}/review",
      "staff",
      z.strictObject({
        observed_ms: z.number().int().nonnegative(),
        reviewed: z.literal(true),
        group_observed: z.literal(true),
        request_id: z.uuid(),
        evidence_ref: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{3,119}$/),
      }),
      ok,
      ["vet", "keeper"],
    ),
    aquaticSubjects: route(
      "get",
      "/api/v1/pets/{id}/aquatic-subjects",
      "session",
      empty,
      list,
    ),
    aquaticFollows: route("get", "/api/v1/me/aquatic", "member", empty, list),
    setAquaticFollow: route(
      "put",
      "/api/v1/me/aquatic/{id}",
      "member",
      z.strictObject({
        following: z.boolean(),
        pet: z.string().min(1).max(180),
      }),
      ok,
    ),
    revokeReceiptShare: route(
      "delete",
      "/api/v1/me/receipts/{id}/share",
      "session",
      empty,
      ok,
    ),
  };
}
