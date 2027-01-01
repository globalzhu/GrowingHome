// FFMPEG=/path/to/ffmpeg node_modules/.bin/tsx infra/checks/live-quality.ts [--2k] [--1s]
// Generate one camera timeline. No camera, device, cloud or pre-existing account is used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import express from "express";
import sharp from "sharp";
import { nonce, sha, sign, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { mountMobile } from "../../services/api/mobile";
import { mountUnitStream } from "../../services/api/unit-live";

const run = promisify(execFile);
const large = process.argv.includes("--2k");
const seconds = process.argv.includes("--1s") ? 1 : 2;
const count = 12 / seconds;
const sample = Array.from({ length: 6 / seconds }, (_, i) => count / 2 + 1 + i);
const width = large ? 2304 : 1280, height = large ? 1296 : 720, fps = large ? 15 : 20;
const ffmpeg = async (...args: string[]) =>
  (await run(process.env.FFMPEG || "ffmpeg", ["-nostdin", "-v", "error", "-xerror", ...args],
    { timeout: 20000, maxBuffer: 2 * 1024 * 1024 })).stdout;
const folder = await mkdtemp(join(tmpdir(), "local-hls-"));
const db = await database();
const kit = uuid(), channel = uuid(), asset = "GH-005-0001";
const viewers = [nonce(), nonce()];
let now = Date.parse("2026-12-31T08:00:00+08:00");
const env = {
  local: false, secret: nonce(), now: () => now, staffKeys: {}, mediaBase: "", mail: async () => {},
};
const app = express();
mountUnitStream(app, db, env);
mountMobile(app, db, env);
const server = app.listen(0, "127.0.0.1");

type Room = {
  state: string;
  path: string;
  fastPath?: string;
  qualities?: {
    auto: string; standard: string; smooth: string; balanced?: string;
    sourceWidth?: number; sourceHeight?: number;
  };
};

// Decode each segment independently with its original timestamps. Concatenating
// TS first can conceal timestamp resets at rendition boundaries.
async function decode(file: string, height: number) {
  const crc = await ffmpeg("-copyts", "-i", file, "-map", "0:v:0", "-map", "0:a:0",
    "-fps_mode", "passthrough", "-enc_time_base:v", "1:90000", "-f", "framecrc", "-");
  const dimensions = crc.match(/^#dimensions 0: (\d+)x(\d+)$/m);
  assert.ok(dimensions);
  assert.equal(Number(dimensions[2]), height);
  assert.ok(Math.abs(Number(dimensions[1]) - height * 16 / 9) < 2);
  function track(index: number) {
    const tb = crc.match(new RegExp("^#tb " + index + ": (\\d+)/(\\d+)$", "m"));
    assert.ok(tb);
    const timeBase = Number(tb[1]) / Number(tb[2]);
    const rows = crc.split("\n").filter(line => line.startsWith(index + ",")).map(line => line.split(","));
    assert.ok(rows.length > 1);
    if (index === 0) assert.equal(rows.length, fps * seconds);
    assert.ok(new Set(rows.map(row => row[5])).size > 1, "frozen picture or silent track");
    const start = Number(rows[0][2]) * timeBase;
    let end = start;
    for (const row of rows) {
      const pts = Number(row[2]) * timeBase;
      assert.ok(Math.abs(pts - end) < .001, "non-contiguous frame timestamps");
      end = pts + Number(row[3]) * timeBase;
    }
    assert.ok(Math.abs(end - start - seconds) < .06, "decoded duration differs from playlist");
    return { start, end, checksums: rows.map(row => row[5]) };
  }
  const video = track(0), audio = track(1);
  assert.ok(Math.abs(video.start - audio.start) < .06 && Math.abs(video.end - audio.end) < .06,
    "audio and video drifted");
  return { video, audio, size: dimensions[1] + "x" + dimensions[2] };
}

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/app/v1/";
  await db.tx(async sql => {
    await sql("insert into equipment_assets values($1,'GH-005',$2)", [
      asset, JSON.stringify({ state: "installed", inventory: { in_stock: true, condition: "normal" } }),
    ]);
    await sql("insert into gh_unit_kits values($1,1,$2)", [
      kit, JSON.stringify({ phase: "draft", parts: [{ asset, role: "use" }] }),
    ]);
    await sql("insert into gh_unit_live values($1,$2,$3,true,1)", [kit, asset, channel]);
    await sql("insert into gh_unit_live_pages values('razor',$1)", [kit]);
    for (const [i, token] of viewers.entries()) {
      const uid = uuid();
      await sql("insert into users(id,nickname,guest,created_ms) values($1,'viewer',false,$2)", [uid, now]);
      await sql("insert into gh_app_accounts values($1,$2)", ["viewer" + i + "@example.invalid", uid]);
      await sql("insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$2,$3,$4,$5,$5)",
        [uuid(), uid, sha("gh-mobile-v1:" + token), nonce(), now + 86_400_000]);
    }
  });
  const room = async (viewer: number): Promise<Room> => {
    const response = await fetch(base + "live?pet=razor", {
      headers: { authorization: "Bearer " + viewers[viewer] },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const playlist = async (path: string) => {
    assert.match(path, /^live-stream\//);
    const response = await fetch(base + path, { redirect: "error" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const text = await response.text();
    assert.ok(text.startsWith("#EXTM3U"));
    return text;
  };
  await ffmpeg("-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${fps}:duration=12`,
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=12",
    "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-threads", "2",
    "-g", String(fps * seconds), "-sc_threshold", "0", "-crf", "20",
    "-maxrate", large ? "4200k" : "2000k", "-bufsize", large ? "4200k" : "4000k",
    "-c:a", "aac", "-b:a", "80k", "-f", "hls", "-hls_time", String(seconds), "-hls_list_size", "0",
    "-start_number", "1", "-hls_segment_filename", join(folder, "%d.ts"), join(folder, "input.m3u8"));
  assert.equal((await fetch(base + "live?pet=razor")).status, 401);
  async function upload(seq: number) {
    const response = await fetch(base + "camera-ingest/" + channel + "/" + seq + "?duration=" + seconds, {
      method: "PUT",
      headers: {
        "content-type": "video/mp2t",
        authorization: "Bearer " + sign(env.secret, "unit-ingest:" + channel),
      },
      body: new Uint8Array(await readFile(join(folder, seq + ".ts"))),
    });
    assert.equal(response.status, 204);
  }
  for (let seq = 1; seq <= count; seq++) {
    if (seq > 2) await wait(seconds * 1000);
    await upload(seq);
    if (seq === 2) {
      for (const user of await Promise.all([room(0), room(1)])) {
        assert.equal(user.state, "live");
        assert.match(user.path, /\/index\.m3u8$/);
        assert.equal(user.fastPath, undefined);
        assert.match(await playlist(user.path), /\n2\.ts\n$/);
      }
    }
  }

  let first = await room(0);
  for (let n = 0; n < 100; n++) {
    if (first.qualities && (await playlist(first.qualities.smooth)).endsWith("smooth-" + count + ".ts\n")) break;
    await wait(100);
    first = await room(0);
  }
  const second = await room(1);
  assert.ok(first.qualities && second.qualities, "lower renditions never became available");
  const master = await playlist(first.qualities.auto);
  const tags = master.split("\n");
  assert.match(first.qualities.auto, /\/auto\.m3u8$/);
  assert.equal(first.qualities.sourceWidth, width);
  assert.equal(first.qualities.sourceHeight, height);
  assert.equal(master.match(/^#EXT-X-STREAM-INF:/gm)?.length, large ? 4 : 3);
  assert.deepEqual(tags.filter(line => line && !line.startsWith("#")).sort(),
    [...(large ? ["balanced.m3u8"] : []), "index.m3u8", "smooth.m3u8", "standard.m3u8"]);
  const lanes: [string, number, string, string][] = [
    ["index", height, first.path, second.path],
    ["standard", 480, first.qualities.standard, second.qualities.standard],
    ["smooth", 360, first.qualities.smooth, second.qualities.smooth],
  ];
  if (large) {
    assert.ok(first.qualities.balanced && second.qualities.balanced);
    lanes.splice(1, 0, ["balanced", 720, first.qualities.balanced, second.qualities.balanced]);
  } else {
    assert.equal(first.qualities.balanced, undefined);
    assert.equal((await fetch(new URL("balanced.m3u8", base + first.path))).status, 503);
    assert.equal((await fetch(new URL("balanced-6.ts", base + first.path))).status, 404);
  }
  const reference = new Map<number, Awaited<ReturnType<typeof decode>>>();
  const revoke = [base + first.qualities.auto];
  if (seconds === 1) {
    assert.ok(first.fastPath && second.fastPath);
    assert.notEqual(first.fastPath, second.fastPath);
    const fast = await playlist(first.fastPath);
    assert.match(fast, /^#EXT-X-TARGETDURATION:1$/m);
    assert.equal(await playlist(second.fastPath), fast);
    assert.equal(fast.replace("#EXT-X-TARGETDURATION:1", "#EXT-X-TARGETDURATION:2"), await playlist(first.path));
    revoke.push(base + first.fastPath);
  } else {
    assert.equal(first.fastPath, undefined);
  }
  const sizes: number[] = [];
  for (const [name, height, path, other] of lanes) {
    assert.notEqual(path, other);
    assert.ok(path.endsWith("/" + name + ".m3u8"));
    const list = await playlist(path);
    const descriptor = tags[tags.indexOf(name + ".m3u8") - 1];
    const peak = Number(descriptor.match(/BANDWIDTH=(\d+)/)?.[1]);
    assert.ok(peak > 0);
    const prefix = name === "index" ? "" : name + "-";
    const entries = list.split("\n").filter(line => line && !line.startsWith("#"));
    assert.deepEqual(entries.slice(-sample.length), sample.map(i => prefix + i + ".ts"));
    const firstSequence = Number(list.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)$/m)?.[1]);
    assert.equal(firstSequence + entries.length - 1, count);
    assert.ok(entries.every((entry, i) => entry === prefix + (i + firstSequence) + ".ts"));
    assert.equal(await playlist(other), list);
    revoke.push(base + path);
    let previous: Awaited<ReturnType<typeof decode>> | undefined;
    let bytes = 0;
    for (const seq of sample) {
      const part = prefix + seq + ".ts";
      const url = new URL(part, base + path);
      const a = await fetch(url);
      const b = await fetch(new URL(part, base + other), { headers: { range: "bytes=0-187" } });
      assert.equal(a.status, 200);
      assert.equal(b.status, 206);
      assert.ok(a.headers.get("etag")?.startsWith('"'));
      assert.equal(a.headers.get("etag"), b.headers.get("etag"));
      const media = Buffer.from(await a.arrayBuffer());
      assert.deepEqual(Buffer.from(await b.arrayBuffer()), media.subarray(0, 188));
      if (name === "index") assert.deepEqual(media, await readFile(join(folder, part)));
      const file = join(folder, "received-" + part);
      await writeFile(file, media);
      const timing = await decode(file, height);
      assert.ok(descriptor.split(",").includes("RESOLUTION=" + timing.size), "master mislabeled " + name);
      assert.ok(peak >= media.length * 8 / seconds, "master understated segment bandwidth");
      if (name === "index") reference.set(seq, timing);
      const original = reference.get(seq)!;
      assert.deepEqual(timing.audio.checksums, original.audio.checksums, "variant changed the AAC audio");
      for (const track of ["video", "audio"] as const) {
        assert.ok(Math.abs(original[track].start - timing[track].start) < .001,
          name + " timeline shifted relative to HD");
        if (previous) assert.ok(Math.abs(previous[track].end - timing[track].start) < .001,
          name + " timestamp gap between segments");
      }
      previous = timing;
      bytes += media.length;
      revoke.push(url.href);
    }
    // Independent segments can pass while playback across a boundary reports
    // corrupt packets. Require six continuous seconds with no dropped frames.
    const combined = sample.map(i => join(folder, "received-" + prefix + i + ".ts"));
    const sequence = await ffmpeg("-protocol_whitelist", "concat,file", "-i", "concat:" + combined.join("|"),
      "-map", "0:v:0", "-map", "0:a:0", "-fps_mode", "passthrough", "-f", "framecrc", "-");
    assert.equal(sequence.match(/^0,/gm)?.length, fps * 6, "missing video frame at a TS boundary");
    sizes.push(bytes);
    console.log("PASS", name, height + "p, independent A/V decode, 6s,", Math.round(bytes * 8 / 6000), "kbps");
  }
  assert.ok(sizes.every((size, i) => !i || size < sizes[i - 1]), "renditions must reduce bandwidth");
  for (const path of [first.qualities.auto, ...(first.fastPath ? [first.fastPath] : [])]) {
    const output = await ffmpeg("-protocol_whitelist", "http,tcp", "-live_start_index", "0",
      "-analyzeduration", "500000", "-probesize", "262144", "-i", base + path,
      "-map", "0:v:0", "-map", "0:a:0", "-t", "1", "-f", "framecrc", "-");
    assert.match(output, /^0,/m);
    assert.match(output, /^1,/m);
  }

  // The first six seconds must survive the archive remux frame for frame,
  // with no live microphone track or lost frames where TS pairs join.
  const diary = await db.tx(sql => sql(
    "select durations,media from gh_keeper_reels r join gh_keeper_segments s on s.reel=r.id where r.kit_id=$1 order by ordinal",
    [kit],
  ));
  assert.equal(diary.length, 3);
  assert.deepEqual(diary[0].durations, [2, 2, 2]);
  const archived = await Promise.all(diary.map(async (row, i) => {
    const path = join(folder, "diary-" + i + ".ts");
    await writeFile(path, row.media);
    return path;
  }));
  const source = Array.from({ length: count / 2 }, (_, i) => join(folder, (i + 1) + ".ts"));
  const frames = async (files: string[], audio: boolean) => {
    const crc = await ffmpeg("-protocol_whitelist", "concat,file", "-i", "concat:" + files.join("|"),
      "-map", "0:v:0", "-map", "0:a:0?", "-fps_mode", "passthrough", "-f", "framecrc", "-");
    assert.equal(/^1,/m.test(crc), audio);
    const video = crc.split("\n").filter(line => line.startsWith("0,"));
    assert.equal(video.length, fps * 6);
    return video.map(line => line.split(",").at(-1));
  };
  assert.deepEqual(await frames(archived, false), await frames(source, true));
  console.log("PASS", seconds + "s ingest, 6s silent diary with unchanged video frames");

  const logout = await fetch(base + "logout", {
    method: "POST", headers: { authorization: "Bearer " + viewers[0] },
  });
  assert.equal(logout.status, 200);
  await logout.arrayBuffer();
  for (const url of revoke) {
    assert.equal((await fetch(url, { headers: { range: "bytes=0-1" } })).status, 403);
  }
  assert.equal((await fetch(new URL("smooth-6.ts", base + second.qualities.smooth), { method: "HEAD" })).status, 200);
  console.log("PASS master A/V decode, two viewer tickets, shared segments and per-request revocation");

  // Simulate two later windows from a camera that restarts its TS clock.
  // The complete signed VOD must decode across both cuts without losing frames.
  const film = async () => {
    const res = await fetch(base + "keeper?pet=razor", { headers: { authorization: "Bearer " + viewers[1] } });
    assert.equal(res.status, 200);
    const { reels } = await res.json();
    assert.equal(reels.length, 1);
    return reels[0];
  };
  const morning = await film();
  assert.equal(morning.story.height, height);
  for (const target of [12, 18]) {
    now += 4 * 3_600_000;
    for (let seq = 1; seq <= count / 2; seq++) await upload(seq);
    for (let i = 0; i < 100 && (await film()).seconds < target; i++) await wait(120);
    assert.equal((await film()).seconds, target);
  }
  const cut = await film();
  assert.equal(cut.id, morning.id);
  assert.equal(cut.story.frames.length, 3);
  for (const frame of cut.story.frames) {
    const res = await fetch(base + frame.path);
    assert.equal(res.status, 200);
    const jpg = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    assert.deepEqual([jpg.format, jpg.width, jpg.height], ["jpeg", width, height]);
  }
  const decoded = await ffmpeg("-protocol_whitelist", "http,tcp", "-i", base + cut.path,
    "-map", "0:v:0", "-map", "0:a:0?", "-fps_mode", "passthrough", "-f", "framecrc", "-");
  assert.equal(/^1,/m.test(decoded), false);
  const actual = decoded.split("\n").filter(line => line.startsWith("0,")).map(line => line.split(",").at(-1));
  const six = await frames(source, true);
  assert.deepEqual(actual, [...six, ...six, ...six]);
  console.log("PASS 18s daily story, three native JPEGs,", actual.length, "video frames, no audio");
} finally {
  server.closeAllConnections();
  server.close();
  await db.close();
  await rm(folder, { force: true, recursive: true });
}
