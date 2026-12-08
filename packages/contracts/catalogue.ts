import { paymentBody } from "./payment-confirmation";
import { z } from "zod";

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes("\0"));
const id = text(180),
  request_id = z.uuid(),
  positive = z.number().int().positive(),
  natural = z.number().int().nonnegative(),
  price = positive.max(1000000),
  kind = z.enum(["wish", "physical"]),
  name = text(80),
  nil = z.strictObject({}),
  listed = z.boolean();
const state = z.enum([
  "open",
  "funded",
  "ordered",
  "arrived",
  "opened",
  "closed",
]);
const product = z.object({
  id,
  kind,
  name: z.string(),
  pet: id.nullable(),
  price,
  stock: natural,
  target: natural,
  funded: natural,
  state,
  listed,
});
const staffProduct = product.extend({
  reserved: natural,
  sold: natural,
  version: positive,
});
const line = z.object({
  id,
  good: id,
  qty: positive,
  amount: positive,
  refunded_minor: natural,
  refund_state: z.enum(["none", "partial", "full"]),
  state: z.string(),
  kind,
  name: z.string(),
  pet: id.nullable(),
  unit_price: price,
  expires_ms: natural.nullable(),
});
const stockItem = z.object({
  id,
  kind: z.enum(["opening", "adjust", "reserve", "release", "sale"]),
  delta: z.number().int(),
  balance: natural,
  quantity: natural,
  reason: z.string().nullable(),
  order_id: id.nullable(),
  actor: z.string(),
  ts: natural,
});
export function catalogueRoutes(route: typeof import("./registry").route) {
  const desk = "/admin/v1/catalogue",
    good = desk + "/{id}",
    orders = "/api/v1/shop/orders",
    read = ["operations", "finance"],
    write = ["operations"],
    page = z.object({ items: z.array(product) });
  return {
    catalogue: route("get", "/api/v1/catalog", "public", nil, page),
    wishlist: route("get", "/api/v1/pets/{id}/wishlist", "public", nil, page),
    purchase: route(
      "post",
      orders,
      "member",
      z.strictObject({
        good: id,
        quantity: positive.max(20),
        address: id.optional(),
        expected_price: price.optional(),
      }),
      line.extend({ address: id.nullable() }),
    ),
    retailOrders: route(
      "get",
      orders,
      "member",
      nil,
      z.object({
        items: z.array(
          line.extend({
            tracking: z.string().nullable(),
            video_available: z.boolean(),
            cart_id: id.nullable(),
            ticket_id: id.nullable(),
            pending_refund_minor: positive.nullable(),
          }),
        ),
      }),
    ),
    retailPay: route(
      "post",
      "/api/v1/sandbox/shop/{id}/pay",
      "member",
      paymentBody,
      line,
    ),
    cancelRetail: route(
      "post",
      orders + "/{id}/cancel",
      "member",
      nil,
      z.object({ id, state: z.literal("cancelled") }),
    ),
    catalogueDesk: route(
      "get",
      desk,
      "staff",
      nil,
      z.object({
        items: z.array(staffProduct),
        pets: z.array(z.object({ id, name: z.string(), health: z.string() })),
      }),
      read,
    ),
    saveGood: route(
      "post",
      good,
      "staff",
      z.union([
        z.strictObject({
          request_id,
          version: z.literal(0),
          name,
          price,
          listed,
          kind: z.literal("physical"),
          stock: natural.max(1000000),
        }),
        z.strictObject({
          request_id,
          version: z.literal(0),
          name,
          price,
          listed,
          kind: z.literal("wish"),
          stock: positive.max(10000),
          pet: id,
        }),
        z.strictObject({ request_id, version: positive, name, price }),
      ]),
      staffProduct,
      write,
    ),
    setGoodListing: route(
      "post",
      good + "/listing",
      "staff",
      z.strictObject({ request_id, version: positive, listed }),
      staffProduct,
      write,
    ),
    adjustStock: route(
      "post",
      good + "/stock",
      "staff",
      z.strictObject({
        request_id,
        version: positive,
        delta: z
          .number()
          .int()
          .min(-1000000)
          .max(1000000)
          .refine((n) => n !== 0),
        reason: text(200),
      }),
      staffProduct,
      write,
    ),
    stockHistory: route(
      "get",
      good + "/stock",
      "staff",
      nil,
      z.object({
        items: z.array(stockItem),
        next_cursor: z.string().nullable(),
      }),
      read,
    ),
  };
}
