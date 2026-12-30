import { z } from "zod";

export const outletNumber = z.int().min(1).max(4);
export const setOutlet = z.strictObject({
  request: z.uuid(),
  outlet: outletNumber,
  on: z.boolean(),
  expected: z.boolean(),
});
const assets = z.tuple([
  z.string().min(1),
  z.string().min(1),
  z.string().min(1),
]);
const receipt = z.object({ id: z.uuid(), status: z.string() });
const device = z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/);
const asset = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);
const reading = z.strictObject({
  asset,
  at: z.int().positive(),
  on: z.boolean(),
});
const seconds = z.int().min(1).max(30);
const revision = z.int().nonnegative();
const timing = z.strictObject({
  onAt: z.int().positive().nullable(),
  offAt: z.int().positive().nullable(),
  durationMs: z.int().nonnegative().nullable(),
});
export const feederHistoryEntry = timing.extend({
  id: z.string(),
  targetMs: z.union([z.literal(500), z.literal(1000)]).nullable(),
  source: z.enum(["manual", "automatic"]),
  requestedAt: z.int().nonnegative(),
  sentAt: z.int().nonnegative(),
  status: z.enum(["sent", "off", "unknown", "blocked"]),
});
export const feederSample = z.union([
  reading,
  reading.extend({
    v: z.literal(2),
    pulse: seconds.nullable(),
    halfSecond: z.boolean().optional(),
    receipt: z
      .strictObject({
        id: z.uuid(),
        status: z.enum(["off", "unknown", "blocked"]),
        // Diagnostic data must never invalidate a command receipt.
        timing: timing.optional().catch(undefined),
      })
      .optional(),
  }),
]);
export const feederPlan = z.strictObject({
  seconds: z.union([z.literal(0.5), z.literal(1)]),
  dailyLimit: z.int().min(1).max(12),
  minGapMinutes: z.int().min(0).max(1440),
  weekdays: z.array(z.int().min(1).max(7)).min(1).max(7),
  times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).max(12),
  automatic: z.boolean(),
  remote: z.boolean(),
  // Accepted for previously saved plans. Timers always have their own quota.
  reserveAutomatic: z.boolean().optional(),
});
export const feederControl = z.object({
  revision,
  linked: z.boolean(),
  active: z.boolean(),
  pulse: seconds.nullable(),
  halfSecond: z.boolean(),
  plan: feederPlan.nullable(),
  usedCount: z.int().nonnegative(),
  manualUsed: z.int().nonnegative(),
  manualLimit: z.int().nonnegative().nullable(),
  manualIndependent: z.boolean(),
  canSetAutomatic: z.boolean(),
  automaticReason: z.string().nullable(),
  canFeed: z.boolean(),
  reason: z.string(),
  pending: z.boolean(),
  review: z.boolean(),
  latest: z.string().nullable(),
});
// Swift encodes UUIDs in uppercase. The edge journal and command IDs use
// the canonical lowercase spelling for both mobile and admin requests.
const request = { request: z.uuid().toLowerCase(), revision };
export const feederAction = z.union([
  z.strictObject({
    ...request,
    kind: z.literal("save"),
    plan: feederPlan,
    confirmed: z.boolean(),
  }),
  z.strictObject({
    ...request,
    kind: z.enum(["feed", "stop", "autoOn", "autoOff", "pause", "review"]),
  }),
]);
export const memberFeederAction = z.strictObject({
  ...request,
  kit: z.uuid(),
  kind: z.enum(["feed", "stop", "autoOn", "autoOff"]),
});
export const feederStatus = z.object({
  asset,
  observed: z.int().nonnegative(),
  on: z.boolean().nullable(),
  control: feederControl,
  history: z.array(feederHistoryEntry).max(30),
});
export const outletStatus = z.object({
  kit: z.string(),
  name: z.string(),
  adopter: z.string().nullable(),
  observed: z.number(),
  outlets: z.array(
    z.object({
      outlet: outletNumber,
      label: z.string(),
      on: z.boolean().nullable(),
      canStart: z.boolean(),
    }),
  ),
  latest: receipt.nullable(),
});
export function powerRoutes(route: typeof import("./registry").route) {
  const base = "/admin/v1/unit-power/{id}";
  return {
    unitPowerRead: route(
      "get",
      base,
      "staff",
      z.strictObject({}),
      z.object({
        unit: outletStatus.nullable(),
        feeder: feederStatus.nullable(),
      }),
    ),
    unitPowerFeederPair: route(
      "post",
      base + "/feeder/pair",
      "staff",
      z.strictObject({ asset, device }),
      z.object({ key: z.string() }),
    ),
    unitPowerFeederAction: route(
      "post",
      base + "/feeder/action",
      "staff",
      feederAction,
      z.strictObject({ ok: z.literal(true) }),
    ),
    unitPowerSet: route("post", base + "/switch", "staff", setOutlet, receipt),
    unitPowerPair: route(
      "post",
      base + "/pair",
      "staff",
      z.strictObject({
        strip: z.string().min(1),
        device,
        assets,
        baskingAsset: asset.optional(),
      }),
      z.object({ key: z.string() }),
    ),
    unitPowerAdopt: route(
      "post",
      base + "/adopter",
      "staff",
      z.strictObject({
        previous: z.uuid().nullable(),
        adopter: z.uuid().nullable(),
      }),
      z.object({ ok: z.boolean() }),
    ),
  };
}
