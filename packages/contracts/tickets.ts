import { z } from "zod";
const nil = z.strictObject({});
const body = z
  .string()
  .trim()
  .min(1)
  .max(1500)
  .refine((s) => !s.includes("\0"));
const request_id = z.uuid();
const id = z
  .string()
  .min(1)
  .max(180)
  .refine((s) => !s.includes("\0"));
const category = z.enum(["order", "feeding", "report", "welfare", "other"]);
const stamp = z.number().int().nonnegative();
const retail = z.object({
  id,
  name: z.string(),
  qty: z.number().int().positive(),
  state: z.string(),
  amount_minor: stamp,
  refunded_minor: stamp,
  refund_state: z.enum(["none", "partial", "full"]),
  cart_id: id.nullable(),
});
const summary = z.object({
  id,
  category,
  order_id: id.nullable(),
  retail_id: id.nullable(),
  retail: retail.nullable(),
  created_ms: stamp,
  updated_ms: stamp,
  state: z.enum(["open", "claimed", "waiting", "resolved"]),
});
const staff = summary.extend({
  user_id: id,
  nickname: z.string(),
  mine: z.boolean(),
  claim_until_ms: stamp.nullable(),
});
const detail = {
  messages: z.array(
    z.object({
      id,
      author: z.enum(["member", "support"]),
      body: z.string(),
      created_ms: stamp,
    }),
  ),
  order: z
    .object({
      id,
      state: z.string(),
      amount_minor: stamp,
      currency: z.literal("USD"),
      pet: id,
      job_state: z.string().nullable(),
      cause: z.string().nullable(),
      served_ms: stamp.nullable(),
      receipt_id: id.nullable(),
    })
    .nullable(),
  refunds: z.array(
    z.object({
      id,
      state: z.string(),
      amount_minor: stamp,
      created_ms: stamp,
      reviewed_ms: stamp.nullable(),
    }),
  ),
};
export function ticketRoutes(route: typeof import("./registry").route) {
  const A = "/api/v1/me/tickets",
    D = "/admin/v1/tickets",
    roles = ["support"],
    page = { next_cursor: z.string().nullable() };
  return {
    helpContact: route(
      "get",
      "/api/v1/public/help",
      "public",
      nil,
      z.object({ address: z.string(), enabled: z.boolean() }),
    ),
    myTickets: route(
      "get",
      A,
      "member",
      nil,
      z.object({ items: z.array(summary), ...page }),
    ),
    createTicket: route(
      "post",
      A,
      "member",
      z.union([
        z.strictObject({ request_id, category, order_id: id.optional(), body }),
        z.strictObject({
          request_id,
          category: z.literal("order"),
          retail_id: id,
          body,
        }),
      ]),
      summary,
    ),
    ticketDetail: route(
      "get",
      A + "/{id}",
      "member",
      nil,
      summary.extend(detail),
    ),
    ticketReply: route(
      "post",
      A + "/{id}/messages",
      "member",
      z.strictObject({ request_id, body }),
      summary.extend(detail),
    ),
    ticketDesk: route(
      "get",
      D,
      "staff",
      nil,
      z.object({ items: z.array(staff), ...page }),
      roles,
    ),
    staffTicket: route(
      "get",
      D + "/{id}",
      "staff",
      nil,
      staff.extend(detail),
      roles,
    ),
    claimTicket: route(
      "post",
      D + "/{id}/claim",
      "staff",
      nil,
      staff.extend(detail),
      roles,
    ),
    handleTicket: route(
      "post",
      D + "/{id}/action",
      "staff",
      z.union([
        z.strictObject({
          action: z.enum(["reply", "resolve"]),
          body,
          request_id,
        }),
        z.strictObject({ action: z.literal("release"), request_id }),
      ]),
      staff.extend(detail),
      roles,
    ),
  };
}
