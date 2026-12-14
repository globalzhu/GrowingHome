import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";

export type Media = { body: Buffer; etag?: string };
type Renditions = {
  standard: Media;
  smooth: Media;
  resolutions?: string[];
};
export type Source = Media & {
  seconds: number;
  // Cache only on the original, expiring segment. null means skipped or failed.
  renditions?: Renditions | null;
};

export function validTransportStream(body: unknown): body is Buffer {
  if (!Buffer.isBuffer(body) || body.length < 188 || body.length % 188 !== 0)
    return false;
  for (let i = 0; i < body.length; i += 188)
    if (body[i] !== 0x47) return false;
  return true;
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
    // Limit the opening burst: the encoder starts anew every two seconds.
    "-x264-params", "vbv-init=0.4", "-maxrate", kbps + "k",
    "-bufsize", kbps / 2 + "k", "-c:a", "copy", "-mpegts_copyts", "1",
    "-muxdelay", "0", "-avoid_negative_ts", "disabled", "-f", "mpegts", "pipe:" + pipe,
  ];
}

// Decode once and write both independent variants directly to bounded pipes.
// The input and both outputs keep the same 90 kHz transport-stream timeline.
export async function transcode(body: Buffer): Promise<Renditions> {
  const executable = process.env.FFMPEG ||
    (existsSync("infra/ecs/bin/ffmpeg") ? "infra/ecs/bin/ffmpeg" : "ffmpeg");
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, [
      "-nostdin", "-hide_banner", "-nostats", "-xerror", "-protocol_whitelist", "pipe",
      "-max_alloc", "33554432", "-max_pixels", "2304000", "-filter_threads", "1",
      "-codec_whitelist", "h264,aac", "-threads", "1", "-f", "mpegts",
      "-copyts", "-i", "pipe:0", ...output(480, 800, 1), ...output(360, 400, 3),
    ], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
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
      const high = sizes.find((m) => m[1] === "0")?.[2];
      const low = sizes.find((m) => m[1] === "1")?.[2];
      resolve({
        standard: { body: full }, smooth: { body: small },
        resolutions: input && high && low ? [input, high, low] : undefined,
      });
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
      if (expires <= now) this.demand.delete(key);
    if (watching && (this.demand.has(channel) || this.demand.size < 4)) {
      // Start near the live edge. Never prepend an older segment once a
      // variant has been advertised, or its HLS media sequence could regress.
      if (!this.demand.has(channel))
        for (const old of items.slice(0, -3)) old.renditions ??= null;
      this.demand.set(channel, now + 15000);
    }
    if (!this.demand.has(channel)) return;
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
        const segment = items.slice(-7).find((x) =>
          x.renditions === undefined && x.body.length >= 3 * 188);
        if (!segment) continue;
        // Rotate channels after each item. A newer ingest can replace the queue.
        this.pending.set(channel, items);
        try {
          segment.renditions = await this.encode(segment.body);
        } catch {
          segment.renditions = null;
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

// Never list unavailable fragments. The newest one can still be encoding.
export function readyWindow<T extends Source>(items: T[]): T[] {
  const end = items.at(-1)?.renditions ? items.length : items.length - 1;
  let start = end;
  while (start > 0 && end - start < 7 && items[start - 1].renditions) start--;
  return end - start >= 2 ? items.slice(start, end) : [];
}

export function masterPlaylist(items: Source[], ready: Source[]) {
  const sizes = ready.at(-1)?.renditions?.resolutions;
  const variant = (name: string, index: number, floor: number) => {
    const peak = Math.max(floor, ...items.slice(-7).map((x) => {
      const bytes = name === "index" ? x.body.length
        : name === "standard" ? x.renditions?.standard.body.length : x.renditions?.smooth.body.length;
      return Math.ceil((bytes ?? 0) * 8 / x.seconds);
    }));
    const size = sizes?.[index];
    return ["#EXT-X-STREAM-INF:BANDWIDTH=" + peak + (size ? ",RESOLUTION=" + size : ""), name + ".m3u8"];
  };
  return [
    "#EXTM3U", "#EXT-X-VERSION:3", ...variant("index", 0, 2300000),
    ...(ready.length ? [...variant("standard", 1, 1000000), ...variant("smooth", 2, 560000)] : []),
    "",
  ].join("\n");
}
