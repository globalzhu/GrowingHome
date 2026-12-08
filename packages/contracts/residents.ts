import { z } from "zod";

const nil = z.strictObject({}),
  ok = z.strictObject({ ok: z.literal(true) }),
  date = z.iso.date().nullable(),
  revision = z.number().int().positive(),
  text = (n: number) =>
    z
      .string()
      .trim()
      .max(n)
      .refine((s) => !s.includes("\0")),
  sex = z.enum(["unknown", "male", "female"]);

export const publicResidentProfile = z.object({
  breed: z.string(),
  sex,
  tags: z.array(z.string()),
  intro: z.string(),
  age_months: z.number().int().nonnegative().nullable(),
  age_estimated: z.boolean(),
  arrival: date,
  photo_id: z.string().nullable(),
});
const entry = publicResidentProfile.extend({
  id: z.string(),
  name: z.string(),
  species: z.string(),
  habitat: z.string(),
  health: z.string(),
  revision,
  origin: z.string(),
  birthday_est: date,
  birthday: date,
  can_relocate: z.boolean(),
});
const save = z.strictObject({
  revision: z.number().int().nonnegative(),
  name: text(30).min(1),
  species: text(48).min(1),
  habitat: z.string().min(1).max(48),
  breed: text(48),
  sex,
  origin: text(240),
  tags: z.array(text(16).min(1)).max(6),
  intro: text(400),
  birthday_est: date,
  arrival: date,
});
export function residentRoutes(route: typeof import("./registry").route) {
  const path = "/admin/v1/residents",
    edit = ["operations"];
  return {
    residentDesk: route(
      "get",
      path,
      "staff",
      nil,
      z.strictObject({
        today: z.iso.date(),
        items: z.array(entry),
        habitats: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            kind: z.string(),
            occupied: z.boolean(),
            available: z.boolean(),
          }),
        ),
      }),
      ["operations", "vet"],
    ),
    saveResident: route("post", path + "/{id}", "staff", save, ok, edit),
    residentPhoto: route(
      "post",
      path + "/{id}/photo",
      "staff",
      z.strictObject({
        revision,
        photo_base64: z.string().min(1).max(2800000).nullable(),
        reviewed: z.literal(true),
      }),
      ok,
      edit,
    ),
    residentAvatar: route(
      "get",
      "/api/v1/public/resident-photos/{id}",
      "public",
      nil,
      z.strictObject({ image_base64: z.string() }),
    ),
  };
}
