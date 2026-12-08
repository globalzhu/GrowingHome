import { z } from "zod";
const line = z.string().regex(/^GH-\d{3}$/),
  text = z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
  notes = z.string().trim().max(1200),
  id = z.uuid(),
  day = z.iso.date(),
  n = z.number().int().nonnegative().safe(),
  count = n.max(100000),
  amount = n.max(2147483647);
const fields = {
  zone: text,
  planned: count,
  on_hand: count.nullable(),
  deferred: z.enum(["fish", "safety", "later"]).nullable(),
  notes,
};
const inventory = z.strictObject({
  in_stock: z.boolean().optional(),
  condition: z.enum(["unchecked", "normal", "fault"]),
  treatment: z.enum(["linear36", "consume"]),
  start_day: day.nullable(),
});
const item = {
  model: text,
  serial: text.optional(),
  warranty_until: day.optional(),
};
const common = { request_id: id, plan_id: line, revision: n, reason: text };
export const equipmentChange = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("plan"), ...fields }),
  z.strictObject({
    ...common,
    kind: z.literal("order"),
    quantity: count.min(1).max(500),
    ordered_day: day,
    estimated_minor: amount.nullable(),
    reference: text,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("receive"),
    order_id: id,
    received_day: day,
    corrected_reference: text.optional(),
    paid_minor: amount,
    items: z.array(z.strictObject(item)).min(1).max(500),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("inventory"),
    asset_id: text,
    inventory,
  }),
  z.strictObject({ ...common, kind: z.literal("cancel"), order_id: id }),
  z.strictObject({
    ...common,
    kind: z.literal("register"),
    ...item,
    purchased_day: day.optional(),
    paid_minor: amount.optional(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("install"),
    asset_id: text,
    tank_id: id.optional(),
    gateway_id: text.optional(),
    device_id: text.optional(),
    location: text,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("calibrate"),
    asset_id: text,
    due_day: day,
    reference: text,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("maintain"),
    asset_id: text,
    due_day: day.optional(),
    fault: z.boolean(),
  }),
  z.strictObject({ ...common, kind: z.literal("disable"), asset_id: text }),
  z.strictObject({ ...common, kind: z.literal("retire"), asset_id: text }),
  z.strictObject({
    ...common,
    kind: z.literal("return"),
    asset_id: text,
    refund_minor: amount,
  }),
]);
export const equipmentSeed = z.strictObject({
  id: line,
  name: text,
  unit: text,
  original_qty: count,
  ...fields,
});
const order = z.object({
  id,
  plan_id: line,
  quantity: n,
  ordered_day: day,
  estimated_minor: n.nullable(),
  reference: text,
  received: n,
  cancelled: n,
  in_transit: n,
  paid_minor: n,
});
const asset = z.object({
  inventory: inventory.optional(),
  id: text,
  plan_id: line,
  order_id: id.nullable(),
  model: text,
  serial: text.nullable(),
  warranty_until: day.nullable(),
  purchased_day: day.nullable(),
  received_day: day.nullable(),
  paid_minor: n.nullable(),
  refund_minor: n,
  state: z.enum([
    "received",
    "installed",
    "accepted",
    "maintenance",
    "disabled",
    "retired",
    "returned",
  ]),
  location: text.nullable(),
  tank_id: id.nullable(),
  gateway_id: text.nullable(),
  device_id: text.nullable(),
  calibration_due: day.nullable(),
  maintenance_due: day.nullable(),
  reference: text.nullable(),
  maintenance_due_now: z.boolean(),
  online: z.boolean().nullable(),
  last_seen_ms: n.nullable(),
  readings: z.record(z.string(), z.union([z.number(), z.boolean()])).nullable(),
});
export const equipmentSnapshot = z.object({
  plans: z.array(
    equipmentSeed.extend({
      revision: n,
      in_transit: n,
      gap: n.nullable(),
      registered: n,
      paid_minor: n,
      maintenance_due: n,
    }),
  ),
  orders: z.array(order),
  assets: z.array(asset),
  history: z.array(
    z.object({
      id,
      plan_id: line,
      actor: text,
      at_ms: n,
      kind: text,
      reason: text,
      revision: n,
      data: equipmentChange,
      asset_ids: z.array(text),
    }),
  ),
  habitats: z
    .array(
      z.object({
        id: text,
        name: text,
        site: text,
        zone: text,
        pet_id: text.nullable(),
        pet: text.nullable(),
      }),
    )
    .optional(),
  tanks: z.array(
    z.object({ id, name: text, habitat_id: text.nullable(), mode: z.string() }),
  ),
  gateways: z.array(z.object({ id: text, name: text, habitat_id: text })),
  devices: z.array(
    z.object({ id: text, name: text, gateway_id: text, habitat_id: text }),
  ),
  summary: z.object({
    pending: n,
    deferred: n,
    gap: n,
    in_transit: n,
    paid_minor: n,
    maintenance_due: n,
    registered: n,
  }),
});
export type EquipmentSnapshot = z.infer<typeof equipmentSnapshot>;
export type EquipmentChange = z.infer<typeof equipmentChange>;
export function equipmentRoutes(route: typeof import("./registry").route) {
  const base = "/admin/v1/equipment";
  return {
    equipmentDesk: route(
      "get",
      base,
      "staff",
      z.strictObject({}),
      equipmentSnapshot,
      ["finance"],
    ),
    equipmentChange: route(
      "post",
      base + "/events",
      "staff",
      equipmentChange,
      z.strictObject({ id, asset_ids: z.array(text) }),
    ),
  };
}
