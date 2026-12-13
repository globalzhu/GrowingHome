import { z } from "zod";

export const outletNumber = z.int().min(1).max(3);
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
      z.object({ unit: outletStatus.nullable() }),
    ),
    unitPowerSet: route("post", base + "/switch", "staff", setOutlet, receipt),
    unitPowerPair: route(
      "post",
      base + "/pair",
      "staff",
      z.strictObject({
        strip: z.string().min(1),
        device: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/),
        assets,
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
