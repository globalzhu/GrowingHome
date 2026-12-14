import { avatarBytes, changeMobileAvatar } from "../../packages/contracts/mobile-account";
import { deny, sign, uuid } from "./base";
import type { SQL } from "./db";
import { updatedMember } from "./mobile-account";
import { activeProfiles } from "./trial-people";

type Avatar = { avatar: string | null; jpeg?: Buffer };

export async function avatarInput(sql: SQL, uid: string, body: unknown, now: number, secret: string) {
  const input = changeMobileAvatar.parse(body);
  if ("jpeg" in input) {
    // Charge before decoding so malformed uploads cannot evade the limit.
    const subject = sign(secret, "mobile-avatar:" + uid);
    await sql("delete from attempts where kind='mobile-avatar' and ts<=$1", [now - 60_000]);
    const [recent] = await sql("select count(*)::int n from attempts where kind='mobile-avatar' and subject=$1", [subject]);
    if (recent.n >= 10) deny(429, "SLOW_DOWN");
    await sql("insert into attempts(kind,subject,ts) values('mobile-avatar',$1,$2)", [subject, now]);
  }
  return input;
}

// Decode only bounded JPEGs, never an upload path or URL. Re-encoding drops
// EXIF/GPS, embedded previews and any bytes trailing the original image.
export async function prepareAvatar(input: Awaited<ReturnType<typeof avatarInput>>): Promise<Avatar> {
  if ("avatar" in input) return input;
  const bytes = Buffer.from(input.jpeg, "base64");
  if (bytes.length > avatarBytes || bytes.toString("base64") !== input.jpeg ||
      bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
      bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) deny(422, "INPUT");

  const { default: sharp } = await import("sharp");
  try {
    const photo = sharp(bytes, { limitInputPixels: 256 * 256, failOn: "warning" });
    const meta = await photo.metadata();
    if (meta.format !== "jpeg" || meta.width !== 256 || meta.height !== 256 || (meta.pages ?? 1) !== 1)
      deny(422, "INPUT");
    const jpeg = await photo.autoOrient().toColourspace("srgb").jpeg({ quality: 86 }).toBuffer();
    if (jpeg.length > avatarBytes) deny(422, "INPUT");
    return { avatar: "photo:" + uuid(), jpeg };
  } catch {
    deny(422, "INPUT");
  }
}

export async function saveAvatar(sql: SQL, uid: string, value: Avatar) {
  if (value.avatar === null) {
    await sql("delete from gh_mobile_avatars where user_id=$1", [uid]);
  } else {
    await sql(
      `insert into gh_mobile_avatars(user_id,avatar,jpeg) values($1,$2,$3)
       on conflict(user_id) do update set avatar=excluded.avatar,jpeg=excluded.jpeg`,
      [uid, value.avatar, value.jpeg ?? null],
    );
  }
  return updatedMember(sql, uid);
}

export async function readAvatar(sql: SQL, uid: string, id: string) {
  const [row] = await sql<{ jpeg: Uint8Array }>(
    `select a.jpeg from gh_mobile_avatars a join (${activeProfiles}) p on p.user_id=a.user_id
       where a.avatar=$1 and a.jpeg is not null
       and not exists(select 1 from community_blocks where viewer=$2 and hidden=p.user_id)`,
    ["photo:" + id.toLowerCase(), uid],
  );
  if (!row) deny(404, "NOT_FOUND");
  return Buffer.from(row.jpeg);
}
