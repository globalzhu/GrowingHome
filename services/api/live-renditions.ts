import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";

export type Media = { body: Buffer; etag?: string };
type Renditions = {
  standard: Media;
  smooth: Media;
  balanced?: Media;
  // Input, 480p, 360p, then the optional 720p. Values are read from the
  // actual FFmpeg streams, not inferred from a product name or requested size.
  resolutions?: string[];
};
export type Source = Media & {
  seconds: number;
  startsDiscontinuity?: boolean;
  // Cache only on the original, expiring segment. null means skipped or failed.
  renditions?: Renditions | null;
};

// Camera IDRs are spaced either one or two seconds apart. Count nominal
// seconds so frame rounding or a change of cadence cannot grow the window
// backwards or halve the amount of history available for a retry.
export function windowStart(items: Source[], seconds: number, end = items.length) {
  while (end > 0) {
    const duration = items[end - 1].seconds < 1.5 ? 1 : 2;
    if (duration > seconds) break;
    seconds -= duration;
    end--;
  }
  return end;
}

export function validTransportStream(body: unknown): body is Buffer {
  if (!Buffer.isBuffer(body) || body.length < 188 || body.length % 188 !== 0)
    return false;
  for (let i = 0; i < body.length; i += 188)
    if (body[i] !== 0x47) return false;
  return true;
}

// Separate FFmpeg processes start TS continuity counters at zero. Preserve the
// timeline across adjacent generated fragments or strict players can drop the
// last frame of each fragment as corrupt. Never modify a published fragment.
export function continueTransport(previous: Buffer, next: Buffer) {
  const counters = new Map<number, number>();
  for (let i = 0; i < previous.length; i += 188) {
    const pid = previous.readUInt16BE(i + 1) & 0x1fff;
    counters.set(pid, previous[i + 3] & 15);
  }
  for (let i = 0; i < next.length; i += 188) {
    const pid = next.readUInt16BE(i + 1) & 0x1fff;
    const last = counters.get(pid);
    if (last === undefined || pid === 0x1fff) continue;
    const header = next[i + 3];
    // Adaptation-only packets do not increment the per-PID counter.
    const count = (last + ((header & 0x10) ? 1 : 0)) & 15;
    next[i + 3] = (header & 0xf0) | count;
    counters.set(pid, count);
  }
}

function output(edge: number, kbps: number, pipe: number) {
  const short = "trunc(min(iw,ih)/2)*2";
  const length = "min(" + short + "," + edge + ")";
  const filter = "scale='if(gte(iw,ih),-2," + length + ")':'if(gte(iw,ih)," + length + ",-2)'";
  return [
    "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1",
    "-vf", filter, "-c:v", "libx264", "-threads:v", "1", "-preset", "veryfast",
    "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-sc_threshold", "0",
    "-fps_mode", "passthrough", "-enc_time_base:v", "1:90000", "-crf", "23",
    // Limit the opening burst: the encoder starts anew for each fragment.
    "-x264-params", "vbv-init=0.4", "-maxrate", kbps + "k",
    "-bufsize", kbps / 2 + "k", "-c:a", "copy", "-mpegts_copyts", "1",
    "-muxdelay", "0", "-avoid_negative_ts", "disabled", "-f", "mpegts", "pipe:" + pipe,
  ];
}

function dimensions(size?: string) {
  if (!size || !/^\d{2,5}x\d{2,5}$/.test(size)) return;
  const [sourceWidth, sourceHeight] = size.split("x").map(Number);
  if (sourceWidth && sourceHeight) return { sourceWidth, sourceHeight };
}

export function sourceSize(ready: Source[]) {
  return dimensions(ready.at(-1)?.renditions?.resolutions?.[0]);
}

// Decode once and write the independent variants directly to bounded pipes.
// All variants retain the same 90 kHz transport-stream timeline.
export async function transcode(body: Buffer, withBalanced = true, previous?: Renditions): Promise<Renditions> {
  const executable = process.env.FFMPEG ||
    (existsSync("infra/ecs/bin/ffmpeg") ? "infra/ecs/bin/ffmpeg" : "ffmpeg");
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, [
      "-nostdin", "-hide_banner", "-nostats", "-xerror", "-protocol_whitelist", "pipe",
      // The 2304 x 1296 stream needs 2,985,984 pixels plus decoder alignment.
      "-max_alloc", "33554432", "-max_pixels", "3200000", "-filter_threads", "1",
      "-codec_whitelist", "h264,aac", "-threads", "1", "-f", "mpegts",
      "-copyts", "-i", "pipe:0", ...output(480, 800, 1), ...output(360, 400, 3),
      ...(withBalanced ? output(720, 1700, 4) : []),
    ], { stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] });
    let aborted = false;
    const stop = () => { aborted = true; proc.kill("SIGKILL"); };
    const timer = setTimeout(stop, 3500);
    const collect = (pipe: Readable, limit: number) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      pipe.on("error", stop);
      pipe.on("data", (data: Buffer) => {
        bytes += data.length;
        if (bytes > limit) stop();
        else chunks.push(data);
      });
      return () => Buffer.concat(chunks);
    };
    const standard = collect(proc.stdout, 512 * 1024);
    const smooth = collect(proc.stdio[3] as Readable, 320 * 1024);
    const balanced = collect(proc.stdio[4] as Readable, 832 * 1024);
    const info = collect(proc.stderr, 32768);
    proc.once("error", reject);
    proc.once("close", (code) => {
      clearTimeout(timer);
      const full = standard(), small = smooth();
      if (aborted || code !== 0 || !validTransportStream(full) || !validTransportStream(small)) {
        reject(new Error("Live rendition unavailable"));
        return;
      }
      // FFmpeg may open output #1 first. The first video is the input, then
      // use each output's own stream index rather than its log order.
      const sizes = [...info().toString().matchAll(/^\s*Stream #(\d+):\d+[^\n]*?Video: h264[^\n]*?\b(\d{2,5}x\d{2,5})\b/gm)];
      const input = sizes.shift()?.[2];
      const medium = sizes.find((m) => m[1] === "0")?.[2];
      const low = sizes.find((m) => m[1] === "1")?.[2];
      const high = sizes.find((m) => m[1] === "2")?.[2];
      const variants: Renditions = {
        standard: { body: full }, smooth: { body: small },
        resolutions: input && medium && low ? [input, medium, low] : undefined,
      };
      // The cold start has no size hint. Only publish a distinct downscale.
      if (withBalanced && high && variants.resolutions && input !== high) {
        const video = balanced();
        if (validTransportStream(video)) {
          variants.balanced = { body: video };
          variants.resolutions.push(high);
        }
      }
      if (previous) {
        continueTransport(previous.standard.body, full);
        continueTransport(previous.smooth.body, small);
        if (previous.balanced && variants.balanced)
          continueTransport(previous.balanced.body, variants.balanced.body);
      }
      resolve(variants);
    });
    proc.stdin.on("error", () => {}); // A failed decode closes its input early.
    proc.stdin.end(body);
  });
}

// One running encoder per service. A pending channel has at most one sliding
// window of work, irrespective of the number of viewers or their request rate.
export class LiveEncoder {
  private demand = new Map<string, number>();
  private pending = new Map<string, Source[]>();
  private busy = false;
  constructor(private now: () => number, private encode = transcode) {}

  update(channel: string, items: Source[], watching: boolean) {
    const now = this.now();
    for (const [key, expires] of this.demand)
      if (expires <= now) {
        this.demand.delete(key);
        this.pending.delete(key);
      }
    if (watching && (this.demand.has(channel) || this.demand.size < 4)) {
      // Start near the live edge. Never prepend an older segment once a
      // variant has been advertised, or its HLS media sequence could regress.
      if (!this.demand.has(channel))
        for (const old of items.slice(0, windowStart(items, 6))) old.renditions ??= null;
      this.demand.set(channel, now + 15000);
    }
    if (!this.demand.has(channel) || items.at(-1)?.renditions !== undefined) return;
    this.pending.set(channel, items);
    if (!this.busy) {
      this.busy = true;
      setImmediate(() => void this.run());
    }
  }

  private async run() {
    try {
      while (this.pending.size) {
        const [channel, items] = this.pending.entries().next().value!;
        this.pending.delete(channel);
        if ((this.demand.get(channel) ?? 0) <= this.now()) continue;
        // Catch up near the edge instead of spending CPU on a stale backlog.
        const segment = items.slice(windowStart(items, 6)).find((x) =>
          x.renditions === undefined && x.body.length >= 3 * 188);
        if (!segment) continue;
        // Rotate channels after each item. A newer ingest can replace the queue.
        this.pending.set(channel, items);
        try {
          // Avoid encoding a duplicate 720p lane on older cameras. Derive
          // this hint only from a neighbouring segment, not a viewer request.
          const previous = !segment.startsDiscontinuity
            ? items[items.indexOf(segment) - 1]?.renditions : undefined;
          const size = dimensions(previous?.resolutions?.[0]);
          segment.renditions = await this.encode(segment.body,
            !size || Math.min(size.sourceWidth, size.sourceHeight) > 720, previous ?? undefined);
        } catch {
          segment.renditions = null;
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

// Never list unavailable fragments. Allow four seconds in flight when
// multiple channels share the encoder, but never advertise a stale backlog.
export function readyWindow<T extends Source>(items: T[]): T[] {
  let end = items.length;
  const oldest = windowStart(items, 4);
  while (end > oldest && !items[end - 1].renditions) end--;
  let start = end;
  const first = windowStart(items, 14, end);
  while (start > first && items[start - 1].renditions) start--;
  return end - start >= 2 ? items.slice(start, end) : [];
}

// A camera may reconnect with a different resolution. Only advertise a
// contiguous 720p lane when it actually exists at the current live edge.
export function balancedWindow<T extends Source>(ready: T[]): T[] {
  let start = ready.length;
  while (start > 0 && ready[start - 1].renditions?.balanced) start--;
  return ready.length - start >= 2 ? ready.slice(start) : [];
}

export function masterPlaylist(items: Source[], ready: Source[]) {
  const sizes = ready.at(-1)?.renditions?.resolutions;
  const balanced = balancedWindow(ready);
  const variant = (name: "index" | "standard" | "smooth" | "balanced", index: number, floor: number) => {
    const window = name === "index" ? items.slice(windowStart(items, 14)) : name === "balanced" ? balanced : ready;
    const peak = Math.max(floor, ...window.map((x) => {
      const bytes = name === "index" ? x.body.length : x.renditions?.[name]?.body.length;
      return Math.ceil((bytes ?? 0) * 8 / x.seconds);
    }));
    const size = sizes?.[index];
    return ["#EXT-X-STREAM-INF:BANDWIDTH=" + peak + (size ? ",RESOLUTION=" + size : ""), name + ".m3u8"];
  };
  return [
    "#EXTM3U", "#EXT-X-VERSION:3",
    // A moderate first variant avoids a full-resolution startup burst on
    // adaptive clients. Fixed original URLs remain byte-for-byte untouched.
    ...(balanced.length ? variant("balanced", 3, 1900000) : []),
    ...variant("index", 0, 2300000),
    ...(ready.length ? [...variant("standard", 1, 1000000), ...variant("smooth", 2, 560000)] : []),
    "",
  ].join("\n");
}
