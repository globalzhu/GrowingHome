import { z } from "zod";

export const presetNames = {
  morning: "晨光木琴",
  ripples: "水面轻铃",
  nest: "暖窝晚安",
} as const;
export const audioAsset = /^asset-[a-f0-9]{64}\.m4a$/;
export const trialSound = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("original"),
    track: z.string().regex(audioAsset).optional(),
  }),
  z.strictObject({
    mode: z.literal("preset"),
    preset: z.enum(["morning", "ripples", "nest"]),
  }),
  z.strictObject({
    mode: z.literal("custom"),
    track: z.string().regex(audioAsset),
  }),
]);
export type TrialSound = z.infer<typeof trialSound>;
export function selectedTrack(sound?: TrialSound | null) {
  return sound?.mode === "preset"
    ? "preset-" + sound.preset + ".m4a"
    : sound?.track;
}
