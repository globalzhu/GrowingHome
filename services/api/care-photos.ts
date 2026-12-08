import sharp from "sharp";
import { type Context, deny, one, uuid } from "./base";
import type { Op } from "../../packages/contracts/registry";

// Evidence never goes into the public media directory. Decode and re-encode
// each single-frame input to discard metadata, thumbnails and appended bytes.
export async function storeCarePhoto(
  c: Context,
  base64: string,
  pet: string,
  kind: string,
): Promise<string> {
  if (!c.staff || !["keeper", "admin", "vet"].includes(c.staff.actor))
    deny(403, "FORBIDDEN");
  const image = await normalizePrivatePhoto(base64);
  const id = uuid();
  await c.sql(
    "insert into care_photos(id,pet,kind,actor,created_ms,image) values($1,$2,$3,$4,$5,$6)",
    [id, pet, kind, c.staff.actor, c.now, image],
  );
  return id;
}
export async function carePhotos(op: Op, c: Context) {
  if (op !== "carePhoto") return;
  const row = await one(c.sql, "select image from care_photos where id=$1", [
    c.params.id,
  ]);
  return { image: Buffer.from(row.image).toString("base64") };
}

export async function normalizePrivatePhoto(base64: string): Promise<Buffer> {
  if (
    typeof base64 !== "string" ||
    !base64.length ||
    base64.length > 2800000 ||
    base64.length % 4
  )
    deny(422, "INVALID_PHOTO");
  const raw = Buffer.from(base64, "base64");
  if (raw.toString("base64") !== base64 || raw.length > 2_100_000)
    deny(422, "INVALID_PHOTO");
  let image: Buffer;
  try {
    const source = sharp(raw, {
      limitInputPixels: 16_000_000,
      failOn: "warning",
      sequentialRead: true,
    });
    const info = await source.metadata();
    if (
      !["png", "jpeg"].includes(info.format) ||
      (info.pages ?? 1) !== 1 ||
      !info.width ||
      !info.height
    )
      throw Error();
    image = await source
      .rotate()
      .resize(1800, 1800, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "white" })
      .jpeg({ quality: 86 })
      .toBuffer();
  } catch {
    deny(422, "INVALID_PHOTO");
  }
  return image;
}
