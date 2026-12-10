import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Only ordinary, self-contained MP4s with a trailing index need qt-faststart.
// Leave fragmented, extended-size and already streamable containers untouched.
function trailingMovieIndex(bytes: Buffer) {
  let media = false;
  for (let i = 0; i + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(i);
    if (size < 8 || size > bytes.length - i) return false;
    const type = bytes.toString("latin1", i + 4, i + 8);
    if (type === "moov") return media && i + size === bytes.length;
    if (!["ftyp", "free", "wide", "skip", "mdat"].includes(type)) return false;
    if (type === "mdat") media = true;
    i += size;
  }
  return false;
}

export async function optimizeTrialUpload(
  bytes: Buffer,
  format: "jpg" | "mp4",
) {
  if (format === "mp4" && !trailingMovieIndex(bytes)) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "gh-media-"));
  const source = join(dir, "source");
  const output = join(dir, "output");
  try {
    await writeFile(source, bytes, { mode: 0o600 });
    if (format === "jpg") {
      await run(
        "jpegtran",
        ["-copy", "none", "-optimize", "-outfile", output, source],
        { timeout: 10000 },
      );
    } else {
      await run("qt-faststart", [source, output], { timeout: 10000 });
    }
    const result = await readFile(output);
    if (result.length && result.length <= 7 * 1024 * 1024) return result;
  } catch (error) {
    // Hosts without the optional codec tools, and unsupported media, use the
    // established JPEG sanitizer or the original MP4. Never publish a partial file.
    if (!(error instanceof Error)) throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return undefined;
}
