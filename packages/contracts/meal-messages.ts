import { z } from "zod";
export const messageState = z.enum(["pending", "approved", "rejected"]);
export const receiptMessage = z.strictObject({
  nickname: z.string(),
  message: z.string(),
});
const count = z.number().int().nonnegative();
const item = z.strictObject({
  id: z.string(),
  pet: z.string(),
  name: z.string(),
  day: z.iso.date(),
  due_ms: count,
  message: z.string(),
  anonymous: z.boolean(),
  state: messageState,
  created_ms: count,
  reviewed_ms: count.nullable(),
  reason: z.string().nullable(),
});
export function mealMessageRoutes(route: typeof import("./registry").route) {
  const root = "/admin/v1/meal-messages";
  return {
    mealMessageDesk: route(
      "get",
      root,
      "staff",
      z.strictObject({}),
      z.strictObject({
        items: z.array(item),
        next_cursor: z.string().nullable(),
        totals: z.strictObject({
          pending: count,
          approved: count,
          rejected: count,
        }),
      }),
      ["operations"],
    ),
    reviewMealMessage: route(
      "post",
      root + "/{id}/review",
      "staff",
      z.discriminatedUnion("decision", [
        z.strictObject({ decision: z.literal("approved") }),
        z.strictObject({
          decision: z.literal("rejected"),
          reason: z.string().trim().min(1).max(120),
        }),
      ]),
      z.strictObject({ ok: z.literal(true) }),
      ["operations"],
    ),
  };
}
