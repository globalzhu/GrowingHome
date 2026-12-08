import { z } from "zod";
import { paymentBody } from "./payment-confirmation";
const empty = z.strictObject({}),
  ok = z.strictObject({ ok: z.literal(true) }),
  id = z.string().min(1).max(180),
  yes = z.literal(true),
  bool = z.boolean(),
  n = z.number().int().nonnegative(),
  amount = n.max(1000000),
  text = (limit: number) =>
    z
      .string()
      .trim()
      .min(1)
      .max(limit)
      .regex(/^[^\u0000-\u001F\u007F]+$/u);
const questionnaire = z.strictObject({
  home: z.enum(["house", "apartment", "other"]),
  other_pets: bool,
  children: bool,
  secure: yes,
  separate: yes,
  supervision: yes,
});
const fees = z.strictObject({
  transport_minor: amount,
  insurance_minor: amount,
  food_minor: amount,
  deposit_minor: amount,
  total_minor: amount,
});
const policy = z.strictObject({
  enabled: bool,
  simulation: bool,
  as_of_ms: n,
  agreement_version: id,
  one_night: fees,
  two_nights: fees,
});
const dogCat = z.strictObject({
  id,
  name: z.string(),
  species: z.string(),
  health: z.string(),
  approved: bool,
  monthly_limit: n,
  adult: bool,
  stable: bool,
  individual: bool,
});
const collar = z.enum(["online", "offline", "unknown"]);
const record = z.strictObject({
  id,
  pet: id,
  name: z.string(),
  state: z.enum([
    "submitted",
    "approved",
    "ready",
    "away",
    "returned",
    "completed",
    "declined",
  ]),
  created_ms: n,
  starts_ms: n.nullable(),
  ends_ms: n.nullable(),
  departure_ms: n.nullable(),
  returned_ms: n.nullable(),
  reviewed_ms: n.nullable(),
  nights: n,
  fees,
  paid_minor: amount,
  refunded_minor: amount,
  agreement_version: z.string(),
  accepted_ms: n.nullable(),
  questionnaire: questionnaire.nullable(),
  household: bool,
  video: bool,
  accident: bool,
  liability: bool,
  reason: z.string().nullable(),
  hotline: z.string().nullable(),
  collar,
  collar_ms: n.nullable(),
  overdue: bool,
  missing_checkin: bool,
  checkin_due_ms: n.nullable(),
  can_checkin: bool,
  can_pay: bool,
  can_cancel: bool,
  can_depart: bool,
  legacy: bool,
  checkins: z.array(
    z.strictObject({
      id,
      day: z.iso.date(),
      created_ms: n,
      body: z.string(),
      has_photo: bool,
    }),
  ),
});
const app = z.strictObject({
  pet: id,
  start_day: z.iso.date(),
  nights: z.union([z.literal(1), z.literal(2)]),
  agreement: yes,
  agreement_version: id,
  expected_total: amount,
  request_id: z.uuid(),
  questionnaire,
  address: text(200),
  phone: text(32),
});
const scene = z.strictObject({ image: z.string() });
const check = z.strictObject({
  request_id: z.uuid(),
  body: z.string().trim().min(1).max(600),
  photo_base64: z.string().min(1).max(2800000),
});
const settings = z.strictObject({
  enabled: bool,
  agreement: bool,
  transport: bool,
  accident: bool,
  liability: bool,
  rabbit_cases: bool,
  hotline: z
    .string()
    .trim()
    .max(48)
    .regex(/^[^\u0000-\u001F\u007F]*$/u),
});
export function stayRoutes(route: typeof import("./registry").route) {
  const base = "/api/v1/sleepovers",
    list = base + "/applications",
    desk = "/admin/v1/sleepovers",
    ops = ["operations"],
    field = ["operations", "keeper"],
    team = ["operations", "keeper", "vet"];
  return {
    stayStatus: route(
      "get",
      base + "/status",
      "member",
      empty,
      policy.extend({
        identity_checked: bool,
        items: z.array(
          z.strictObject({
            pet: id,
            name: z.string(),
            species: z.string(),
            eligible: bool,
            reason: z.string().nullable(),
            eligible_ms: n,
            points: n,
            monthly_limit: n,
          }),
        ),
      }),
    ),
    myStays: route(
      "get",
      list,
      "member",
      empty,
      z.strictObject({ items: z.array(record) }),
    ),
    applyStay: route("post", list, "member", app, record),
    getStay: route("get", list + "/{id}", "member", empty, record),
    cancelStay: route("post", list + "/{id}/cancel", "member", empty, record),
    payStay: route(
      "post",
      list + "/{id}/pay",
      "member",
      paymentBody.extend({ expected_total: amount }),
      record,
    ),
    checkin: route("post", base + "/{id}/checkins", "member", check, record),
    stayPhoto: route(
      "get",
      base + "/checkins/{id}/photo",
      "member",
      empty,
      scene,
    ),
    stayDesk: route(
      "get",
      desk,
      "staff",
      empty,
      policy.extend({
        access: settings.nullable(),
        pets: z.array(dogCat),
        items: z.array(record),
      }),
      team,
    ),
    stayAccess: route("put", desk + "/access", "staff", settings, ok),
    vetStay: route(
      "put",
      "/admin/v1/pets/{id}/stay-clearance",
      "staff",
      z.strictObject({
        approved: bool,
        adult: bool,
        stable: bool,
        individual: bool,
        monthly_limit: z.number().int().min(0).max(2),
      }),
      ok,
      ["vet"],
    ),
    identityCheck: route(
      "put",
      "/admin/v1/users/{id}/identity-check",
      "staff",
      z.strictObject({ verified: bool }),
      ok,
      ops,
    ),
    reviewStay: route(
      "post",
      desk + "/{id}/review",
      "staff",
      z.discriminatedUnion("decision", [
        z.strictObject({
          decision: z.literal("approved"),
          household: yes,
          video: yes,
          accident_policy: text(80),
          liability_policy: text(80),
        }),
        z.strictObject({ decision: z.literal("declined"), reason: text(200) }),
      ]),
      record,
      ops,
    ),
    stayContact: route(
      "get",
      desk + "/{id}/contact",
      "staff",
      empty,
      z.strictObject({ address: z.string(), phone: z.string() }),
      field,
    ),
    handoffStay: route(
      "post",
      desk + "/{id}/handoff",
      "staff",
      z.discriminatedUnion("state", [
        z.strictObject({
          state: z.literal("away"),
          home_visit: yes,
          verified: yes,
          collar_online: yes,
        }),
        z.strictObject({
          state: z.literal("returned"),
          home_visit: yes,
          verified: yes,
        }),
        z.strictObject({ state: z.literal("completed"), welfare_checked: yes }),
      ]),
      record,
      field,
    ),
    stayCollar: route(
      "put",
      desk + "/{id}/collar",
      "staff",
      z.strictObject({ collar: z.enum(["online", "offline"]) }),
      ok,
      field,
    ),
    staffStayPhoto: route(
      "get",
      desk + "/checkins/{id}/photo",
      "staff",
      empty,
      scene,
      team,
    ),
  };
}
