import type { TestContext } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Isolate the media adapter in HTTP tests. A real file is required to exercise
// the preview, staff cookie, byte ranges, review and withdrawal gates.
export async function wishFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "gh-wish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const video_base64 = Buffer.from(
    "sample binary evidence for the test video adapter".repeat(2),
  ).toString("base64");
  const evidence = async (key: string, video: string) => {
    if (!/^wish-[a-f0-9-]{36}$/.test(key) || video !== video_base64)
      throw Error("invalid evidence");
    const name = key + "-evidence.mp4";
    await writeFile(join(root, name), Buffer.from(video, "base64"));
    return name;
  };
  return { root, video_base64, evidence };
}
