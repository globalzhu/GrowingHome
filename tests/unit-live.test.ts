import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import express from "express";
import { nonce, sign, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { liveRoom, mountUnitStream } from "../services/api/unit-live";

function mockRemux(t: TestContext, gate?: Promise<void>) {
  const inputs: Buffer[] = [];
  const command = t.mock.method(childProcess, "spawn", (_file: string, args: string[]) => {
    assert.ok(args.includes("-an"));
    assert.equal(args[args.indexOf("-c:v") + 1], "copy");
    const events = new EventEmitter();
    const proc = Object.assign(events, {
      stdin: new PassThrough(), stdout: new PassThrough(),
      kill: () => events.emit("close", 1),
    });
    const chunks: Buffer[] = [];
    proc.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    proc.stdin.once("finish", async () => {
      inputs.push(Buffer.concat(chunks));
      await gate;
      proc.stdout.end("video-only");
      proc.emit("close", 0);
    });
    return proc;
  });
  return { command, inputs };
}

test("authorized HLS stays available during diary work, loss and reconnect", async (t) => {
  const db = await database();
  t.after(() => db.close());
  let now = Date.UTC(2026, 0, 1);
  const kit = uuid(), channel = uuid(), sid = uuid(), uid = uuid();
  const camera = "GH-005-0001";
  const env = {
    local: false, secret: nonce(), now: () => now, staffKeys: {},
    mediaBase: "", mail: async () => {},
  };
  await db.tx(async (sql) => {
    await sql("insert into equipment_assets values($1,'GH-005',$2)", [
      camera, JSON.stringify({ state: "installed", inventory: { in_stock: true, condition: "normal" } }),
    ]);
    await sql("insert into gh_unit_kits values($1,1,$2)", [
      kit, JSON.stringify({ phase: "draft", parts: [{ asset: camera, role: "use" }] }),
    ]);
    await sql("insert into gh_unit_live values($1,$2,$3,true,1)", [kit, camera, channel]);
    await sql("insert into gh_unit_live_pages values('razor',$1)", [kit]);
    await sql("insert into users(id,nickname,guest,created_ms) values($1,'viewer',false,$2)", [uid, now]);
    await sql("insert into gh_app_accounts values('viewer@example.invalid',$1)", [uid]);
    await sql("insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$2,$3,$4,$5,$5)",
      [sid, uid, nonce(), nonce(), now + 3_600_000]);
  });
  const app = express();
  // This suite stubs the remux with opaque bytes. Use the matching SD
  // analysis result here. Real H.264 decoding is covered by diary-frames.
  mountUnitStream(app, db, env, async () => ({
    width: 854, height: 480, score: 30, motion: 0, frames: [],
  }));
  const listener = app.listen(0, "127.0.0.1");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/app/v1/";
  const raw = Buffer.alloc(188 * 2, 1);
  raw[0] = raw[188] = 0x47;
  const put = async (seq: number, body = raw, seconds = 2) => {
    const response = await fetch(base + "camera-ingest/" + channel + "/" + seq + "?duration=" + seconds, {
      method: "PUT",
      headers: {
        "content-type": "video/mp2t",
        authorization: "Bearer " + sign(env.secret, "unit-ingest:" + channel),
      },
      body: new Uint8Array(body),
    });
    await response.arrayBuffer();
    return response.status;
  };
  const room = () => db.tx((sql) => liveRoom(sql, env, "razor", sid));
  const publishedRoom = async () => {
    const current = await room();
    assert.equal(current.state, "live");
    assert.ok("path" in current);
    return current;
  };
  const putOK = async (seq: number) => assert.equal(await put(seq), 204);
  const shortBody = (seq: number) => {
    const body = Buffer.from(raw);
    body[4] = seq;
    return body;
  };
  const putShort = async (seq: number) => assert.equal(await put(seq, shortBody(seq), 1), 204);
  const bad = Buffer.from(raw);
  bad[188] = 0;
  assert.equal(await put(1, bad), 422);
  await putOK(1);
  assert.equal((await room()).state, "offline");
  await putOK(2);
  const live = await publishedRoom();
  const index = base + live.path;
  const segment = (seq: number) => new URL(seq + ".ts", index);
  const playlist = async () => (await fetch(index)).text();

  await t.test("a cold ladder keeps HD available and omits unready variants", async () => {
    assert.equal(live.qualities, undefined);
    assert.equal(live.fastPath, undefined);
    assert.equal((await fetch(new URL("fast.m3u8", index))).status, 503);
    const master = await fetch(new URL("auto.m3u8", index));
    assert.equal(master.status, 200);
    assert.deepEqual((await master.text()).match(/^[a-z]+\.m3u8$/gm), ["index.m3u8"]);
    const variant = await fetch(new URL("standard.m3u8", index));
    assert.equal(variant.status, 503);
    assert.equal(variant.headers.get("retry-after"), "1");
    assert.equal((await fetch(new URL("smooth-1.ts", index))).status, 404);
    assert.match(await playlist(), /#EXTINF:2\.000,\n2\.ts/);
  });

  await t.test("single ranges resume exact bytes and stale validators restart cleanly", async () => {
    const head = await fetch(segment(1), { method: "HEAD" });
    const tag = head.headers.get("etag");
    assert.ok(tag?.startsWith('"'));
    assert.equal(head.headers.get("content-length"), String(raw.length));
    assert.equal(head.headers.get("cache-control"), "private, no-store");
    assert.equal(head.headers.get("accept-ranges"), "bytes");
    assert.equal(head.headers.get("x-accel-buffering"), "no");
    const part = (range: string, validator = tag!) =>
      fetch(segment(1), { headers: { range, "if-range": validator } });
    const first = await part("bytes=0-15");
    assert.equal(first.status, 206);
    assert.equal(first.headers.get("content-range"), "bytes 0-15/376");
    const rest = await part("bytes=16-");
    assert.equal(rest.status, 206);
    assert.deepEqual(Buffer.concat([
      Buffer.from(await first.arrayBuffer()), Buffer.from(await rest.arrayBuffer()),
    ]), raw);
    const suffix = await part("bytes=-8");
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), raw.subarray(-8));
    const restart = await part("bytes=16-", '"old"');
    assert.equal(restart.status, 200);
    assert.deepEqual(Buffer.from(await restart.arrayBuffer()), raw);
    const outside = await part("bytes=376-");
    assert.equal(outside.status, 416);
    assert.equal(outside.headers.get("content-range"), "bytes */376");
  });

  await t.test("a blocked silent remux neither stalls ingest nor duplicates diary work", async (t) => {
    // Hold the first remux until the next window has been acknowledged.
    // This tests response ordering without relying on executable startup time.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { command } = mockRemux(t, gate);
    for (let n = 3; n <= 6; n++) await putOK(n);
    assert.match(await playlist(), /6\.ts\n$/);
    assert.equal(command.mock.callCount(), 1);
    release();
    const clips = () => db.tx((sql) => sql("select media from gh_keeper_segments order by ordinal"));
    for (let i = 0; i < 100 && !(await clips()).length; i++) await wait(20);
    assert.deepEqual((await clips()).map((r) => Buffer.from(r.media).toString()),
      Array(3).fill("video-only"));
    assert.equal(command.mock.callCount(), 3);
  });

  await t.test("retries, source rollback, discontinuity and bounded replay window", async () => {
    const previous = await playlist();
    await putOK(6);
    assert.equal(await put(5), 409);
    assert.equal(await playlist(), previous);
    await putOK(8);
    assert.match(await playlist(), /#EXT-X-DISCONTINUITY\n#EXTINF:2\.000,\n8\.ts/);
    for (let n = 9; n <= 14; n++) await putOK(n);
    const leadingGap = await playlist();
    assert.match(leadingGap, /#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-DISCONTINUITY-SEQUENCE:0\n#EXT-X-DISCONTINUITY\n/);
    assert.equal(leadingGap.match(/\.ts$/gm)?.length, 7);
    assert.equal((await fetch(segment(1))).status, 200);
    await putOK(15);
    assert.match(await playlist(), /#EXT-X-MEDIA-SEQUENCE:8\n#EXT-X-DISCONTINUITY-SEQUENCE:1\n#EXTINF:/);
    await putOK(16);
    assert.equal((await fetch(segment(1))).status, 404);
    now += 18_001;
    assert.equal((await room()).state, "offline");
    assert.equal((await fetch(index)).status, 503);
    await putOK(100);
    await putOK(101);
    assert.match(await playlist(), /#EXT-X-MEDIA-SEQUENCE:100\n/);
    assert.equal((await fetch(segment(16))).status, 404);
  });

  await t.test("fast original follows only a continuous one-second tail under the same ticket", async () => {
    const fast = new URL("fast.m3u8", index);
    const unavailable = async () => {
      assert.equal((await publishedRoom()).fastPath, undefined);
      assert.equal((await fetch(fast)).status, 503);
      assert.match(await playlist(), /^#EXT-X-TARGETDURATION:2$/m);
    };
    const available = async (start: number, end: number) => {
      const current = await publishedRoom();
      assert.ok(current.path && current.fastPath);
      assert.equal(current.fastPath, current.path.replace(/index\.m3u8$/, "fast.m3u8"));
      const response = await fetch(base + current.fastPath);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const text = await response.text();
      assert.match(text, /^#EXT-X-TARGETDURATION:1$/m);
      const files = Array.from({ length: end - start + 1 }, (_, i) => start + i + ".ts");
      assert.deepEqual(text.split("\n").filter(line => line && !line.startsWith("#")), files);
      assert.equal(text.match(/^#EXTINF:1\.000,$/gm)?.length, files.length);
      assert.deepEqual(Buffer.from(await (await fetch(segment(end))).arrayBuffer()), shortBody(end));
    };

    for (let n = 102; n <= 104; n++) await putShort(n);
    await unavailable();
    await putShort(105);
    await available(102, 105);
    assert.match(await playlist(), /#EXTINF:1\.000,\n105\.ts\n$/);
    for (let n = 107; n <= 109; n++) await putShort(n);
    await unavailable();
    await putShort(110);
    await available(107, 110);
    await putOK(111);
    await unavailable();
    assert.match(await playlist(), /#EXTINF:2\.000,\n111\.ts\n$/);
    for (let n = 112; n <= 126; n++) await putShort(n);
    await available(113, 126);
    assert.equal((await playlist()).match(/\.ts$/gm)?.length, 14);
  });

  await t.test("revocation still applies to retries, ranges and HEAD", async () => {
    const url = segment(126);
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    await db.tx((sql) => sql("delete from sessions where id=$1", [sid]));
    const requests: RequestInit[] = [
      { method: "HEAD" },
      { headers: { range: "bytes=0-1" } },
      { headers: { "if-none-match": head.headers.get("etag")! } },
    ];
    for (const options of requests) assert.equal((await fetch(url, options)).status, 403);
    assert.equal((await fetch(index)).status, 403);
    for (const file of ["fast.m3u8", "auto.m3u8", "balanced.m3u8", "smooth.m3u8", "standard-126.ts", "balanced-126.ts"]) {
      const response = await fetch(new URL(file, index), { headers: { range: "bytes=0-1" } });
      assert.equal(response.status, 403);
    }
  });

  await t.test("a gap cannot enter a new diary and a failed remux is retried", async (t) => {
    now += 86_400_000;
    const failed = t.mock.method(childProcess, "spawn", () => { throw Error("offline"); });
    for (const n of [0, 1, 3]) await putOK(n);
    assert.equal(failed.mock.callCount(), 0);
    for (const n of [4, 5, 6, 7, 8, 9]) await putOK(n);
    assert.equal(failed.mock.callCount(), 2);
    const reels = await db.tx((sql) => sql("select id from gh_keeper_reels"));
    assert.equal(reels.length, 1);
  });

  await t.test("a new publication never collects preceding private fragments", async (t) => {
    now += 86_400_000;
    const { command } = mockRemux(t);
    await db.tx(sql => sql("update gh_trial_pets set published=false where id='razor'"));
    await putOK(1);
    await putOK(2);
    await db.tx(sql => sql("update gh_trial_pets set published=true where id='razor'"));
    await putOK(3);
    assert.equal(command.mock.callCount(), 0);
  });

  await t.test("one-second capture archives six contiguous seconds as three silent pairs", async (t) => {
    now += 86_400_000;
    const { command, inputs } = mockRemux(t);
    for (const seq of [0, 1, 2, 3, 4, 6]) await putShort(seq);
    assert.equal(command.mock.callCount(), 0, "do not shorten a diary or bridge a gap");
    for (let seq = 7; seq <= 12; seq++) {
      if (seq === 10) await putOK(seq);
      else await putShort(seq);
    }
    assert.equal(command.mock.callCount(), 0, "do not combine different camera cadences");
    const start = now;
    for (let seq = 13; seq <= 18; seq++) {
      await putShort(seq);
      now += 1000;
    }
    const clips = () => db.tx((sql) => sql(
      "select durations,media from gh_keeper_reels r join gh_keeper_segments s on s.reel=r.id where r.at_ms=$1 order by ordinal",
      [start],
    ));
    for (let i = 0; i < 100 && !(await clips()).length; i++) await wait(20);
    const rows = await clips();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0].durations, [2, 2, 2]);
    assert.deepEqual(rows.map(row => Buffer.from(row.media).toString()), Array(3).fill("video-only"));
    assert.deepEqual(inputs, [13, 15, 17].map(seq => Buffer.concat([shortBody(seq), shortBody(seq + 1)])));
    const [memory] = await db.tx((sql) => sql(
      "select detail from gh_keeper_memory where kind='reel' and kit_id=$1 and observed_ms=$2", [kit, start],
    ));
    assert.equal(memory.detail.seconds, 6);
  });
});
