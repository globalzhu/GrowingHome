import { z } from "zod";

// Swift String.count also counts user-perceived characters, including joined emoji.
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const nickname = z
  .string()
  .trim()
  .normalize()
  .min(1)
  .max(256)
  .regex(/^[\p{L}\p{N}\p{M}\p{P}\p{S} \u200d]+$/u)
  .refine((s) =>
    /[\p{L}\p{N}\p{P}\p{S}]/u.test(
      s.replace(/\p{Default_Ignorable_Code_Point}/gu, ""),
    ),
  )
  .refine((s) => Array.from(graphemes.segment(s)).length <= 24);

export const renameMember = z.strictObject({ nickname });
export const memberIdentity = z.strictObject({ id: z.uuid(), nickname });
export const mobilePassword = z.string().min(8).max(128);
export const changeMobilePassword = z.strictObject({
  currentPassword: mobilePassword,
  newPassword: mobilePassword,
});
