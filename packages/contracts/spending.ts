import { z } from "zod";

const cents = z.number().int().nonnegative();
const id = z
  .string()
  .min(1)
  .max(180)
  .refine((s) => !s.includes("\0"));

export function spendingRoutes(route: typeof import("./registry").route) {
  const path = "/api/v1/me/spending";
  return {
    spendingStatus: route(
      "get",
      path,
      "member",
      z.strictObject({}),
      z.strictObject({
        day: z.iso.date(),
        spent_minor: cents,
        reserved_minor: cents,
        daily_cap_minor: cents.nullable(),
        daily_reminder_minor: cents,
        night_confirmation: z.boolean(),
        currency: z.literal("USD"),
      }),
    ),
    confirmNightPayment: route(
      "post",
      path + "/confirm",
      "member",
      z.strictObject({
        kind: z.enum(["feeding", "retail", "cart", "visit", "stay"]),
        id,
        amount_minor: z.number().int().positive(),
      }),
      z.strictObject({ confirmation: z.string().regex(/^[0-9a-f]{64}$/) }),
    ),
  };
}
