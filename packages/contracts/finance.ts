import { paymentBody } from "./payment-confirmation";
import { z } from "zod";

const prefix = "/admin/v1/finance";
const empty = z.strictObject({});
const amount = z.number().int().nonnegative();
const stamp = amount;
const reason = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((s) => !s.includes("\0"));
const review = z.object({
  id: z.string(),
  ticket_id: z.string(),
  order_id: z.string(),
  order_kind: z.enum(["physical", "feeding"]),
  cart_id: z.string().nullable(),
  amount_minor: amount,
  reason,
  state: z.enum(["pending", "approved", "rejected", "superseded"]),
  required_role: z.enum(["finance", "admin"]),
  created_ms: stamp,
  reviewed_ms: stamp.nullable(),
  note: z.string().nullable(),
  can_review: z.boolean(),
});
const purchase = z.object({
  id: z.string(),
  slot: z.string(),
  cart_id: z.string().nullable(),
  qty: z.number().int().positive(),
  checkout_refunded_minor: amount,
  shipped_ms: stamp.nullable(),
  delivered_ms: stamp.nullable(),
  pet: z.string(),
  name: z.string(),
  kind: z.string(),
  created_ms: stamp,
  amount_minor: amount,
  refunded_minor: amount,
  remaining_minor: amount,
  currency: z.literal("USD"),
  state: z.string(),
  refund_state: z.enum(["none", "partial", "full"]),
  pending_refund: review.nullable(),
});
const page = { next_cursor: z.string().nullable(), threshold_minor: amount };
const totals = {
  day: z.iso.date(),
  net_minor: z.number().int(),
  provider_net_minor: z.number().int(),
  discrepancies: amount,
};
export function financeRoutes(route: typeof import("./registry").route) {
  return {
    financeDesk: route(
      "get",
      prefix + "/orders",
      "staff",
      empty,
      z.object({ ...page, items: z.array(purchase) }),
      ["support", "finance"],
    ),
    financeOrder: route(
      "get",
      prefix + "/orders/{id}",
      "staff",
      empty,
      purchase.extend({
        job: z
          .object({
            id: z.string(),
            state: z.string(),
            cause: z.string().nullable(),
            due_ms: stamp,
            served_ms: stamp.nullable(),
            receipt_id: z.string().nullable(),
          })
          .nullable(),
        capture: z
          .object({
            id: z.string(),
            amount_minor: amount,
            ts: stamp,
            reason: z.string(),
          })
          .nullable(),
        payments: z.array(
          z.object({ id: z.string(), result: z.string(), ts: stamp }),
        ),
        refunds: z.array(review),
        transactions: z.array(
          z.object({
            id: z.string(),
            amount_minor: amount,
            reason: z.string(),
            ts: stamp,
          }),
        ),
      }),
      ["support", "finance"],
    ),
    requestRefund: route(
      "post",
      prefix + "/tickets/{id}/refunds",
      "staff",
      z.strictObject({
        amount_minor: z.number().int().min(1).max(2147483647),
        reason,
        request_id: z.uuid(),
      }),
      review,
      ["support"],
    ),
    reviewRefund: route(
      "post",
      prefix + "/refunds/{id}/review",
      "staff",
      z.strictObject({
        decision: z.enum(["approved", "rejected"]),
        note: reason,
      }),
      review,
      ["finance"],
    ),
    refundDesk: route(
      "get",
      prefix + "/refunds",
      "staff",
      empty,
      z.object({ ...page, items: z.array(review) }),
      ["finance"],
    ),
    financeReconciliation: route(
      "get",
      prefix + "/reconciliation",
      "staff",
      empty,
      z.object({
        ...totals,
        currency: z.literal("USD"),
        captured_minor: amount,
        refunded_minor: amount,
        items: z.array(
          z.object({
            id: z.string(),
            order_id: z.string(),
            order_kind: z.enum(["physical", "feeding", "visit", "stay"]),
            service_minor: amount.nullable(),
            deposit_minor: amount.nullable(),
            cart_id: z.string().nullable(),
            kind: z.enum(["payment", "refund"]),
            amount_minor: amount,
            provider_minor: amount.nullable(),
            ts: stamp,
            matched: z.boolean(),
          }),
        ),
        daily: z.array(z.object({ ...totals, checked_ms: stamp })),
      }),
      ["finance"],
    ),
    financeExport: route(
      "get",
      prefix + "/export",
      "staff",
      empty,
      z.object({ filename: z.string(), csv: z.string() }),
      ["finance"],
    ),
    simulateMissingCallback: route(
      "post",
      "/api/v1/sandbox/orders/{id}/missing-callback",
      "member",
      paymentBody,
      z.object({ id: z.string(), state: z.string(), captured_ms: stamp }),
    ),
  };
}
