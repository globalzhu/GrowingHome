import { z } from "zod";

const flag = z.boolean();
const version = z.int().nonnegative();
const boot = z.string().regex(/^[0-9a-f]{16}$/);
const asset = z.string().trim().min(1).max(100);
const seconds = z.int().min(3).max(120);
const phase = z.enum([
  "locked",
  "idle",
  "drain",
  "settle",
  "fill",
  "done",
  "fault",
]);

export const waterState = z.strictObject({
  boot,
  seq: z.int().min(1).max(0xffffffff),
  phase,
  run: z.uuid().nullable(),
  fault: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,47}$/)
    .nullable(),
  lowWet: flag,
  highWet: flag,
  tankHigh: flag,
  freshLow: flag,
  wasteHigh: flag,
  leak1: flag,
  leak2: flag,
  drain: flag,
  fill: flag,
  ready: flag,
  elapsedMs: z.int().min(0).max(0x7fffffff),
  airC: z.number().min(-40).max(125).optional(),
  humidity: z.number().min(0).max(100).optional(),
});
export const waterReport = z.strictObject({
  at: version,
  enabled: flag,
  state: waterState,
});
export const waterSettings = z.strictObject({
  commissioned: flag,
  drainSec: seconds,
  fillSec: seconds,
  scheduled: flag,
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  days: z.int().min(1).max(30),
});
const run = z.object({
  id: z.uuid(),
  source: z.enum(["manual", "schedule"]),
  status: z.enum([
    "queued",
    "sent",
    "running",
    "done",
    "stopped",
    "fault",
    "unknown",
    "skipped",
    "cancelled",
  ]),
  at: version,
  updated: version,
  reason: z.string().nullable(),
  elapsedMs: version,
});
const desk = z.object({
  assets: z.array(asset),
  unit: z
    .object({
      asset,
      revision: version,
      observed: version,
      online: flag,
      installed: flag,
      enabled: flag,
      canStart: flag,
      stopPending: flag,
      state: waterState.nullable(),
      water: z.array(z.object({ asset, at: version, celsius: z.number() })),
      settings: waterSettings,
      nextAt: version.nullable(),
      history: z.array(run),
    })
    .nullable(),
});
export type WaterDesk = z.infer<typeof desk>;
export type WaterSettings = z.infer<typeof waterSettings>;
export type WaterState = z.infer<typeof waterState>;
export type WaterRun = z.infer<typeof run>;

export function waterRoutes(route: typeof import("./registry").route) {
  const base = "/admin/v1/water-change/{id}";
  const ok = z.object({ ok: z.literal(true) });
  return {
    unitWaterRead: route("get", base, "staff", z.strictObject({}), desk),
    unitWaterPair: route(
      "post",
      base + "/pair",
      "staff",
      z.strictObject({ asset, revision: version }),
      z.object({ key: z.string(), endpoint: z.string(), revision: version }),
    ),
    unitWaterUnpair: route(
      "post",
      base + "/unpair",
      "staff",
      z.strictObject({ revision: version, confirmed: z.literal(true) }),
      ok,
    ),
    unitWaterSave: route(
      "post",
      base + "/settings",
      "staff",
      z.strictObject({ revision: version, settings: waterSettings }),
      ok,
    ),
    unitWaterStart: route(
      "post",
      base + "/start",
      "staff",
      z.strictObject({ revision: version, request: z.uuid(), boot }),
      ok,
    ),
    unitWaterStop: route(
      "post",
      base + "/stop",
      "staff",
      z.strictObject({}),
      ok,
    ),
  };
}
