import { z } from "zod";

const text = z.string();
const optionalNumber = z.number().nullable();
const count = z.int().nonnegative();
const at = z.number();
const time = text.regex(/^(?:0[6-9]|1\d|2[0-1]):[0-5]\d$|^22:00$/);
export const keeperSchedule = z.strictObject({
  lightOn: time,
  lightOff: time,
  mealAt: time,
  oxygenAt: time.default("06:00"),
  note: text.trim().max(180),
});
// Keep the model draft and legacy editor on the basic, non-feeding schema.
const smart = z.strictObject({
  baskOn: time,
  baskOff: time,
  weekdays: z.array(z.int().min(1).max(7)).min(1).max(7),
  extraTimes: z.array(time).max(3),
  feed: z.boolean(),
  // Missing on the first version of a combined plan, which always controlled
  // all three outlets. Keep the distinction when reading existing consents.
  devices: z
    .strictObject({
      light: z.boolean(),
      bask: z.boolean(),
      oxygen: z.boolean(),
    })
    .optional(),
});
export const storedSchedule = keeperSchedule.extend({
  smart: smart.optional(),
});
const painted = z.object({
  canEdit: z.boolean(),
  token: text,
  recommended: keeperSchedule.extend({ smart }),
  lightReason: text,
  baskReason: text,
  oxygenReason: text,
  feedReason: text,
  hold: z.boolean(),
  baskReady: z.boolean(),
  feeder: z
    .object({
      revision: count,
      ready: z.boolean(),
      linked: z.boolean(),
      active: z.boolean(),
      automatic: z.boolean(),
      remote: z.boolean().optional(),
      dailyLimit: count,
      minGapMinutes: count,
      seconds: optionalNumber,
      times: z.array(text),
      weekdays: z.array(count),
      reason: text,
    })
    .nullable(),
});
export const keeperAssessment = z.object({
  at,
  model: text,
  health: text,
  mood: text,
  confidence: text,
  evidence: z.array(text),
  advice: text,
  origin: text,
  habits: text,
  reason: text,
  hasImage: z.boolean(),
  recommendation: keeperSchedule,
});
export type KeeperAssessment = z.infer<typeof keeperAssessment>;
const edit = { revision: count };
const change = { ...edit, approvalToken: text.length(64).optional() };
const pending = storedSchedule.extend({
  id: text,
  at,
  approved: count,
  required: count,
  canApprove: z.boolean(),
  canWithdraw: z.boolean(),
  automatic: z.boolean(),
  reason: text,
});
export const keeperPlanEdit = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("smart"),
    ...edit,
    ...keeperSchedule.shape,
    smart,
    start: z.boolean(),
    confirmed: z.boolean(),
    smartToken: text.length(64),
    approvalToken: text.length(64),
  }),
  z.strictObject({
    action: z.literal("save"),
    ...change,
    assessmentAt: z.int().nonnegative().optional(),
    ...keeperSchedule.shape,
  }),
  z.strictObject({
    action: z.literal("enable"),
    approvalToken: text.length(64),
    ...edit,
  }),
  z.strictObject({ action: z.literal("pause"), ...edit }),
  z.strictObject({ action: z.literal("reset"), ...change }),
  z.strictObject({
    action: z.enum(["approve", "reject", "withdraw"]),
    smartToken: text.length(64).optional(),
    modesConfirmed: z.boolean().optional(),
    ...edit,
    id: z.uuid(),
  }),
  z.strictObject({
    action: z.literal("suggest"),
    ...edit,
    note: text.trim().min(1).max(180),
  }),
  z.strictObject({ action: z.literal("resolve"), ...edit, id: z.uuid() }),
]);
export const keeperPlan = z.object({
  kit: text,
  approvalToken: text,
  unit: text,
  species: text,
  age: text,
  revision: count,
  enabled: z.boolean(),
  canEdit: z.boolean(),
  canEnable: z.boolean(),
  canSuggest: z.boolean(),
  online: z.boolean(),
  ready: z.boolean(),
  hasPump: z.boolean(),
  observedAt: optionalNumber,
  outlets: z.array(
    z.object({ outlet: count, label: text, on: z.boolean().nullable() }),
  ),
  requiresConsent: z.boolean(),
  canReview: z.boolean(),
  canAssess: z.boolean(),
  assessment: keeperAssessment.nullable(),
  assessmentCurrent: z.boolean(),
  pending: pending.nullable(),
  reason: text,
  basis: z.array(text),
  ...storedSchedule.shape,
  painted: painted.optional(),
  tasks: z.array(
    z.object({ time: text, title: text, detail: text, mode: text }),
  ),
  history: z.array(
    z.object({ id: text, at, title: text, result: text, detail: text }),
  ),
  suggestions: z.array(z.object({ id: text, at, note: text })),
});
const person = z.object({
  name: text,
  member: text.nullable(),
  grams: optionalNumber,
  massAt: optionalNumber,
  firstGrams: optionalNumber,
  cm: optionalNumber,
  lengthAt: optionalNumber,
  firstCm: optionalNumber,
  trait: text.nullable(),
  traitAt: optionalNumber,
  meal: text.nullable(),
  mealAt: optionalNumber,
  meals: count,
  eaten: count,
  refused: count,
  masses: count,
  lengths: count,
});
const archive = z.object({
  name: text,
  species: text,
  age: text.nullable(),
  people: z.array(person),
  count,
  since: optionalNumber,
  telemetry: count,
  reels: count,
  videos: count,
  reviews: count,
  plans: count,
  executions: count,
  waterC: optionalNumber,
  waterAt: optionalNumber,
});
const view = z.object({
  plan: keeperPlan.nullable(),
  archive: archive.nullable(),
});
export const growthQuery = z.strictObject({
  pet: text.min(1).max(60).optional(),
  before: text.min(1).max(120).optional(),
  member: text.min(1).max(30).optional(),
});
const entries = z.array(
  z.object({
    id: text,
    kind: text,
    at,
    member: text.nullable(),
    title: text,
    detail: text,
    grams: optionalNumber,
    cm: optionalNumber,
  }),
);
const growth = z.object({
  pets: z.array(z.object({ id: text, name: text })),
  pet: text.nullable(),
  archive: archive.nullable(),
  entries,
  series: entries,
  next: text.nullable(),
});
export type KeeperGrowthView = z.infer<typeof growth>;
export type KeeperPlanView = z.infer<typeof view>;
export type KeeperPlanEdit = z.infer<typeof keeperPlanEdit>;
export type KeeperSchedule = z.infer<typeof storedSchedule>;
export function keeperPlanRoutes(route: typeof import("./registry").route) {
  const path = "/admin/v1/units/{id}/keeper-plan";
  return {
    keeperPetGrowth: route(
      "post",
      "/admin/v1/mobile-trial/{id}/keeper-growth",
      "staff",
      growthQuery,
      growth,
    ),
    keeperGrowth: route(
      "post",
      "/admin/v1/units/{id}/keeper-growth",
      "staff",
      growthQuery,
      growth,
    ),
    keeperPlanAssess: route(
      "post",
      path + "/assess",
      "staff",
      z.strictObject(edit),
      view,
    ),
    keeperPlanRead: route("get", path, "staff", z.strictObject({}), view),
    keeperPlanEdit: route("post", path, "staff", keeperPlanEdit, view),
  };
}
