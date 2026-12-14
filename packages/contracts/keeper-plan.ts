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
  note: text.trim().max(180),
});
const edit = { revision: count };
export const keeperPlanEdit = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    ...edit,
    ...keeperSchedule.shape,
  }),
  z.strictObject({
    action: z.literal("enable"),
    approvalToken: text.length(64),
    ...edit,
  }),
  z.strictObject({ action: z.enum(["pause", "reset"]), ...edit }),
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
  reason: text,
  basis: z.array(text),
  ...keeperSchedule.shape,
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
export type KeeperSchedule = z.infer<typeof keeperSchedule>;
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
    keeperPlanRead: route("get", path, "staff", z.strictObject({}), view),
    keeperPlanEdit: route("post", path, "staff", keeperPlanEdit, view),
  };
}
