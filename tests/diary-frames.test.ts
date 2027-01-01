import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import sharp from "sharp";
import { analyzeDiary } from "../services/api/diary-frames";

const ffmpeg = process.env.FFMPEG || "ffmpeg";
const skip = !process.env.FFMPEG && spawnSync(ffmpeg, ["-version"], { stdio: "ignore" }).error
  ? "Set FFMPEG to run the synthetic video tests" : false;

function segment(pattern: string, size = "1280x720", filter = "") {
  const input = pattern + (pattern.includes("=") ? ":" : "=") + "size=" + size + ":rate=10:duration=2" + filter;
  return execFileSync(ffmpeg, [
    "-nostdin", "-v", "error", "-f", "lavfi", "-i", input,
    "-c:v", "libx264", "-threads:v", "2", "-preset", "ultrafast", "-tune", "zerolatency", "-an",
    "-f", "mpegts", "pipe:1",
  ], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
}

test("a diary skips incomplete or damaged footage", async () => {
  const broken = Buffer.alloc(188, 0);
  broken[0] = 0x47;
  assert.equal(await analyzeDiary([broken, broken]), undefined);
  assert.equal(await analyzeDiary([broken, broken, broken]), undefined);
});

test("each act supplies its own native JPEG and skips a dark opening frame", { skip }, async () => {
  const parts = ["red", "lime", "blue"].map(color => segment("smptebars", "1280x720",
    ",drawbox=x=580:y=300:w=120:h=120:t=fill:color=" + color + ",drawbox=t=fill:color=black:enable='lt(t,0.45)'"));
  const sample = await analyzeDiary(parts);
  assert.ok(sample);
  assert.deepEqual([sample.width, sample.height, sample.frames.length], [1280, 720, 3]);
  for (const [i, bytes] of sample.frames.entries()) {
    const jpeg = sharp(bytes);
    const { format, width, height } = await jpeg.metadata();
    assert.deepEqual([format, width, height], ["jpeg", 1280, 720]);
    const pixel = await jpeg.extract({ left: 640, top: 360, width: 1, height: 1 }).raw().toBuffer();
    assert.equal(pixel.indexOf(Math.max(...pixel)), i);
    assert.ok(pixel[i] > 200);
    assert.ok(bytes.length <= 1024 * 1024);
  }
});

test("prefer focused footage and actual HD detail, with higher activity for moving scenes", { skip }, async () => {
  const sample = async (part: Buffer) => analyzeDiary([part, part, part]);
  const still = await sample(segment("smptebars"));
  const active = await sample(segment("testsrc2"));
  const blurred = await sample(segment("testsrc2", "1280x720", ",gblur=sigma=10"));
  const large = await sample(segment("testsrc2", "2304x1296"));
  assert.ok(still && active && large);
  assert.ok(still.motion < 0.12 && active.motion > 0.4 && active.motion <= 1);
  assert.ok(!blurred || blurred.score < active.score);
  assert.ok(large.score > active.score && large.score <= 100);
  assert.deepEqual([large.width, large.height], [2304, 1296]);
  const { width, height } = await sharp(large.frames[0]).metadata();
  assert.deepEqual([width, height], [2304, 1296]);
});

test("do not promote blackouts, overexposed frames, SD or mid-clip size changes", { skip }, async () => {
  const good = segment("smptebars");
  for (const invalid of [segment("color=black"), segment("color=white"),
    segment("testsrc2", "854x480"), segment("smptebars", "1920x1080")]) {
    assert.equal(await analyzeDiary([good, invalid, good]), undefined);
  }
});
