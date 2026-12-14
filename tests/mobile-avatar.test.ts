import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { avatarBytes, avatarPreset } from "../packages/contracts/mobile-account";
import { nonce, sha, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { server } from "../services/api/server";

test("mobile avatars are current, authenticated and shared across profile surfaces", async t => {
  let now = Date.now();
  const db = await database();
  const media = await mkdtemp(join(tmpdir(), "gh-avatar-"));
  const origin = "https://mobile.example.invalid";
  const app = await server(db, {
    now: () => now, local: false, secret: nonce(), staffKeys: {}, mediaBase: origin + "/media",
    mail: async () => assert.fail("unexpected mail"),
  }, media, { staffOrigin: origin, mobile: true });
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(media, { force: true, recursive: true });
  });
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl() + "/app/v1/";
  const member = (nickname: string) => ({ uid: uuid(), id: uuid(), token: nonce(), nickname });
  const owner = member("橘子的朋友"), viewer = member("泡泡");
  await db.tx(async sql => {
    for (const m of [owner, viewer]) {
      await sql("insert into users(id,nickname,guest,created_ms) values($1,'private',false,$2)", [m.uid, now]);
      await sql("insert into gh_app_accounts values($1,$2)", [m.uid + "@example.invalid", m.uid]);
      await sql("insert into gh_trial_profiles values($1,$2,$3)", [m.id, m.uid, m.nickname]);
      await sql("insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values ($1,$2,$3,$4,$5,$5)",
        [uuid(), m.uid, sha("gh-mobile-v1:" + m.token), nonce(), now + 3_600_000]);
    }
    await sql("update gh_trial_pets set adopter=$1 where id='razor'", [owner.id]);
  });

  const call = async (path: string, status: number, token?: string, body?: object) => {
    const response = await new Promise<{ status?: number; bytes: Buffer; headers: IncomingHttpHeaders }>((resolve, reject) => {
      const req = request(base + path, {
        method: body ? "POST" : "GET",
        headers: { Host: "mobile.example.invalid", Origin: origin, "Content-Type": "application/json",
          ...(token && { Authorization: "Bearer " + token }) },
      }, res => {
        const data: Buffer[] = [];
        res.on("data", bytes => data.push(bytes));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(data) }));
      });
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
    assert.equal(response.status, status, path);
    assert.match(response.headers["cache-control"] ?? "", /no-store/);
    return response;
  };
  const json = async (...args: Parameters<typeof call>) => JSON.parse((await call(...args)).bytes.toString());
  const path = "account/avatar";
  const ref = (avatar: string) => path + "/" + avatar.slice("photo:".length);
  const identity = () => ({ id: owner.id, nickname: owner.nickname });
  const me = async () => (await json("home", 200, owner.token)).me;
  const visible = async () => (await json("home", 200, viewer.token)).groups.find((p: any) => p.id === "razor").owner;

  await t.test("defaults, strict presets, nickname and private conversations", async () => {
    assert.deepEqual(await me(), identity());
    await call(path, 401, undefined, { avatar: "preset:dog" });
    for (const invalid of [{}, { avatar: "preset:bird" }, { avatar: "photo:" + uuid() },
      { avatar: null, id: viewer.id }, { avatar: "preset:cat", jpeg: "AA==" }])
      await call(path, 422, owner.token, invalid);
    const revision = (await json("publication", 200)).revision;
    for (const avatar of avatarPreset.options)
      assert.deepEqual(await json(path, 200, owner.token, { avatar }), { ...identity(), avatar });
    const avatar = "preset:cat";
    await call(path, 200, owner.token, { avatar });
    owner.nickname = "小猫的朋友";
    const expected = { ...identity(), avatar };
    assert.deepEqual(await json("account/nickname", 200, owner.token, { nickname: owner.nickname }), expected);
    assert.notEqual((await json("publication", 200)).revision, revision);
    assert.deepEqual(await me(), expected);
    assert.deepEqual(await visible(), expected);
    assert.equal((await json("feed", 200)).groups.find((p: any) => p.id === "razor").owner, null);
    const sent = await json("send", 200, viewer.token, { peer: owner.id, text: "你好", request: uuid() });
    assert.deepEqual(sent.peer, expected);
    assert.equal((await json("home", 200, viewer.token)).threads[0].avatar, avatar);
    assert.deepEqual(await json(path, 200, owner.token, { avatar: null }), identity());
    assert.deepEqual(await visible(), identity());
  });

  const raw = await sharp(randomBytes(256 * 256 * 3), { raw: { width: 256, height: 256, channels: 3 } })
    .withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer();
  const photo = { jpeg: raw.toString("base64") };
  assert.ok(raw.length > 32 * 1024 && raw.length < avatarBytes);
  let current = "";
  await t.test("a dedicated body limit accepts 256px JPEGs, strips metadata and rejects malformed uploads", async () => {
    await call("account/nickname", 413, owner.token, photo);
    await call(path, 413, owner.token, { jpeg: "x".repeat(141 * 1024) });
    const value = await json(path, 200, owner.token, photo);
    assert.match(value.avatar, /^photo:[0-9a-f-]{36}$/);
    current = ref(value.avatar);
    assert.deepEqual(value, { ...identity(), avatar: value.avatar });
    assert.deepEqual(await me(), value);
    assert.deepEqual(await visible(), value);
    assert.deepEqual((await json("chat", 200, viewer.token, { peer: owner.id })).peer, value);
    await call(current, 401);
    await call(current, 401, nonce());
    await call(path + "/" + uuid(), 404, viewer.token);
    const response = await call(current, 200, viewer.token);
    assert.equal(response.headers["content-type"], "image/jpeg");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.notDeepEqual(response.bytes, raw);
    const meta = await sharp(response.bytes).metadata();
    assert.equal(meta.width, 256);
    assert.equal(meta.height, 256);
    assert.equal(meta.exif, undefined);
    assert.equal(meta.icc, undefined);
    assert.equal(meta.orientation, undefined);
    const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: "red" } }).png().toBuffer();
    const bad = [Buffer.alloc(avatarBytes + 1), png,
      await sharp(raw).resize(255, 256, { fit: "fill" }).jpeg().toBuffer(), raw.subarray(0, 80), Buffer.from([255,216,255,217])];
    for (const bytes of bad) await call(path, 422, owner.token, { jpeg: bytes.toString("base64") });
    await call(path, 422, owner.token, { jpeg: "!" + photo.jpeg });
    assert.deepEqual(await me(), value);
  });

  await t.test("blocking, account withdrawal, session revocation and replacement invalidate photo access", async () => {
    await db.tx(sql => sql("insert into hidden_authors values($1,$2)", [owner.uid, viewer.uid]));
    await call(current, 404, viewer.token);
    await call(current, 200, owner.token);
    assert.equal((await visible()).avatar, undefined);
    await db.tx(async sql => {
      await sql("delete from hidden_authors");
      await sql("insert into customer_bans values($1,$2,'test','test')", [owner.uid, now]);
    });
    await call(current, 404, viewer.token);
    await db.tx(async sql => {
      await sql("delete from customer_bans");
      await sql("update users set deletion_ms=$2 where id=$1", [owner.uid, now]);
    });
    await call(current, 404, viewer.token);
    await db.tx(sql => sql("update users set deletion_ms=null where id=$1", [owner.uid]));
    const replacement = await json(path, 200, owner.token, photo);
    await call(current, 404, viewer.token);
    const version = ref(replacement.avatar);
    assert.notEqual(version, current);
    await call(version, 200, viewer.token);
    await call("logout", 200, viewer.token, {});
    await call(version, 401, viewer.token);
    await call(path, 200, owner.token, { avatar: "preset:lion" });
    await call(version, 404, owner.token);
    const after = await json(path, 200, owner.token, photo);
    await call(path, 200, owner.token, { avatar: null });
    await call(ref(after.avatar), 404, owner.token);
    assert.deepEqual(await db.tx(sql => sql("select 1 from gh_mobile_avatars")), []);
    now += 60_001;
    for (let n = 0; n < 10; n++) await call(path, 422, owner.token, { jpeg: "bad" });
    assert.deepEqual(await json(path, 429, owner.token, photo), { code: "SLOW_DOWN" });
    now += 60_001;
    await call(path, 200, owner.token, photo);
  });
});
