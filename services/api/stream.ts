import type { Runtime } from "./base";
import { sign, equal } from "./base";
export function mediaURL(
  env: Runtime,
  now: number,
  file: string,
  ttl = 900000,
) {
  const exp = now + ttl;
  return (
    env.mediaBase +
    "/" +
    encodeURIComponent(file) +
    "?exp=" +
    exp +
    "&sig=" +
    sign(env.secret, "media:" + file + ":" + exp)
  );
}
export function validMedia(
  env: Runtime,
  file: string,
  exp: number,
  sig: string,
) {
  return (
    Number.isSafeInteger(exp) &&
    exp > env.now() &&
    equal(sig, sign(env.secret, "media:" + file + ":" + exp))
  );
}
export function playlist(env: Runtime, file: string, now: number) {
  const base = file.slice(0, -5);
  const first = Math.floor(now / 2000) - 4;
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:" + first,
    "#EXT-X-DISCONTINUITY-SEQUENCE:" + Math.floor(first / 3),
  ];
  for (let i = first; i < first + 4; i++) {
    if (i % 3 === 0 && i !== first) lines.push("#EXT-X-DISCONTINUITY");
    lines.push(
      "#EXT-X-PROGRAM-DATE-TIME:" + new Date(i * 2000).toISOString(),
      "#EXTINF:2.000,",
      mediaURL(env, now, base + "-" + (i % 3) + ".ts", 30000),
    );
  }
  return lines.join("\n") + "\n";
}
