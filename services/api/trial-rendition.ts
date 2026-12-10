import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SQL } from "./db";

const run = promisify(execFile);

// A failed optional transcode must leave the original playable.
export async function prepareCompact(sql: SQL, dir: string, master: string) {
  if (
    (await sql("select 1 from gh_trial_renditions where master=$1", [master]))
      .length
  )
    return;
  const bin =
    process.env.FFMPEG ??
    (existsSync("infra/ecs/bin/ffmpeg") ? "infra/ecs/bin/ffmpeg" : "ffmpeg");
  const input = [
    "-nostdin",
    "-hide_banner",
    "-nostats",
    "-protocol_whitelist",
    "file,pipe",
    "-format_whitelist",
    "mov",
    "-threads",
    "2",
    "-i",
    join(dir, master),
  ];
  const temp = join(dir, "." + randomUUID() + ".mp4");
  try {
    const { stderr } = await run(
      bin,
      [
        ...input,
        "-map",
        "0:v:0",
        "-c",
        "copy",
        "-frames:v",
        "0",
        "-f",
        "null",
        "-",
      ],
      { timeout: 10000 },
    );
    const dims = /Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(stderr);
    const length = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
    if (
      !dims ||
      Math.min(+dims[1], +dims[2]) < 720 ||
      Math.max(+dims[1], +dims[2]) > 4096 ||
      !length ||
      +length[1] * 3600 + +length[2] * 60 + +length[3] > 60
    )
      return;
    await run(
      bin,
      [
        ...input,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-map_metadata",
        "-1",
        "-vf",
        "scale=if(gt(iw\\,ih)\\,-2\\,480):if(gt(iw\\,ih)\\,480\\,-2)",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-crf",
        "25",
        "-maxrate",
        "850k",
        "-bufsize",
        "950k",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        temp,
      ],
      { timeout: 40000 },
    );
    const bytes = await readFile(temp);
    const { size } = await stat(join(dir, master));
    if (bytes.length >= size) return;
    const compact =
      "asset-" + createHash("sha256").update(bytes).digest("hex") + ".mp4";
    await rename(temp, join(dir, compact));
    await sql(
      "insert into gh_trial_renditions(master,compact) values($1,$2) on conflict(master) do nothing",
      [master, compact],
    );
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("cmd" in error || ("code" in error && error.code === "ENOENT"))
    )
      throw error;
  } finally {
    await rm(temp, { force: true });
  }
}
