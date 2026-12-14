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
export const avatarPreset = z.enum([
  "preset:cat", "preset:dog", "preset:panda", "preset:rabbit", "preset:fox", "preset:bear",
  "preset:frog", "preset:penguin", "preset:koala", "preset:hamster", "preset:lion", "preset:chick",
]);
export const avatarBytes = 96 * 1024;
export const changeMobileAvatar = z.union([
  z.strictObject({ avatar: avatarPreset.nullable() }),
  z.strictObject({ jpeg: z.string().min(1).max(avatarBytes / 3 * 4) }),
]);
export const memberIdentity = z.strictObject({
  id: z.uuid(), nickname,
  avatar: z.union([avatarPreset, z.templateLiteral(["photo:", z.uuid()])]).optional(),
});
export const mobilePassword = z.string().min(8).max(128);
export const changeMobilePassword = z.strictObject({
  currentPassword: mobilePassword,
  newPassword: mobilePassword,
});
