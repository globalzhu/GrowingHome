import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import express from "express";
import { nonce, sign, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { liveRoom, mountUnitStream } from "../services/api/unit-live";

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
  mountUnitStream(app, db, env);
  const listener = app.listen(0, "127.0.0.1");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/app/v1/";
  const raw = Buffer.alloc(188 * 2, 1);
  raw[0] = raw[188] = 0x47;
  const put = async (seq: number, body = raw) => {
    const response = await fetch(base + "camera-ingest/" + channel + "/" + seq + "?duration=2", {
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
  const putOK = async (seq: number) => assert.equal(await put(seq), 204);
  const bad = Buffer.from(raw);
  bad[188] = 0;
  assert.equal(await put(1, bad), 422);
  await putOK(1);
  assert.equal((await room()).state, "offline");
  await putOK(2);
  const live = await room();
  assert.equal(live.state, "live");
  const index = base + live.path;
  const segment = (seq: number) => new URL(seq + ".ts", index);
  const playlist = async () => (await fetch(index)).text();

  await t.test("a cold ladder keeps HD available and omits unready variants", async () => {
    assert.equal(live.qualities, undefined);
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
    const command = t.mock.method(childProcess, "spawn", (_file: string, args: string[]) => {
      assert.ok(args.includes("-an"));
      const events = new EventEmitter();
      const proc = Object.assign(events, {
        stdin: new PassThrough(), stdout: new PassThrough(),
        kill: () => events.emit("close", 1),
      });
      proc.stdin.once("finish", async () => {
        await gate;
        proc.stdout.end("video-only");
        proc.emit("close", 0);
      });
      return proc;
    });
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

  await t.test("revocation still applies to retries, ranges and HEAD", async () => {
    const url = segment(100);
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
    for (const file of ["auto.m3u8", "balanced.m3u8", "smooth.m3u8", "standard-100.ts", "balanced-100.ts"]) {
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
});
