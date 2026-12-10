// Run with jpegtran, qt-faststart and ffmpeg on PATH (or set FFMPEG).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { uploadTrialMedia } from "../../services/api/trial-media";

const root = await mkdtemp(join(tmpdir(), "gh-upload-check-"));
const ffmpeg = process.env.FFMPEG || "ffmpeg";
const fixtures = "apps/ios/GrowingHome/";
try {
  async function publish(format: "jpg" | "mp4", bytes: Buffer) {
    const { name } = await uploadTrialMedia(
      root,
      format,
      bytes.toString("base64"),
    );
    return join(root, "mobile-trial", name);
  }
  const original = await sharp(fixtures + "BloomDusk.jpg")
    .resize(600)
    .jpeg({
      quality: 94,
      optimiseCoding: false,
    })
    .toBuffer();
  const output = await publish("jpg", original);
  const optimized = await readFile(output);
  assert.deepEqual(
    await sharp(optimized).raw().toBuffer(),
    await sharp(original).raw().toBuffer(),
  );
  assert.ok(optimized.length < original.length);
  console.log(
    "JPEG bytes:",
    original.length,
    "→",
    optimized.length,
    "· decoded RGB identical",
  );

  const source = join(root, "tail.mp4");
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-i",
    fixtures + "Bloom.mp4",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-shortest",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    source,
  ]);
  const tail = await readFile(source);
  const movie = await publish("mp4", tail);
  const fast = await readFile(movie);
  function indexOffset(bytes: Buffer, type: string) {
    for (let i = 0; i + 8 <= bytes.length;) {
      const size = bytes.readUInt32BE(i);
      assert.ok(size >= 8 && size <= bytes.length - i);
      if (bytes.toString("ascii", i + 4, i + 8) === type) return i;
      i += size;
    }
    throw Error("Missing " + type);
  }
  assert.ok(indexOffset(tail, "moov") > indexOffset(tail, "mdat"));
  assert.ok(indexOffset(fast, "moov") < indexOffset(fast, "mdat"));
  const streams = (file: string) =>
    execFileSync(
      ffmpeg,
      [
        "-v",
        "error",
        "-i",
        file,
        "-map",
        "0",
        "-c",
        "copy",
        "-f",
        "streamhash",
        "-hash",
        "sha256",
        "-",
      ],
      { encoding: "utf8" },
    );
  assert.equal(streams(movie), streams(source));
  assert.equal(await publish("mp4", fast), movie);
  console.log(
    "MP4 index byte offset:",
    indexOffset(tail, "moov"),
    "→",
    indexOffset(fast, "moov"),
    "· audio/video hashes identical",
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
