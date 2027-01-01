import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { validTransportStream } from "./live-renditions";

export type DiarySample = {
  width: number;
  height: number;
  score: number; // 0–100, higher is better.
  motion: number; // 0–1, a change in the picture, not an animal identification.
  frames: Buffer[];
};

// Keep each two-second part separate. Frame rates and segment durations vary,
// so dividing one concatenated film into thirds could put stills in the wrong act.
function decode(part: Buffer) {
  const executable = process.env.FFMPEG ||
    (existsSync("infra/ecs/bin/ffmpeg") ? "infra/ecs/bin/ffmpeg" : "ffmpeg");
  return new Promise<Buffer>((resolve, reject) => {
    const proc = execFile(executable, [
      "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe",
      "-max_alloc", "33554432", "-max_pixels", "3200000", "-filter_threads", "1",
      "-codec_whitelist", "h264", "-threads", "1", "-f", "mpegts", "-i", "pipe:0",
      "-map", "0:v:0", "-map_metadata", "-1", "-an", "-vf", "fps=2", "-frames:v", "4",
      "-c:v", "mjpeg", "-threads:v", "1", "-q:v", "2", "-pix_fmt", "yuvj420p", "-f", "mjpeg", "pipe:1",
    ], {
      encoding: "buffer", timeout: 4000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
    }, (error, bytes) => error ? reject(error) : resolve(bytes));
    proc.stdin?.on("error", () => {}); // Early decoder exit is reported above.
    proc.stdin?.end(part);
  });
}

const endOfImage = Buffer.from([0xff, 0xd9]);
const unit = (value: number) => Math.max(0, Math.min(1, value));
const columns = 320, rows = 180;

// Score an inexpensive luma thumbnail, avoiding the camera clock and water
// readout at the edges. The selected JPEG itself is never resized or filtered.
function measure(pixels: Buffer, previous?: Buffer) {
  let count = 0, sum = 0, squared = 0, clipped = 0, edges = 0, changed = 0;
  for (let y = 18; y < rows - 18; y++) {
    for (let x = 16; x < columns - 16; x++) {
      const i = y * columns + x, v = pixels[i];
      count++;
      sum += v;
      squared += v * v;
      if (v < 12 || v > 243) clipped++;
      // A blurred edge can have the same contrast as a crisp one. Use
      // second differences and discount small compression artefacts.
      const laplacian = 4 * v - pixels[i - 1] - pixels[i + 1] - pixels[i - columns] - pixels[i + columns];
      edges += Math.max(0, Math.abs(laplacian) - 12);
      if (previous && Math.abs(v - previous[i]) > 16) changed++;
    }
  }
  const mean = sum / count, contrast = Math.sqrt(squared / count - mean ** 2);
  const detail = edges / count;
  if (mean < 20 || mean > 235 || clipped / count > 0.8 || contrast < 6 || detail < 0.04)
    return;

  const exposure = unit(Math.min(mean, 255 - mean) / 80) * (1 - clipped / count);
  const quality = 0.45 * unit(detail / 4) + 0.35 * exposure + 0.2 * unit(contrast / 45);
  // Ignore compression flicker. Widespread jumps are more likely a lighting
  // change or camera cut, and should not beat localized movement.
  const fraction = changed / count;
  const motion = unit((fraction - 0.001) / 0.06) * unit((0.6 - fraction) / 0.35);
  return { quality, motion };
}

export async function analyzeDiary(silent: Buffer[]): Promise<DiarySample | undefined> {
  if (silent.length !== 3 || silent.some(part => !validTransportStream(part) || part.length > 3 * 1024 * 1024))
    return;
  let width = 0, height = 0, quality = 0, movement = 0, comparisons = 0;
  let previous: Buffer | undefined;
  const frames: Buffer[] = [];
  try {
    const { default: sharp } = await import("sharp");
    for (const part of silent) {
      const bytes = await decode(part);
      let best: { jpeg: Buffer; quality: number; rank: number } | undefined;
      let samples = 0, usable = 0;
      for (let start = 0; start < bytes.length; samples++) {
        const end = bytes.indexOf(endOfImage, start);
        if (end < 0 || samples >= 4) return;
        const jpeg = bytes.subarray(start, end + 2);
        start = end + 2;
        if (jpeg.length > 1024 * 1024) {
          previous = undefined;
          continue;
        }
        const image = sharp(jpeg, { limitInputPixels: 3_200_000, failOn: "warning" });
        const info = await image.metadata();
        if (width && (width !== info.width || height !== info.height)) return;
        width = info.width;
        height = info.height;
        const pixels = await image.resize(columns, rows, { fit: "fill" }).greyscale().raw().toBuffer();
        const reading = measure(pixels, previous);
        if (!reading) {
          previous = undefined;
          continue;
        }
        usable++;
        if (previous) comparisons++;
        movement += reading.motion;
        previous = pixels;
        const rank = reading.quality + 0.08 * reading.motion;
        if (!best || rank > best.rank) best = { jpeg, quality: reading.quality, rank };
      }
      if (!best || usable < 2 || usable * 3 < samples * 2) return;
      frames.push(Buffer.from(best.jpeg)); // Release the other candidates in this buffer.
      quality += best.quality;
    }
  } catch {
    // A corrupt fragment or unavailable decoder skips just this candidate.
    return;
  }
  const motion = movement / Math.max(1, comparisons);
  const resolution = unit((Math.min(width, height) - 720) / (1296 - 720));
  const score = 60 * (quality / frames.length) + 20 * motion + 20 * resolution;
  return { width, height, score, motion, frames };
}
