import { z } from "zod";

const stamp = z.number().int().nonnegative();
const kind = z.enum(["weight", "vaccine", "deworming", "visit", "medication"]);
const grams = z.number().int().min(1).max(1000000);
const text = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((s) => !s.includes("\0"));
const id = text(180);
const revision = z.number().int().positive();
const reason = text(300);
// Public copy is localized from a closed vocabulary. No free-form chart text
// can be copied into the anonymous resident profile.
const summary = z.enum(["recorded", "completed", "follow_up"]);
export const publicHealthItem = z.strictObject({
  kind,
  day: z.iso.date(),
  grams: grams.nullable(),
  public_summary: summary,
});
const entry = z.strictObject({
  id,
  pet: id,
  kind,
  at_ms: stamp,
  grams: grams.nullable(),
  note: z.string(),
  public_summary: summary.nullable(),
  visibility: z.enum(["private", "members", "public"]),
  version: revision,
  reason: z.string().nullable(),
  state: z.enum(["active", "withdrawn"]),
  source: z.enum(["vet", "checkup", "milestone"]),
  recorded_by: z.string(),
  recorded_ms: stamp,
});
const form = {
  request_id: z.uuid(),
  kind,
  at_ms: stamp,
  grams: grams.optional(),
  note: text(1500),
  public_summary: summary.nullable(),
};
const save = z
  .union([
    z.strictObject(form),
    z.strictObject({ ...form, record_id: id, version: revision, reason }),
  ])
  .refine((b) => (b.kind === "weight") === (b.grams !== undefined));
export function healthRoutes(route: typeof import("./registry").route) {
  const records = "/admin/v1/pets/{id}/health-records",
    single = "/admin/v1/health-records/{id}",
    empty = z.strictObject({}),
    roles = ["vet"];
  return {
    vetRecords: route(
      "get",
      records,
      "staff",
      empty,
      z.object({
        items: z.array(entry),
        next_cursor: z.string().nullable(),
        as_of_ms: stamp,
      }),
      roles,
    ),
    vetHistory: route(
      "get",
      single + "/history",
      "staff",
      empty,
      z.object({ items: z.array(entry) }),
      roles,
    ),
    saveVetRecord: route("post", records, "staff", save, entry, roles),
    withdrawVetRecord: route(
      "post",
      single + "/withdraw",
      "staff",
      z.strictObject({ request_id: z.uuid(), version: revision, reason }),
      entry,
      roles,
    ),
  };
}
