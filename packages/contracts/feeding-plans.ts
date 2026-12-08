import { z } from "zod";

const request_id = z.uuid(),
  id = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
  name = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\u0000-\u001f\u007f]+$/),
  species = name.max(48),
  version = z.number().int().nonnegative(),
  date = z.iso.date(),
  ok = z.object({ ok: z.literal(true) }),
  product = z.strictObject({
    name,
    species,
    kind: z.enum(["meal", "snack"]),
    listed: z.boolean(),
    version,
  }),
  template = z.strictObject({
    name,
    species,
    meals: z
      .array(
        z.strictObject({
          product_id: id,
          time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
          grams: z.number().int().min(1).max(200),
          capacity: z.number().int().min(1).max(20),
          preparation: z
            .enum(["automatic", "wet", "fresh"])
            .default("automatic"),
        }),
      )
      .min(1)
      .max(6),
    snacks: z
      .array(
        z.strictObject({
          product_id: id,
          grams: z.number().int().min(1).max(50),
        }),
      )
      .max(10),
  }),
  grant = z.strictObject({ product_id: id, version, allowed: z.boolean() }),
  binding = z.strictObject({ template_id: id, effective_day: date });

export function feedingRoutes(route: typeof import("./registry").route) {
  const desk = "/admin/v1/feeding",
    pet = desk + "/residents/{id}";
  return {
    feedingDesk: route(
      "get",
      desk,
      "staff",
      z.strictObject({}),
      z.object({
        today: date,
        earliest_day: date,
        products: z.array(product.extend({ id })),
        templates: z.array(template.extend({ id })),
        pets: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            species: z.string(),
            health: z.string(),
          }),
        ),
        grants: z.array(grant.extend({ pet: z.string() })),
        bindings: z.array(binding.extend({ id: z.string(), pet: z.string() })),
      }),
      ["operations", "vet"],
    ),
    saveFeedProduct: route(
      "post",
      desk + "/products/{id}",
      "staff",
      product.extend({ request_id, kind: z.literal("meal") }),
      ok,
      ["operations"],
    ),
    saveMealTemplate: route(
      "post",
      desk + "/templates/{id}",
      "staff",
      template.extend({
        request_id,
        meals: z
          .array(template.shape.meals.element.omit({ capacity: true }))
          .min(1)
          .max(6),
        snacks: z.array(z.never()).max(0).default([]),
      }),
      ok,
      ["vet"],
    ),
    authorizeFeedProduct: route(
      "post",
      pet + "/grants",
      "staff",
      grant.extend({ request_id }),
      ok,
      ["vet"],
    ),
    bindMealTemplate: route(
      "post",
      pet + "/plans",
      "staff",
      binding.extend({ request_id }),
      ok,
      ["vet"],
    ),
  };
}
