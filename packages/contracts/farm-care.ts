import { z } from "zod";
export function farmCareRoutes(route: typeof import("./registry").route) {
  const base = "/admin/v1/farm-care",
    field = ["keeper", "vet"],
    empty = z.strictObject({}),
    evidence = z
      .string()
      .trim()
      .min(3)
      .max(280)
      .regex(/^[^\u0000-\u001f\u007f]+$/u),
    saved = z.strictObject({ id: z.string() });
  const number = z.number(),
    text = z.string(),
    nullable = text.nullable();
  return {
    farmPresence: route(
      "post",
      base + "/pets/{id}/presence",
      "staff",
      z.strictObject({ confirmed: z.literal(true) }),
      saved,
      field,
    ),
    farmCareDesk: route(
      "get",
      base,
      "staff",
      empty,
      z.strictObject({
        simulation: z.boolean(),
        as_of_ms: number,
        pending: z.array(
          z.strictObject({ pet: text, name: text, habitat: text }),
        ),
        items: z.array(
          z.strictObject({
            pet: text,
            name: text,
            habitat: text,
            health: text,
            tag: nullable,
            batch: nullable,
            devices: z.array(
              z.strictObject({
                id: text,
                type: text,
                online: z.boolean(),
                last_ms: number.nullable(),
              }),
            ),
            insights: z.array(
              z.strictObject({
                device: text,
                at_ms: number,
                temperature_c: number,
                humidity_percent: number,
                samples: number,
                since_ms: number,
                advice: text,
                baseline_c: number.nullable(),
                baseline_humidity: number.nullable(),
                status: text,
              }),
            ),
            alerts: z.array(
              z.strictObject({
                id: text,
                kind: text,
                level: text,
                opened_ms: number,
              }),
            ),
            meals: z.array(
              z.strictObject({
                slot: text,
                due_ms: number,
                job: nullable,
                state: text,
                reason: nullable,
                served_ms: number.nullable(),
                receipt: nullable,
                observation: nullable,
                review: nullable,
                review_ms: number.nullable(),
                proof: nullable,
                manual: z.boolean(),
                verified: z.boolean(),
                grams: number.nullable(),
              }),
            ),
          }),
        ),
      }),
      field,
    ),
    farmResolve: route(
      "post",
      base + "/jobs/{id}/resolve",
      "staff",
      z.strictObject({
        result: z.enum(["no_dispense", "unresolved"]),
        evidence,
      }),
      saved,
      field,
    ),
    farmEvidence: route(
      "post",
      base + "/jobs/{id}/observe",
      "staff",
      z.strictObject({ outcome: z.enum(["observed", "unknown"]), evidence }),
      saved,
      field,
    ),
  };
}
