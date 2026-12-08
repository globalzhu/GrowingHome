import { z } from "zod";
// Historical identifiers stay reserved. Requests are rejected before body
// parsing and any state mutation, including signed simulator callbacks.
export const retiredCommerce = new Set<string>([
  "createOrder",
  "pay",
  "simulateMissingCallback",
  "webhook",
  "confirmNightPayment",
  "spendingStatus",
  "purchase",
  "retailPay",
  "retailCapture",
  "retailWebhook",
  "cartCheckout",
  "cartPay",
  "subscribe",
  "bookVisit",
  "createVisit",
  "applyStay",
  "payStay",
  "reviewStay",
  "stayAccess",
  "welcomeDevice",
  "welcomeOffer",
  "catalogue",
  "wishlist",
  "meals",
  "petProducts",
  "address",
  "addresses",
  "chooseMealGift",
  "mealGifts",
  "visitSlots",
  "stayStatus",
  "saveGood",
  "setGoodListing",
]);
const empty = z.strictObject({});
const plan = z.strictObject({
  id: z.string(),
  due_ms: z.number().int(),
  participants: z.number().int().nonnegative(),
  joined: z.boolean(),
  can_join: z.boolean(),
  state: z.enum([
    "planned",
    "paused",
    "executing",
    "executed",
    "observed",
    "group_observed",
    "unknown",
    "cancelled",
  ]),
  group_observation: z.boolean().optional(),
  receipt_id: z.string().nullable(),
});
export function companionRoutes(route: typeof import("./registry").route) {
  return {
    watchMeals: route(
      "get",
      "/api/v1/pets/{id}/planned-meals",
      "session",
      empty,
      z.strictObject({
        pet: z.string(),
        simulation: z.boolean(),
        items: z.array(plan),
      }),
    ),
    joinMeal: route(
      "post",
      "/api/v1/planned-meals/{id}/join",
      "session",
      empty,
      plan,
    ),
  };
}
