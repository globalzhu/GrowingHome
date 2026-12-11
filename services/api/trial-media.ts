import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Express } from "express";
import type { Store } from "./db";
import { optimizeTrialUpload } from "./trial-media-optimize";
import { encodeAudio, presetDir, isPreset } from "./trial-sound";
import { deny } from "./base";

const asset = /^asset-[0-9a-f]{64}\.(?:jpg|mp4|m4a)$/;
function directory(root: string) {
  return resolve(root, "mobile-trial");
}
export async function requireTrialAssets(media: string, names: string[]) {
  for (const name of new Set(names.filter((x) => x.startsWith("asset-")))) {
    if (
      !asset.test(name) ||
      !(await stat(join(directory(media), name)).catch(() => null))?.isFile()
    )
      deny(422, "TRIAL_MEDIA");
  }
}
export async function uploadTrialMedia(
  media: string,
  format: "jpg" | "mp4" | "m4a",
  encoded: string,
) {
  let bytes: Buffer<ArrayBufferLike> = Buffer.from(encoded, "base64");
  if (
    bytes.length === 0 ||
    bytes.length > 7 * 1024 * 1024 ||
    bytes.toString("base64") !== encoded
  )
    deny(422, "TRIAL_MEDIA");
  if (format === "jpg") {
    try {
      const { default: sharp } = await import("sharp");
      const picture = sharp(bytes, { limitInputPixels: 24000000 });
      const meta = await picture.metadata();
      if (meta.format !== "jpeg") deny(422, "TRIAL_MEDIA");
      const fits = meta.width <= 1440 && meta.height <= 1920;
      const simpleColor =
        meta.space === "srgb" &&
        !meta.hasProfile &&
        (!meta.orientation || meta.orientation === 1);
      const lossless =
        fits && simpleColor
          ? await optimizeTrialUpload(bytes, "jpg")
          : undefined;
      bytes =
        lossless ??
        (await picture
          .rotate()
          .resize({
            width: 1440,
            height: 1920,
            fit: "inside",
            withoutEnlargement: true,
          })
          .jpeg({ quality: 85 })
          .toBuffer());
    } catch {
      deny(422, "TRIAL_MEDIA");
    }
  } else if (format === "m4a") {
    bytes = await encodeAudio(bytes);
  } else if (
    bytes.length < 24 ||
    bytes.toString("ascii", 4, 8) !== "ftyp" ||
    !bytes.includes(Buffer.from("moov")) ||
    !bytes.includes(Buffer.from("mdat"))
  )
    deny(422, "TRIAL_MEDIA");
  if (format === "mp4")
    bytes = (await optimizeTrialUpload(bytes, "mp4")) ?? bytes;
  const name =
    "asset-" + createHash("sha256").update(bytes).digest("hex") + "." + format;
  const dir = directory(media);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, "." + randomUUID());
  try {
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
    await rename(temp, join(dir, name));
  } finally {
    await rm(temp, { force: true });
  }
  return { name };
}
export function mountTrialMedia(app: Express, db: Store, media: string) {
  app.get("/app/v1/assets/:name", async (req, res) => {
    const name = req.params.name;
    res.set({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (isPreset(name)) {
      res.sendFile(name, { root: presetDir, maxAge: "1d" });
      return;
    }
    if (!asset.test(name)) {
      res.sendStatus(404);
      return;
    }
    const available = await db.tx((sql) =>
      sql(
        `select 1 from gh_trial_pets where published and
      ((content->>'format'='video' and coalesce(play_clip,content->>'clip') in (select $1::text union all select master from gh_trial_renditions where compact=$1)) or
       (content->>'format'='album' and content->'sound'->>'track'=$1) or
       (content->'pages'->0->>'image'=$1) or
       (content->>'format'='album' and exists(select 1 from jsonb_array_elements(content->'pages') p where p->>'image'=$1))) union all select 1 from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id where v.published and p.published and (coalesce(v.play_clip,v.clip) in (select $1::text union all select master from gh_trial_renditions where compact=$1) or v.poster=$1 or (v.details->>'format'='album' and (v.sound->>'track'=$1 or exists(select 1 from jsonb_array_elements(v.details->'pages') page where page->>'image'=$1)))) limit 1`,
        [name],
      ),
    );
    if (!available.length) {
      res.sendStatus(404);
      return;
    }
    res.sendFile(name, {
      root: directory(media),
      dotfiles: "deny",
      cacheControl: false,
    });
  });
}
