import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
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
  const host = member("橘子的朋友"), viewer = member("泡泡"), guest = member("13123456789"), fourth = member("球球");
  const otherDevice = { ...viewer, token: nonce(), sid: uuid(), visit: uuid() };
  const channel = uuid(), other = uuid(), primaryKit = uuid(), secondKit = uuid();
  await db.tx(async (sql) => {
    for (const m of [host, viewer, guest, fourth]) {
      await sql("insert into users(id,nickname,guest,created_ms) values($1,'private',false,$2)", [m.uid, now]);
      await sql("insert into gh_app_accounts values($1,$2)", [m.uid + "@example.invalid", m.uid]);
      await sql("insert into gh_trial_profiles values($1,$2,$3)", [m.id, m.uid, m.nickname]);
    }
    for (const m of [host, viewer, guest, fourth, otherDevice])
      await sql("insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values ($1,$2,$3,$4,$5,$5)",
        [m.sid, m.uid, sha("gh-mobile-v1:" + m.token), nonce(), now + 3_600_000]);
    for (const c of [channel, other]) {
      const camera = c === channel ? "GH-005-0001" : "GH-005-0002", kit = c === channel ? primaryKit : secondKit;
      await sql("insert into equipment_assets values($1,'GH-005',$2)", [
        camera, JSON.stringify({ state: "installed", inventory: { in_stock: true, condition: "normal" } }),
      ]);
      await sql("insert into gh_unit_kits values($1,1,$2)", [
        kit, JSON.stringify({ phase: "draft", unit: { name: "private-inventory-name" }, parts: [{ asset: camera, role: "use" }] }),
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
    for (const secret of [primaryKit, secondKit, "private-inventory-name", host.uid, host.sid, viewer.uid, viewer.sid, "example.invalid", guest.nickname])
      assert.equal(data.includes(secret), false);
    return JSON.parse(data);
  };
  const directory = async (m: typeof host) => {
    const res = await fetch(base + "live-directory", { headers: { Authorization: "Bearer " + m.token } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    const data = await res.text();
    for (const secret of [channel, primaryKit, secondKit, "private-inventory-name", host.uid, host.sid, viewer.uid, viewer.sid, "example.invalid", guest.nickname])
      assert.equal(data.includes(secret), false);
    return JSON.parse(data).rooms;
  };
  const feed = async (m: typeof host, kind?: string, group = "razor", patch = false) => {
    const res = await fetch(base + (kind ? "interact" : "home"), {
      method: kind ? "POST" : "GET",
      headers: { Authorization: "Bearer " + m.token, "Content-Type": "application/json",
        ...(patch ? { "X-GH-Catalog": "window-v1" } : {}) },
      body: kind ? JSON.stringify({ kind, group }) : undefined,
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  await t.test("signed-in, published, currently live and matching channel only", async () => {
    await post({ ...host, token: "" }, {}, 401);
    await post(host, {}, 409);
    await start(channel);
    await start(other);
    assert.equal((await fetch(base + "live-directory")).status, 401);
    for (const room of await directory(viewer)) {
      assert.equal(room.viewers, 0);
      assert.equal(room.hearts, 0);
      assert.equal(room.gifts, 0);
      assert.deepEqual(room.leaders, []);
      assert.deepEqual(room.audience, []);
    }
    await post(host, { channel: other }, 409);
    await post(host, { pet: "guppy" }, 409);
    await post(host, { host: true }, 422);
    const first = await post(host, { visit: host.visit.toUpperCase() });
    assert.equal(first.viewers, 1);
    assert.deepEqual(first.me, { id: host.id, nickname: host.nickname, host: true });
    assert.equal(first.now, now);
    assert.equal(first.following, false);
    assert.equal(first.title, "栗子、青团");
    assert.deepEqual(first.activity, [{ id: first.activity[0].id, at: now, kind: "join", author: first.me }]);
    assert.deepEqual((await post(host)).activity, first.activity);
    assert.equal((await post(viewer)).viewers, 2);
    assert.equal((await post(otherDevice)).viewers, 2);
    const crowd = await post(guest, { pet: "painted-2" });
    assert.equal(crowd.viewers, 3);
    assert.equal(crowd.audience.length, 3);
    assert.equal(crowd.me.host, false);
    assert.equal(crowd.activity.length, 3);
    assert.equal(crowd.activity.filter((a: any) => a.author.id === viewer.id).length, 1);
    assert.deepEqual(crowd.messages, []);
    assert.equal((await post(fourth)).viewers, 4);
    const [busy, quiet] = await directory(host);
    assert.equal(busy.viewers, 4);
    assert.equal(busy.title, first.title);
    assert.equal(busy.unit, sign(env.secret, "live-unit:" + primaryKit));
    assert.notEqual(busy.unit, quiet.unit);
    assert.equal(busy.following, false);
    assert.equal(busy.audience.length, 3);
    assert.deepEqual(busy.pets[0], {
      id: "razor", name: "栗子", species: "剃刀龟", portrait: "dawn", following: false,
    });
    assert.equal(quiet.viewers, 0);
    assert.deepEqual(Object.keys(busy.audience[0]).sort(), ["host", "id", "nickname"]);
    await post(fourth, { kind: "leave" });
  });

  await t.test("public identity, reply, idempotent gift and hearts are shared only within a channel", async () => {
    const say = { kind: "text", text: " 好可爱呀🐾 ", request: uuid() };
    const first = await post(viewer, say);
    assert.equal(first.messages[0].text, "好可爱呀🐾");
    assert.equal(first.messages[0].at, first.now);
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
    assert.equal(following.gifts, 1);
    assert.deepEqual(following.leaders, [{ person: first.me, score: 2 }]);
    assert.equal(following.messages[2].gift, "flower");
    const second = await post(viewer, { channel: other, pet: "guppy" });
    assert.deepEqual(second.messages, []);
    assert.equal(second.hearts, 0);
    assert.deepEqual(second.leaders, []);
    assert.equal(second.viewers, 1);
    assert.equal((await post(host, { channel: other, pet: "guppy" })).me.host, false);
    await post(host, { channel: other, pet: "guppy", ...reply }, 409);
  });

  await t.test("one unit follow is shared by sibling pages, the feed and the directory", async () => {
    const follow = { kind: "follow", request: uuid() };
    const sibling = { pet: "painted-2" };
    const announcements = (snapshot: any) => snapshot.activity.filter((x: any) => x.kind === "follow");
    const before = await post(host);
    const [a, b] = await Promise.all([post(viewer, follow), post(viewer, { ...follow, ...sibling })]);
    assert.equal(a.following, true);
    assert.deepEqual(a, b);
    const home = await feed(otherDevice);
    assert.deepEqual(home.groups.filter((g: any) => g.following).map((g: any) => g.id), ["razor", "painted-2"]);
    assert.equal(home.messages.length, 1);
    assert.match(home.messages[0].body, /^已关注栗子、青团/);
    const [current, otherRoom] = await directory(otherDevice);
    assert.equal(current.hearts, 1);
    assert.equal(current.gifts, 1);
    assert.deepEqual(current.leaders, [{ person: a.me, score: 2 }]);
    assert.equal(otherRoom.hearts, 0);
    assert.equal(otherRoom.following, false);
    assert.equal(current.following, true);
    assert.ok(current.pets.every((p: any) => p.following));
    assert.equal((await directory(host))[0].following, false);
    const fromSibling = await post(guest, sibling);
    assert.equal(fromSibling.following, false);
    assert.deepEqual(fromSibling.messages, before.messages);
    assert.deepEqual(announcements(fromSibling), [
      { kind: "follow", text: current.title, author: a.me, at: now, id: announcements(a)[0].id },
    ]);
    await post(viewer, { ...follow, kind: "unfollow" }, 409);
    const again = await post(otherDevice, { ...sibling, kind: "follow", request: uuid() });
    assert.deepEqual(announcements(again), announcements(a));
    assert.equal((await feed(viewer)).messages.length, 1);
    const removed = await post(viewer, { ...sibling, kind: "unfollow", request: uuid() });
    assert.equal(removed.following, false);
    assert.deepEqual(announcements(removed), []);
    assert.equal((await post(viewer, follow)).following, false);
    assert.ok((await directory(viewer))[0].pets.every((p: any) => !p.following));
    const ordinary = await feed(otherDevice, "follow", sibling.pet, true);
    assert.equal(ordinary.catalogMode, "patch");
    assert.deepEqual(ordinary.groups.map((g: any) => g.id).sort(), ["painted-2", "razor"]);
    assert.ok(ordinary.groups.every((g: any) => g.following));
    assert.equal(ordinary.messages.length, 2);
    const existing = await post(viewer, { kind: "follow", request: uuid() });
    assert.equal(existing.following, true);
    assert.deepEqual(announcements(existing), []);
    assert.equal((await feed(viewer)).messages.length, 2);
    const unfollow = await feed(viewer, "unfollow", "razor", true);
    assert.equal(unfollow.groups.length, 2);
    assert.ok(unfollow.groups.every((g: any) => !g.following));
    assert.equal((await post(otherDevice, sibling)).following, false);
    const companion = await post(guest, { kind: "follow", ...sibling, request: uuid() });
    assert.equal(companion.following, true);
    assert.equal(announcements(companion)[0].text, current.title);
    assert.equal((await post(guest)).following, true);
    await post(guest, { kind: "follow", pet: "guppy", request: uuid() }, 409);
    await feed(guest, "unfollow");
    await feed(guest, "follow");
    assert.deepEqual(announcements(await post(viewer)), []);
  });

  await t.test("leaders count free gifts and hearts per account, with stable ties and current public profiles", async () => {
    const room = { channel: other, pet: "guppy" };
    const heart = () => ({ ...room, kind: "heart", request: uuid() });
    const gift = () => ({ ...room, kind: "gift", gift: "fish", request: uuid() });
    await post(host, { ...gift(), score: 10 }, 422);
    await post(host, heart());
    await post(guest, gift());
    const entered = { ...fourth, visit: uuid() };
    await post(entered, heart());
    await post(entered, { ...room, kind: "leave" });
    await post(viewer, heart());
    const twoDevices = await post(otherDevice, gift());
    assert.equal(twoDevices.hearts, 3);
    assert.equal(twoDevices.gifts, 2);
    assert.deepEqual(twoDevices.leaders.map((row: any) => [row.person.id, row.score]),
      [[viewer.id, 2], [host.id, 1], [guest.id, 1]]);
    assert.equal(twoDevices.leaders[1].person.host, false);
    assert.deepEqual((await directory(host))[1].leaders, twoDevices.leaders);
    await db.tx(sql => sql("update gh_trial_profiles set nickname='新昵称' where public_id=$1", [viewer.id]));
    assert.equal((await directory(host))[1].leaders[0].person.nickname, "新昵称");
    assert.equal((await post(guest, room)).leaders[0].person.nickname, "新昵称");
  });

  await t.test("a profile change refreshes identities on the live roster, history, replies and leaderboard", async () => {
    const set = async (avatar: string | null) => {
      const res = await fetch(base + "account/avatar", {
        method: "POST", headers: { Authorization: "Bearer " + viewer.token, "Content-Type": "application/json" },
        body: JSON.stringify({ avatar }),
      });
      assert.equal(res.status, 200);
      await res.json();
    };
    await set("preset:cat");
    const snapshot = await post(otherDevice);
    assert.equal(snapshot.me.avatar, "preset:cat");
    assert.equal(snapshot.audience.find((p: any) => p.id === viewer.id).avatar, "preset:cat");
    assert.equal(snapshot.messages[0].author.avatar, "preset:cat");
    assert.equal(snapshot.messages[1].reply.avatar, "preset:cat");
    assert.equal(snapshot.activity.find((a: any) => a.author.id === viewer.id).author.avatar, "preset:cat");
    assert.equal((await directory(host))[0].leaders[0].person.avatar, "preset:cat");
    await set(null);
    assert.equal((await post(host)).messages[0].author.avatar, undefined);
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
    await post(guest, { kind: "follow", request: uuid() }, 403);
    assert.equal((await post(host)).me.host, false);
    assert.equal((await post(host)).messages.length, 1);
    assert.equal((await post(host)).messages[0].reply, undefined);
    assert.equal((await post(viewer)).viewers, 2);
    assert.equal((await directory(viewer))[0].viewers, 2);
    const restricted = await directory(host);
    assert.deepEqual(restricted[0].leaders, []);
    assert.deepEqual(restricted[1].leaders.map((row: any) => row.person.id), [host.id, fourth.id]);
    assert.deepEqual((await post(host, { channel: other, pet: "guppy" })).leaders, restricted[1].leaders);
    assert.equal((await post(viewer)).activity.some((a: any) => a.author.id === host.id), false);
    await db.tx(async sql => {
      await sql("delete from hidden_authors where user_id=$1", [host.uid]);
      await sql("insert into customer_bans values($1,$2,'staff','test')", [host.uid, now]);
    });
    await post(host, {}, 401);
    assert.deepEqual((await directory(viewer))[1].leaders.map((row: any) => row.person.id), [viewer.id, fourth.id]);
    const visible = await post(viewer);
    assert.equal(visible.messages.length, 3);
    assert.equal(visible.viewers, 2);
    now += 1100;
    await post(guest, { kind: "text", request: uuid(), text: "🐾".repeat(120) });
  });

  await t.test("leave survives late heartbeats; logout, timeout and source restart clear presence", async () => {
    const activity = (await post(guest)).activity;
    const next = { ...guest, visit: uuid() };
    assert.deepEqual((await post(next)).activity, activity);
    assert.equal((await post(guest, { kind: "leave" })).viewers, 2);
    await post(guest, {}, 409);
    assert.equal((await post(next, { kind: "leave" })).viewers, 1);
    await post(next, {}, 409);
    await post(next, { kind: "heart", request: uuid() }, 409);
    const fresh = { ...guest, visit: uuid() };
    assert.deepEqual((await post(fresh)).activity, activity);
    await db.tx(sql => sql("delete from sessions where id=$1", [fresh.sid]));
    assert.equal((await post(viewer)).viewers, 1);
    await post(fresh, {}, 401);
    await post(viewer, { kind: "follow", request: uuid() });
    assert.equal((await directory(otherDevice))[0].viewers, 1);
    now += 12_001;
    const [quiet] = await directory(otherDevice);
    assert.equal(quiet.viewers, 0);
    assert.equal(quiet.leaders[0].score, 2);
    assert.deepEqual((await post(viewer)).activity, []);
    assert.equal((await post(viewer, { kind: "leave" })).viewers, 0);
    now += 6000;
    await post(otherDevice, {}, 409);
    await start(channel);
    const newShow = await post(otherDevice);
    assert.equal(newShow.following, true);
    assert.deepEqual(newShow.activity.map((event: any) => event.kind), ["join"]);
    assert.equal(newShow.hearts, 0);
    assert.equal(newShow.gifts, 0);
    assert.deepEqual(newShow.leaders, []);
    assert.deepEqual(newShow.messages, []);
    await db.tx(sql => sql("update gh_trial_pets set published=false where id='razor'"));
    const [single] = await directory(otherDevice);
    assert.deepEqual(single.pets.map((p: any) => p.id), ["painted-2"]);
    assert.equal(single.title, "青团");
    assert.equal(single.following, true);
    await post(otherDevice, {}, 409);
    const rotated = uuid();
    await db.tx(sql => sql("update gh_unit_live set channel=$2 where channel=$1", [channel, rotated]));
    await post(otherDevice, { pet: "painted-2" }, 409);
    await start(rotated);
    const [changed] = await directory(otherDevice);
    assert.equal(changed.unit, single.unit);
    assert.equal(changed.following, true);
    await db.tx(sql => sql("update gh_unit_live set enabled=false where channel=$1", [rotated]));
    await post(otherDevice, { pet: "painted-2", channel: rotated }, 409);
    assert.equal((await feed(otherDevice)).groups.find((p: any) => p.id === "painted-2").following, true);
  });
});

test("110 → 111 atomically merges only bound follows, including later imports and rebindings", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const dir = new URL("../services/api/migrations/", import.meta.url);
  const migration = (name: string) => readFileSync(new URL(name, dir), "utf8");
  for (const name of readdirSync(dir).filter(n => n.endsWith(".sql") && n < "111").sort())
    await db.exec(migration(name));
  await db.exec(`
    insert into users(id,nickname,guest,created_ms) values('user','泡泡',false,0);
    insert into gh_unit_kits values('A',1,'{}'),('B',1,'{}');
    insert into gh_unit_live values('A',null,gen_random_uuid(),false,1),('B',null,gen_random_uuid(),false,1);
    insert into gh_unit_live_pages values('razor','A'),('painted-2','A');
    insert into gh_trial_marks values('user','razor','follow'),('user','painted-2','follow'),
      ('user','guppy','follow'),('user','painted-2','save'),('user','razor','heart');
  `);
  const upgrade = migration("111_unit_follows.sql");
  const rows = async (q: string) => (await db.query(q)).rows;
  const marks = () => rows("select pet_id,kind from gh_trial_marks order by kind");
  const follows = () => rows("select kit_id from gh_unit_follows order by kit_id");
  const before = await marks();
  await db.exec("begin;\n" + upgrade + "\nrollback;");
  assert.deepEqual(await marks(), before);
  await db.exec(upgrade);
  await db.exec(upgrade);
  assert.deepEqual(await follows(), [{ kit_id: "A" }]);
  assert.deepEqual(await marks(), [
    { pet_id: "guppy", kind: "follow" }, { pet_id: "razor", kind: "heart" }, { pet_id: "painted-2", kind: "save" },
  ]);
  assert.deepEqual(await rows("select 1 from gh_trial_messages"), []);
  await db.exec("delete from gh_unit_follows where kit_id='A'");
  await db.exec(upgrade);
  assert.deepEqual(await follows(), []);
  await db.exec(`
    insert into gh_trial_marks values('user','razor','follow');
    delete from gh_unit_live_pages where pet_id='razor';
    insert into gh_unit_live_pages values('razor','B');
  `);
  assert.deepEqual(await follows(), [{ kit_id: "A" }]);
  await db.exec("update gh_trial_pets set kit_id='B' where id='guppy'");
  assert.deepEqual(await follows(), [{ kit_id: "A" }, { kit_id: "B" }]);
  assert.deepEqual(await rows("select title from gh_public_unit_titles where kit_id='B'"), [{ title: "星点" }]);
  await db.exec("update gh_trial_pets set published=false where id='guppy'");
  assert.deepEqual(await rows("select title from gh_public_unit_titles where kit_id='B'"), [{ title: "栗子" }]);
});
