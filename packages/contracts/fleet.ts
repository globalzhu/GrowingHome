import { z } from "zod";

const slug = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^\p{Cc}<>]+$/u);
const base = {
  id: slug,
  name: label,
  revision: z.number().int().nonnegative(),
};
export const fleetEntry = z.discriminatedUnion("entity", [
  z.strictObject({
    ...base,
    entity: z.literal("site"),
    region: label,
    timezone: z.string().min(1).max(64),
  }),
  z.strictObject({
    ...base,
    entity: z.literal("zone"),
    site_id: slug,
    species_group: label,
  }),
  z.strictObject({
    ...base,
    entity: z.literal("habitat"),
    zone_id: slug,
    kind: label,
  }),
  z.strictObject({ ...base, entity: z.literal("gateway"), habitat_id: slug }),
  z.strictObject({
    ...base,
    entity: z.literal("device"),
    gateway_id: slug,
    type: z.enum(["feeder", "sensor", "camera", "toy", "speaker"]),
    capabilities: z
      .array(
        z.enum([
          "feed.dispense",
          "treat.toss",
          "hopper.level",
          "env.read",
          "camera.preset",
          "toy.play",
          "speaker.play",
        ]),
      )
      .min(1)
      .max(3),
  }),
  z.strictObject({
    ...base,
    entity: z.literal("stream"),
    device_id: slug,
    source: z.enum(["wide", "feeder"]),
    enabled: z.boolean(),
    is_default: z.boolean(),
  }),
]);
export const removeEntry = z.strictObject({
  id: slug,
  entity: z.enum(["site", "zone", "habitat", "gateway", "device", "stream"]),
  revision: z.number().int().positive(),
});
