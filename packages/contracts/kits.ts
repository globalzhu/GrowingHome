import { z } from "zod";
const id = z.uuid(),
  text = z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\u0000-\u001f]+$/),
  size = z.number().positive().max(100000),
  n = z.number().int().min(1).max(500);
export const unit = z.strictObject({
  name: text,
  species: text,
  age: text,
  count: n,
  container: text,
  length: size,
  width: size,
  height: size,
  purpose: z.enum(["bench", "living", "occupied"]),
  habitat: z.enum(["auto", "water", "aquatic", "dry", "fish", "other"]),
});
const part = z.strictObject({
  asset: text,
  role: z.enum(["use", "spare", "tool"]),
});
const need = z.strictObject({
  plan: z.string().regex(/^GH-\d{3}$/),
  qty: n,
  why: text,
});
const request = {
  request_id: id,
  id,
  revision: z.number().int().nonnegative(),
};
export const kitCommand = z.discriminatedUnion("kind", [
  z.strictObject({ ...request, kind: z.literal("generate"), unit }),
  z.strictObject({
    ...request,
    kind: z.literal("revise"),
    parts: z.array(part).max(500),
    needs: z.array(need).max(80),
    pending: z.array(id).max(100),
  }),
  z.strictObject({ ...request, kind: z.literal("issue") }),
  z.strictObject({
    ...request,
    kind: z.literal("receive"),
    order: id,
    model: text,
    paid_minor: z.number().int().min(0).max(2147483647),
    qty: n,
  }),
  z.strictObject({
    ...request,
    kind: z.literal("activate"),
    confirmed: z.literal(true),
  }),
  z.strictObject({ ...request, kind: z.literal("pause") }),
]);
export const kit = z.object({
  id,
  revision: z.number().int(),
  unit,
  parts: z.array(part),
  needs: z.array(need),
  pending: z.array(id),
  issued: z.array(id),
  advice: z.array(z.string()),
  profile: z.string(),
  phase: z.enum(["draft", "issued", "active", "paused"]),
  updated: z.number(),
  blocks: z.array(z.string()),
});
export type Kit = z.infer<typeof kit>;
export type KitCommand = z.infer<typeof kitCommand>;
export type Unit = z.infer<typeof unit>;
export function kitRoutes(route: typeof import("./registry").route) {
  return {
    kitCatalog: route(
      "post",
      "/admin/v1/kits/catalog",
      "staff",
      z.strictObject({ request_id: id, container: z.boolean(), name: text }),
      z.object({ plan: text }),
    ),
    kitList: route(
      "get",
      "/admin/v1/kits",
      "staff",
      z.strictObject({}),
      z.object({
        items: z.array(kit),
        next_cursor: z.string().nullable().optional(),
        details: z
          .record(
            z.string(),
            z.object({ container: z.string(), pending: z.int() }),
          )
          .optional(),
        inventory: z
          .object({
            stored: z.int(),
            unchecked: z.int(),
            in_transit: z.int(),
            items: z.array(z.object({ id: z.string(), model: z.string() })),
          })
          .optional(),
        selected: kit.nullable().optional(),
        totals: z.object({ units: z.int(), housed: z.int() }).optional(),
      }),
    ),
    kitChange: route(
      "post",
      "/admin/v1/kits/events",
      "staff",
      kitCommand,
      z.object({ id, revision: z.number().int() }),
    ),
  };
}
