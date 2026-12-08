import { z } from "zod";
const text = (n = 160) =>
  z
    .string()
    .trim()
    .min(1)
    .max(n)
    .regex(/^[^\u0000-\u001f\u007f]+$/u);
const stamp = z.number().int().nonnegative().max(8640000000000000),
  mode = z.enum(["simulation", "real"]);
const id = z.uuid(),
  empty = z.strictObject({}),
  saved = z.strictObject({ id });
const parent = z.union([
  z.strictObject({ animal_id: id }),
  z.strictObject({ unknown: text() }),
]);
const candidate = z.strictObject({
  id,
  tag: text(80),
  batch: text(80),
  species: text(80),
  grade: text(),
  graded_ms: stamp,
});
const relative = z
  .strictObject({
    id,
    tag: text(80),
    batch: text(80),
    grade_id: id,
    corrected: z.boolean(),
  })
  .nullable();
const child = z.strictObject({
  id,
  tag: text(80),
  state: text(),
  pet: text(180).nullable(),
});
const entries = z.array(
  z.strictObject({
    id,
    voucher: text(),
    basis: text(),
    incurred_ms: stamp,
    amount_minor: stamp,
    allocations: z.array(
      z.strictObject({ animal_id: id, amount_minor: stamp }),
    ),
  }),
);
const brood = z.strictObject({
  id,
  batch_id: id,
  name: text(80),
  species: text(80),
  source: text(),
  started_ms: stamp,
  hatched_ms: stamp,
  dam: relative,
  sire: relative,
  dam_unknown: text().nullable(),
  sire_unknown: text().nullable(),
  children: z.array(child),
  costs: entries.nullable(),
});
const event = z.strictObject({
  day: z.iso.date(),
  kind: z.enum(["stage", "adult", "growth", "grade"]),
  stage: z.enum(["hatchling", "juvenile", "subadult", "adult"]).nullable(),
  weight_g: stamp.nullable(),
  grade: z.enum(["standard", "premium"]).nullable(),
  revision: z.boolean(),
});
const passport = z.strictObject({
  mode,
  from_day: z.iso.date(),
  records: z.array(event),
});
export function lineageRoutes(route: typeof import("./registry").route) {
  const root = "/admin/v1/lineage",
    history = root + "/animals/{id}/passport";
  return {
    broodDesk: route(
      "get",
      root,
      "staff",
      empty,
      z.strictObject({
        mode,
        as_of_ms: stamp,
        candidates: z.array(candidate),
        items: z.array(brood),
      }),
      ["finance", "vet"],
    ),
    createBrood: route(
      "post",
      root,
      "staff",
      z.strictObject({
        request_id: id,
        mode,
        name: text(80),
        species: text(80),
        source: text(),
        started_ms: stamp,
        hatched_ms: stamp,
        dam: parent,
        sire: parent,
        offspring: z
          .array(z.strictObject({ tag: text(80), pet: text(180).optional() }))
          .min(1)
          .max(200),
      }),
      saved,
    ),
    allocateBroodCost: route(
      "post",
      root + "/{id}/costs",
      "staff",
      z.strictObject({
        request_id: id,
        at_ms: stamp,
        amount_minor: z.number().int().nonnegative().max(2147483647),
        basis: z.enum(["actual", "budget"]),
        voucher: text(),
      }),
      saved,
    ),
    careHistory: route(
      "get",
      root + "/animals/{id}/care",
      "staff",
      empty,
      z.union([
        z.strictObject({
          mode,
          batch: text(80),
          tag: text(80),
          from_day: z.iso.date(),
          until_day: z.iso.date(),
          selected: z.iso.date(),
          linked: z.boolean(),
          days: z.array(z.iso.date()),
          samples: z.array(
            z.strictObject({
              device: text(),
              gateway: text(),
              at_ms: stamp,
              readings: z.record(
                z.string(),
                z.union([z.boolean(), z.number()]),
              ),
            }),
          ),
          analyses: z.array(
            z.strictObject({
              device: text(),
              model: text(),
              advice: text(500),
              status: text(),
              source_ms: z.array(stamp),
            }),
          ),
          meals: z.array(
            z.strictObject({
              slot: text(280),
              due_ms: stamp,
              job: text(280).nullable(),
              state: text().nullable(),
              served_ms: stamp.nullable(),
              verified: z.boolean(),
              grams: stamp.nullable(),
              device: text().nullable(),
              ack_ms: stamp.nullable(),
              manual: z.boolean(),
              execution_source: text().nullable(),
              receipt: text().nullable(),
              media_source: text().nullable(),
              camera: text().nullable(),
              source_sha256: text().nullable(),
              review: text().nullable(),
              reviewer: text().nullable(),
              resolved_ms: stamp.nullable(),
              review_evidence: z.string().nullable(),
              outcome: text().nullable(),
              observed_ms: stamp.nullable(),
              observer: text().nullable(),
              observation: z.string().nullable(),
            }),
          ),
        }),
        z.strictObject({
          items: z
            .array(
              z.strictObject({
                id: text(),
                device: text(),
                gateway: text(),
                at_ms: stamp,
                recorded_ms: stamp.nullable(),
                origin: z.enum(["telemetry", "minute"]),
                readings: z.record(
                  z.string(),
                  z.union([z.boolean(), z.number()]),
                ),
              }),
            )
            .max(50),
          next_cursor: text().nullable(),
        }),
      ]),
      ["keeper", "vet"],
    ),
    previewPassport: route(
      "get",
      history,
      "staff",
      empty,
      z.strictObject({ preview: passport, expires_ms: stamp.nullable() }),
      ["vet"],
    ),
    publishPassport: route(
      "post",
      history,
      "staff",
      z.strictObject({ confirmed: z.literal(true) }),
      z.strictObject({ path: text(200), expires_ms: stamp }),
    ),
    revokePassport: route(
      "delete",
      history,
      "staff",
      empty,
      z.strictObject({ ok: z.literal(true) }),
    ),
    publicPassport: route(
      "get",
      "/api/v1/public/farm-records/{id}",
      "public",
      empty,
      passport,
    ),
  };
}
