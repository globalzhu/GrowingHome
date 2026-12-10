import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  selectedTrack,
  presetNames,
  type TrialSound,
} from "../../packages/contracts/trial-sound";
import { deny } from "./base";

const run = promisify(execFile);
export const presetDir = resolve("services/api/media/presets");
export function isPreset(name: string) {
  return Object.keys(presetNames).some(
    (key) => name === "preset-" + key + ".m4a",
  );
}
export function soundFile(media: string, name: string) {
  if (isPreset(name)) return join(presetDir, name);
  if (!/^asset-[a-f0-9]{64}\.(m4a|mp4)$/.test(name)) deny(422, "TRIAL_MEDIA");
  return join(media, "mobile-trial", name);
}

async function ffmpeg(args: string[]) {
  const bin =
    process.env.FFMPEG ||
    (existsSync("infra/ecs/bin/ffmpeg") ? "infra/ecs/bin/ffmpeg" : "ffmpeg");
  try {
    return await run(bin, ["-nostdin", "-hide_banner", "-nostats", ...args], {
      timeout: 25000,
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch {
    deny(422, "TRIAL_AUDIO");
  }
}
const localInput = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  "mov,mp3,wav,aac,flac",
];
async function audible(file: string, maxSeconds?: number) {
  const { stderr } = await ffmpeg([
    ...localInput,
    "-i",
    file,
    ...(file.endsWith(".mp4") ? ["-map", "0:v:0", "-c:v", "copy"] : []),
    "-map",
    "0:a:0",
    "-t",
    "180",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  if (maxSeconds !== undefined) {
    const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
    if (
      !duration ||
      Number(duration[1]) * 3600 +
        Number(duration[2]) * 60 +
        Number(duration[3]) >
        maxSeconds + 0.05
    ) {
      deny(422, "TRIAL_AUDIO");
    }
  }
  const peak = /max_volume: ([-.\d]+) dB/.exec(stderr);
  if (!peak || Number(peak[1]) < -60) deny(422, "TRIAL_AUDIO");
}
export async function encodeAudio(bytes: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "gh-track-"));
  try {
    const file = join(dir, "source"),
      out = join(dir, "track.m4a");
    await writeFile(file, bytes);
    await ffmpeg([
      ...localInput,
      "-i",
      file,
      "-vn",
      "-map",
      "0:a:0",
      "-t",
      "181",
      "-map_metadata",
      "-1",
      "-c:a",
      "aac",
      "-ar",
      "44100",
      "-ac",
      "2",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      out,
    ]);
    await audible(out, 180);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function publicationAudio(
  media: string,
  format: string,
  clip: string,
  sound: TrialSound | undefined,
  published: boolean,
) {
  if (format === "live") return null;
  const track = selectedTrack(sound);
  if (
    track &&
    !(await stat(soundFile(media, track)).catch(() => null))?.isFile()
  )
    deny(422, "TRIAL_AUDIO");
  if (!published) return null;
  if (format === "album") {
    if (!track) deny(422, "TRIAL_AUDIO");
    return null;
  }
  if (sound?.mode === "original" && track) deny(422, "TRIAL_AUDIO");
  const file = soundFile(media, clip);
  if (!track) {
    await audible(file);
    return null;
  }
  const dir = await mkdtemp(join(media, "mobile-trial", ".mix-"));
  try {
    const out = join(dir, "mix.mp4");
    await ffmpeg([
      ...localInput,
      "-i",
      file,
      "-stream_loop",
      "-1",
      ...localInput,
      "-i",
      soundFile(media, track),
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c",
      "copy",
      "-shortest",
      "-fs",
      "13631488",
      "-map_metadata",
      "-1",
      "-movflags",
      "+faststart",
      out,
    ]);
    const size = (await stat(out)).size;
    if (!size || size > 12 * 1024 * 1024) deny(422, "TRIAL_AUDIO");
    const bytes = await readFile(out);
    const name =
      "asset-" + createHash("sha256").update(bytes).digest("hex") + ".mp4";
    await rename(out, soundFile(media, name));
    return name;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
