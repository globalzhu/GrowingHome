import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { nonce, sha, sign, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { mountMobile } from "../services/api/mobile";
import { mountUnitStream } from "../services/api/unit-live";

test("live social sessions follow the authorized broadcast, not a pet card or a device", async (t) => {
  const db = await database();
  t.after(() => db.close());
  let now = Date.UTC(2026, 0, 1);
  const env = {
    now: () => now, secret: nonce(), local: false, staffKeys: {}, mediaBase: "",
    mail: async () => assert.fail("unexpected mail"),
    toy: async () => assert.fail("gifts cannot trigger devices"),
  };
  const member = (nickname: string) => ({
    id: uuid(), sid: uuid(), uid: uuid(), token: nonce(), visit: uuid(), nickname,
  });
  const host = member("橘子的朋友"), viewer = member("泡泡"), guest = member("13123456789");
  const otherDevice = { ...viewer, token: nonce(), sid: uuid(), visit: uuid() };
  const channel = uuid(), other = uuid();
  await db.tx(async (sql) => {
    for (const m of [host, viewer, guest]) {
      await sql("insert into users(id,nickname,guest,created_ms) values($1,'private',false,$2)", [m.uid, now]);
      await sql("insert into gh_app_accounts values($1,$2)", [m.uid + "@example.invalid", m.uid]);
      await sql("insert into gh_trial_profiles values($1,$2,$3)", [m.id, m.uid, m.nickname]);
    }
    for (const m of [host, viewer, guest, otherDevice])
      await sql("insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values ($1,$2,$3,$4,$5,$5)",
        [m.sid, m.uid, sha("gh-mobile-v1:" + m.token), nonce(), now + 3_600_000]);
    for (const c of [channel, other]) {
      const camera = c === channel ? "GH-005-0001" : "GH-005-0002", kit = uuid();
      await sql("insert into equipment_assets values($1,'GH-005',$2)", [
        camera, JSON.stringify({ state: "installed", inventory: { in_stock: true, condition: "normal" } }),
      ]);
      await sql("insert into gh_unit_kits values($1,1,$2)", [
        kit, JSON.stringify({ phase: "draft", parts: [{ asset: camera, role: "use" }] }),
      ]);
      await sql("insert into gh_unit_live values($1,$2,$3,true,1)", [kit, camera, c]);
      for (const pet of c === channel ? ["razor", "painted-2"] : ["guppy"])
        await sql("insert into gh_unit_live_pages values($1,$2)", [pet, kit]);
    }
    await sql("update gh_trial_pets set adopter=$1 where id='razor'", [host.id]);
  });

  const app = express();
  app.use(express.json());
  mountUnitStream(app, db, env);
  mountMobile(app, db, env);
  const listener = app.listen(0, "127.0.0.1");
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/app/v1/";
  const start = async (id: string) => {
    const body = new Uint8Array(376);
    body[0] = body[188] = 0x47;
    for (const seq of [1, 2]) {
      const res = await fetch(base + "camera-ingest/" + id + "/" + seq + "?duration=2", {
        method: "PUT", body,
        headers: { "Content-Type": "video/mp2t", Authorization: "Bearer " + sign(env.secret, "unit-ingest:" + id) },
      });
      assert.equal(res.status, 204);
    }
  };
  const post = async (m: typeof host, input: object = {}, status = 200) => {
    const res = await fetch(base + "live-social", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + m.token },
      body: JSON.stringify({ kind: "watch", channel, visit: m.visit, pet: "razor", ...input }),
    });
    const data = await res.text();
    assert.equal(res.status, status, data);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    for (const secret of [host.uid, host.sid, viewer.uid, viewer.sid, "example.invalid", guest.nickname])
      assert.equal(data.includes(secret), false);
    return JSON.parse(data);
  };

  await t.test("signed-in, published, currently live and matching channel only", async () => {
    await post({ ...host, token: "" }, {}, 401);
    await post(host, {}, 409);
    await start(channel);
    await start(other);
    await post(host, { channel: other }, 409);
    await post(host, { pet: "guppy" }, 409);
    await post(host, { host: true }, 422);
    const first = await post(host, { visit: host.visit.toUpperCase() });
    assert.equal(first.viewers, 1);
    assert.deepEqual(first.me, { id: host.id, nickname: host.nickname, host: true });
    assert.equal((await post(viewer)).viewers, 2);
    assert.equal((await post(otherDevice)).viewers, 2);
    const crowd = await post(guest, { pet: "painted-2" });
    assert.equal(crowd.viewers, 3);
    assert.equal(crowd.audience.length, 3);
    assert.equal(crowd.me.host, false);
  });

  await t.test("public identity, reply, idempotent gift and hearts are shared only within a channel", async () => {
    const say = { kind: "text", text: " 好可爱呀🐾 ", request: uuid() };
    const first = await post(viewer, say);
    assert.equal(first.messages[0].text, "好可爱呀🐾");
    assert.deepEqual(first.messages[0].author, first.me);
    assert.deepEqual(await post(viewer, say), first);
    await post(viewer, { ...say, text: "冲突" }, 409);
    await post(otherDevice, { ...say, request: uuid() }, 429);
    const reply = { kind: "text", request: uuid(), text: "谢谢！", replyTo: first.messages[0].id };
    const answer = await post(host, reply);
    assert.deepEqual(answer.messages[1].reply, first.me);
    assert.equal(answer.messages[1].author.host, true);
    const gift = { kind: "gift", gift: "flower", request: uuid() };
    const [a, b] = await Promise.all([post(viewer, gift), post(viewer, gift)]);
    assert.deepEqual(a.messages, b.messages);
    assert.equal(a.messages.length, 3);
    const heart = { kind: "heart", request: uuid() };
    await post(viewer, heart);
    assert.equal((await post(viewer, heart)).hearts, 1);
    const following = await post(guest, { pet: "painted-2" });
    assert.equal(following.hearts, 1);
    assert.equal(following.messages[2].gift, "flower");
    const second = await post(viewer, { channel: other, pet: "guppy" });
    assert.deepEqual(second.messages, []);
    assert.equal(second.hearts, 0);
    assert.equal(second.viewers, 1);
    assert.equal((await post(host, { channel: other, pet: "guppy" })).me.host, false);
    await post(host, { channel: other, pet: "guppy", ...reply }, 409);
  });

  await t.test("rejects unsafe payloads and respects mutes, blocks, bans and changing roles", async () => {
    for (const text of ["\u200d", "a\nb", "去死", "a@example.invalid", "13800138000", "🐾".repeat(121)])
      await post(viewer, { kind: "text", request: uuid(), text }, 422);
    await post(viewer, { kind: "gift", gift: "feed", request: uuid() }, 422);
    await post(viewer, { kind: "gift", gift: "flower", amount: 1, request: uuid() }, 422);
    await db.tx(async sql => {
      await sql("insert into community_mutes values($1,$2,'moderated','staff',$3)", [guest.uid, now + 1000, now]);
      await sql("insert into hidden_authors values ($1,$2)", [host.uid, viewer.uid]);
      await sql("update gh_trial_pets set adopter=null where id='razor'");
    });
    await post(guest, { kind: "heart", request: uuid() }, 403);
    assert.equal((await post(host)).me.host, false);
    assert.equal((await post(host)).messages.length, 1);
    assert.equal((await post(host)).messages[0].reply, undefined);
    assert.equal((await post(viewer)).viewers, 2);
    await db.tx(async sql => {
      await sql("delete from hidden_authors where user_id=$1", [host.uid]);
      await sql("insert into customer_bans values($1,$2,'staff','test')", [host.uid, now]);
    });
    await post(host, {}, 401);
    const visible = await post(viewer);
    assert.equal(visible.messages.length, 3);
    assert.equal(visible.viewers, 2);
    now += 1100;
    await post(guest, { kind: "text", request: uuid(), text: "🐾".repeat(120) });
  });

  await t.test("leave survives late heartbeats; logout, timeout and source restart clear presence", async () => {
    const next = { ...guest, visit: uuid() };
    await post(next);
    assert.equal((await post(guest, { kind: "leave" })).viewers, 2);
    await post(guest, {}, 409);
    assert.equal((await post(next, { kind: "leave" })).viewers, 1);
    await post(next, {}, 409);
    await post(next, { kind: "heart", request: uuid() }, 409);
    const fresh = { ...guest, visit: uuid() };
    await post(fresh);
    await db.tx(sql => sql("delete from sessions where id=$1", [fresh.sid]));
    assert.equal((await post(viewer)).viewers, 1);
    await post(fresh, {}, 401);
    now += 12_001;
    assert.equal((await post(viewer, { kind: "leave" })).viewers, 0);
    now += 6000;
    await post(otherDevice, {}, 409);
    await start(channel);
    const newShow = await post(otherDevice);
    assert.equal(newShow.hearts, 0);
    assert.deepEqual(newShow.messages, []);
    await db.tx(sql => sql("update gh_trial_pets set published=false where id='razor'"));
    await post(otherDevice, {}, 409);
    await db.tx(sql => sql("update gh_unit_live set enabled=false where channel=$1", [channel]));
    await post(otherDevice, { pet: "painted-2" }, 409);
  });
});
