import { paymentBody } from "./payment-confirmation";
import { z } from "zod";
const id = z
  .string()
  .min(1)
  .max(180)
  .refine((s) => !s.includes("\0"));
const amount = z.number().int().positive().max(400000000);
export function retailPaymentRoutes(route: typeof import("./registry").route) {
  return {
    retailCapture: route(
      "post",
      "/api/v1/sandbox/shop/{id}/capture",
      "member",
      paymentBody,
      z.strictObject({
        id,
        event_id: id,
        amount_minor: amount,
        currency: z.literal("USD"),
        captured_ms: z.number().int().nonnegative(),
      }),
    ),
    retailWebhook: route(
      "post",
      "/api/v1/webhooks/payments/shop-sandbox",
      "public",
      z.strictObject({
        event_id: id,
        order_id: id,
        amount_minor: amount,
        currency: z.literal("USD"),
        result: z.enum(["succeeded", "failed"]),
      }),
      z.strictObject({ ok: z.literal(true) }),
    ),
  };
}
