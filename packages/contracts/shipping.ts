import { z } from "zod";

const nil = z.strictObject({}),
  ok = z.strictObject({ ok: z.literal(true) }),
  id = z.string().min(1),
  stamp = z.number().int().nonnegative(),
  count = z.number().int().nonnegative();
const shipment = z.strictObject({
  id,
  state: z.string(),
  carrier: z.string().nullable(),
  tracking: z.string().nullable(),
  shipped_ms: stamp.nullable(),
  delivered_ms: stamp.nullable(),
});
const row = shipment.extend({
  cart_id: id.nullable(),
  good: id,
  name: z.string(),
  qty: z.number().int().positive(),
  amount: z.number().int().positive(),
  created_ms: stamp,
  can_ship: z.boolean(),
  refunded_minor: count,
  refund_pending: z.boolean(),
  state: z.enum(["paid", "shipped", "delivered"]),
});
export function shippingRoutes(route: typeof import("./registry").route) {
  const root = "/admin/v1/commerce",
    order = root + "/{id}",
    roles = ["operations"];
  return {
    shipment: route(
      "get",
      "/api/v1/orders/{id}/shipment",
      "member",
      nil,
      shipment,
    ),
    shippingDesk: route(
      "get",
      root + "/shipments",
      "staff",
      nil,
      z.strictObject({
        items: z.array(row),
        next_cursor: z.string().nullable(),
        totals: z.strictObject({
          paid: count,
          shipped: count,
          delivered: count,
        }),
      }),
      roles,
    ),
    shippingAddress: route(
      "get",
      order + "/address",
      "staff",
      nil,
      z.strictObject({ id, recipient: z.string(), delivery: z.string() }),
      roles,
    ),
    ship: route(
      "post",
      order + "/ship",
      "staff",
      z.strictObject({
        tracking: z
          .string()
          .trim()
          .max(100)
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
        carrier: z
          .string()
          .trim()
          .min(1)
          .max(48)
          .regex(/^[\p{L}\p{N}][\p{L}\p{N} &’'·._()\-]*$/u)
          .optional(),
      }),
      ok,
      roles,
    ),
    deliver: route("post", order + "/deliver", "staff", nil, ok, roles),
  };
}
