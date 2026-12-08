import { z } from "zod";

const base = "/admin/v1/aquatic-care";
const ok = z.object({ ok: z.literal(true) });
const text = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^<>\p{Cc}]+$/u);
const revision = z.number().int().positive();
const common = {
  revision,
  species: text,
  stage: z.enum(["hatchling", "juvenile", "subadult", "adult"]),
  quantity: revision,
  device_id: text,
  device_revision: revision,
  gateway_version: revision,
  calibration: text.min(3),
  calibrated: z.literal(true),
  request_id: z.uuid(),
};
const temp = z.number().min(-100).max(150).optional();
const quality = z.number().nonnegative().max(1_000_000).optional();
const observed = {
  revision,
  request_id: z.uuid(),
  source: text.min(3),
  observed_ms: z.number().int().nonnegative(),
  water_a_c: temp,
  water_b_c: temp,
  water_level: z.enum(["ok", "low", "unknown"]),
  leak: z.enum(["clear", "detected", "unknown"]),
  sensor_fault: z.boolean(),
};
export function aquaticCareRoutes(route: typeof import("./registry").route) {
  return {
    aquaticCareDesk: route(
      "get",
      base,
      "staff",
      z.strictObject({}),
      z.object({ items: z.array(z.record(z.string(), z.unknown())) }),
      ["vet", "keeper", "operations"],
    ),
    approveAquaticCare: route(
      "post",
      base + "/{id}/approve",
      "staff",
      z.discriminatedUnion("kind", [
        z.strictObject({
          ...common,
          kind: z.literal("turtle"),
          binding_id: text,
        }),
        z.strictObject({
          ...common,
          kind: z.literal("fish"),
          amount_mg: z.number().int().positive().max(2147483647),
          time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        }),
      ]),
      ok,
      ["vet"],
    ),
    recordAquaticObservation: route(
      "post",
      base + "/{id}/observations",
      "staff",
      z.discriminatedUnion("kind", [
        z.strictObject({
          ...observed,
          kind: z.literal("fish"),
          flow: z.enum(["verified", "stopped", "unknown"]),
          ammonia_mg_l: quality,
          nitrite_mg_l: quality,
          tds_mg_l: quality,
        }),
        z.strictObject({
          ...observed,
          kind: z.literal("turtle"),
          air_c: temp,
          humidity_percent: z.number().min(0).max(100).optional(),
          basking_ir_c: temp,
          uv_index: quality,
        }),
      ]),
      ok,
      ["vet", "keeper"],
    ),
    revokeAquaticCare: route(
      "post",
      base + "/{id}/revoke",
      "staff",
      z.strictObject({ authorization_id: z.uuid(), reason: text.min(3) }),
      ok,
      ["vet", "keeper"],
    ),
  };
}
