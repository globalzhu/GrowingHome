import { paymentBody } from "./payment-confirmation";
import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(180)
  .refine((value) => !value.includes("\0"));
const quantity = z.number().int().min(1).max(20);
const price = z.number().int().min(1).max(1_000_000);
const stamp = z.number().int().nonnegative();
const nil = z.strictObject({});
const cartOrder = z.strictObject({
  id,
  address: id.nullable(),
  state: z.enum(["pending", "paid", "cancelled"]),
  fulfillment: z.enum([
    "pending",
    "unfulfilled",
    "partial",
    "fulfilled",
    "cancelled",
  ]),
  refunded_minor: z.number().int().nonnegative(),
  amount: z.number().int().positive(),
  currency: z.literal("USD"),
  created_ms: stamp,
  expires_ms: stamp,
  items: z
    .array(
      z.strictObject({
        id,
        good: id,
        name: z.string(),
        qty: quantity,
        unit_price: price,
        amount: z.number().int().positive(),
        state: z.string(),
        refunded_minor: z.number().int().nonnegative(),
        refund_state: z.enum(["none", "partial", "full"]),
      }),
    )
    .min(1)
    .max(20),
});

export function cartRoutes(route: typeof import("./registry").route) {
  const path = "/api/v1/cart",
    orders = path + "/orders",
    order = orders + "/{id}";
  return {
    cartCheckout: route(
      "post",
      path + "/checkout",
      "member",
      z.strictObject({
        address: id,
        items: z
          .array(z.strictObject({ good: id, quantity, expected_price: price }))
          .min(1)
          .max(20),
      }),
      cartOrder,
    ),
    cartOrder: route("get", order, "member", nil, cartOrder),
    cartOrders: route(
      "get",
      orders,
      "member",
      nil,
      z.strictObject({ items: z.array(cartOrder) }),
    ),
    cartPay: route("post", order + "/pay", "member", paymentBody, cartOrder),
    cartCancel: route("post", order + "/cancel", "member", nil, cartOrder),
  };
}
