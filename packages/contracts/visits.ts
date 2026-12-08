import { z } from "zod";
import { paymentBody } from "./payment-confirmation";
const empty = z.strictObject({}),
  id = z.string().min(1).max(180),
  stamp = z.number().int().nonnegative();
const name = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .regex(/^[^\u0000-\u001F\u007F]+$/u);
const capacity = z.number().int().min(1).max(100),
  price = z.number().int().min(0).max(100000);
const slot = z.strictObject({
  id,
  site_id: id,
  site_name: z.string(),
  guide: z.string(),
  starts_ms: stamp,
  ends_ms: stamp,
  public_ms: stamp,
  capacity,
  remaining: stamp,
  price_minor: price,
  cancelled: z.boolean(),
  priority_only: z.boolean(),
  bookable: z.boolean(),
});
const ticket = z.strictObject({
  id,
  slot,
  state: z.enum(["approved", "declined", "completed", "expired"]),
  booked_ms: stamp,
  redeemed_ms: stamp.nullable(),
  cancelled_ms: stamp.nullable(),
  code: z
    .string()
    .regex(/^[0-9A-Z]{10}$/)
    .nullable(),
  can_cancel: z.boolean(),
  refunded_minor: stamp,
});
const adminTicket = ticket.extend({ code: z.null() });
export function visitRoutes(route: typeof import("./registry").route) {
  const base = "/api/v1/visits",
    staff = "/admin/v1/visits/slots",
    desk = ["operations", "keeper"],
    manage = ["operations"],
    enabled = z.boolean();
  return {
    visitSlots: route(
      "get",
      base + "/slots",
      "session",
      empty,
      z.strictObject({
        enabled,
        guardian: z.boolean(),
        keeper_priority: z.boolean(),
        items: z.array(slot),
      }),
    ),
    myVisits: route(
      "get",
      base + "/bookings",
      "member",
      empty,
      z.strictObject({ enabled, items: z.array(ticket) }),
    ),
    bookVisit: route(
      "post",
      base + "/bookings",
      "member",
      paymentBody.extend({
        slot_id: id,
        expected_price: price,
        request_id: z.uuid(),
        rules_accepted: z.literal(true),
      }),
      ticket,
    ),
    cancelVisit: route(
      "post",
      base + "/bookings/{id}/cancel",
      "member",
      empty,
      ticket,
    ),
    visitDesk: route(
      "get",
      staff,
      "staff",
      empty,
      z.strictObject({ enabled, as_of_ms: stamp, items: z.array(slot) }),
      desk,
    ),
    createVisit: route(
      "post",
      staff,
      "staff",
      z.strictObject({
        starts_at: z.iso.datetime(),
        capacity,
        site_id: z.string().regex(/^[a-z0-9-]{1,40}$/),
        site_name: name(80),
        guide: name(240),
        duration_minutes: z.number().int().min(30).max(240),
        public_at: z.iso.datetime(),
        price_minor: price,
        request_id: z.uuid(),
      }),
      slot,
      manage,
    ),
    visitRoster: route(
      "get",
      staff + "/{id}/roster",
      "staff",
      empty,
      z.strictObject({
        enabled,
        as_of_ms: stamp,
        slot,
        items: z.array(adminTicket),
      }),
      desk,
    ),
    cancelVisitSlot: route(
      "post",
      staff + "/{id}/cancel",
      "staff",
      z.strictObject({ confirm: z.literal(true) }),
      slot,
      manage,
    ),
    redeemVisit: route(
      "post",
      staff + "/{id}/redeem",
      "staff",
      z.strictObject({
        code: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z0-9]{10}$/),
        hygiene: z.literal(true),
        briefed: z.literal(true),
      }),
      adminTicket,
      desk,
    ),
  };
}
