import { z } from "zod";
const natural = z.number().int().nonnegative(),
  positive = z.number().int().positive(),
  id = z.string().min(1),
  grams = positive.max(1000000).nullable();
const policy = z.strictObject({
  snacks: natural.max(5),
  cooldown_seconds: positive.max(86400),
  quiet_start: natural.max(23),
  quiet_end: natural.max(23),
  play_daily_seconds: natural.max(1200),
  play_seat_seconds: positive.max(60),
  play_cooldown_seconds: positive.max(86400),
  voice_per_hour: natural.max(6),
  voice_volume_percent: positive.max(25),
  allow_meal: z.boolean(),
  allow_snack: z.boolean(),
  weight_min_g: grams,
  weight_max_g: grams,
});
const usage = z.strictObject({
  snacks: natural,
  limit: natural,
  meals: natural,
  play_seconds: natural,
  voice_hour: natural,
});
export const publicWelfare = z.strictObject({
  waiting_for_pet: z.boolean(),
  usage,
  play_daily_seconds: natural,
  voice_per_hour: natural,
  quiet_start: natural,
  quiet_end: natural,
  allow_meal: z.boolean(),
  allow_snack: z.boolean(),
  public_note: z.string(),
  return_ms: natural.nullable(),
  ledger: z.array(
    z.strictObject({
      kind: z.enum(["snack", "meal"]),
      served_ms: natural,
      grams: natural.nullable(),
    }),
  ),
});
const record = z.strictObject({
  id,
  name: id,
  species: id,
  health: id,
  version: positive,
  return_ms: natural.nullable(),
  public_note: z.string(),
  maintenance: z.boolean(),
  policy,
  usage,
  weight_g: grams,
  weight_alert: z.boolean(),
  gateway_pending: z.boolean(),
  pending: z.strictObject({ paid: natural, pending: natural }),
  decisions: z.array(
    z.strictObject({
      ts: natural,
      action: id,
      reason: id,
      slot: id.nullable(),
    }),
  ),
});
export function welfareRoutes(route: typeof import("./registry").route) {
  const D = "/admin/v1/welfare",
    roles = ["vet"],
    nil = z.strictObject({});
  return {
    welfareDesk: route(
      "get",
      D,
      "staff",
      nil,
      z.object({ items: z.array(record) }),
      roles,
    ),
    saveWelfare: route(
      "put",
      D + "/{id}",
      "staff",
      z.strictObject({ version: positive, policy }),
      record,
      roles,
    ),
    setResidence: route(
      "put",
      D + "/{id}/status",
      "staff",
      z.strictObject({
        version: positive,
        health: z.enum(["active", "resting", "away"]),
        public_note: z.string().trim().max(120),
        return_ms: natural.nullable(),
      }),
      record,
      roles,
    ),
    weightAlerts: route(
      "get",
      D + "/alerts",
      "staff",
      nil,
      z.object({ open: natural }),
      roles,
    ),
    petProducts: route(
      "get",
      "/api/v1/pets/{id}/products",
      "public",
      nil,
      z.object({
        day: z.iso.date(),
        items: z.array(
          z.object({
            id,
            kind: z.enum(["meal", "snack"]),
            due_at: z.iso.datetime(),
            product_id: id.nullable(),
            product_name: z.string().nullable(),
            grams: positive,
            preparation: z.enum(["automatic", "wet", "fresh"]),
            capacity: positive,
            status: z.enum([
              "available",
              "full",
              "closed",
              "served",
              "unavailable",
            ]),
            amount_minor: natural,
            currency: z.literal("USD"),
            remaining: natural,
          }),
        ),
      }),
    ),
  };
}
