import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { DAY, nonce, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { diaryDay, saveDiary } from "../services/api/diary-reels";
import { keeperHome, mountKeeperFilms } from "../services/api/pet-keeper";

test("one daily film grows in three acts with versioned and revocable photos", async t => {
  const db = await database();
  t.after(() => db.close());
  const kit = uuid(), channel = uuid(), asset = "GH-005-0001", sid = uuid(), user = uuid();
  const pet = "razor", morning = Date.parse("2026-12-31T09:00:00+08:00");
  const hour = 3_600_000;
  let now = morning;
  const env = {
    now: () => now, secret: nonce(), local: true, mail: async () => {}, staffKeys: {}, mediaBase: "",
  };
  const app = express();
  mountKeeperFilms(app, db, env);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const get = (path: string) => fetch("http://127.0.0.1:" + address.port + "/app/v1/" + path);
  const rows = (q: string, args: unknown[] = []) => db.tx(sql => sql(q, args));
  await rows("insert into equipment_assets values($1,'GH-005',$2)", [
    asset, JSON.stringify({ state: "installed", inventory: { in_stock: true, condition: "normal" } }),
  ]);
  await rows("insert into gh_unit_kits values($1,1,$2)", [
    kit, JSON.stringify({ phase: "draft", parts: [{ asset, role: "use" }] }),
  ]);
  await rows("insert into gh_unit_live values($1,$2,$3,true,1)", [kit, asset, channel]);
  await rows("insert into gh_unit_live_pages values($1,$2)", [pet, kit]);
  await rows("insert into users(id,nickname,guest,created_ms) values($1,'viewer',false,$2)", [user, now]);
  await rows("insert into gh_app_accounts values('viewer@example.invalid',$1)", [user]);
  await rows("insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$2,$3,$4,$5,$5)",
    [sid, user, nonce(), nonce(), now + 2 * DAY]);

  const home = () => db.tx(sql => keeperHome(sql, env, pet, user, sid));
  const latest = async () => (await home()).reels[0];
  const submit = (label: string, score: number, height = 720, pets = [pet]) => db.tx(sql => saveDiary(sql, {
    kit, asset, pets, parts: [0, 1, 2].map(i => ({ at: now + i * 2000, seconds: 2 })),
    silent: [0, 1, 2].map(i => Buffer.from(label + "-video-" + i)),
    sample: {
      width: height * 16 / 9, height, score, motion: score / 100,
      frames: [0, 1, 2].map(i => Buffer.from(label + "-shot-" + i)),
    },
  }));
  const photos = async () => {
    const reel = await latest();
    assert.ok(reel.story);
    const images = [];
    for (const frame of reel.story.frames) {
      const res = await get(frame.path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.headers.get("content-type"), "image/jpeg");
      images.push(await res.text());
    }
    return images;
  };

  await submit("sd", 99, 480);
  const legacy = await latest();
  assert.equal(legacy.story, undefined);
  assert.equal((await get(legacy.path)).status, 200);
  now += 60_000;
  await submit("quiet", 10);
  assert.equal((await get(legacy.path)).status, 403);
  const old = await latest();
  assert.equal(old.id, legacy.id);
  assert.ok(old.story);
  assert.equal(old.story.theme, "chill");
  assert.deepEqual(old.story.frames.map(f => f.start), [0, 2, 4]);
  assert.deepEqual(await photos(), ["quiet-shot-0", "quiet-shot-1", "quiet-shot-2"]);
  now += 60_000;
  await submit("weak", 11);
  await submit("other", 95, 720, ["guppy"]);
  assert.equal((await get(old.story.frames[0].path)).status, 200);
  await submit("race", 70, 1080);
  assert.equal((await get(old.story.frames[0].path)).status, 403);
  assert.equal((await get(old.path)).status, 403);
  assert.deepEqual(await photos(), ["race-shot-0", "race-shot-1", "race-shot-2"]);

  now = morning + 2 * hour; // 11:00 Beijing
  await submit("midday", 40);
  const noon = await latest();
  assert.equal(noon.seconds, 12);
  assert.deepEqual(noon.story?.frames.map(f => f.start), [0, 4, 6]);
  assert.deepEqual(await photos(), ["race-shot-1", "race-shot-2", "midday-shot-1"]);
  now = morning + 7 * hour; // 16:00 Beijing
  await submit("night", 30);
  now += 60_000;
  await submit("sunset", 60);
  const film = await latest();
  assert.equal(film.id, old.id);
  assert.equal(film.seconds, 18);
  assert.equal(film.story?.height, 720);
  assert.equal(film.story?.theme, "sprint");
  assert.deepEqual(film.story?.frames.map(f => f.start), [0, 6, 12]);
  assert.deepEqual(await photos(), ["race-shot-1", "midday-shot-1", "sunset-shot-1"]);
  assert.equal((await rows("select 1 from gh_keeper_stills")).length, 3);
  const memory = await rows("select observed_ms::float8 at,detail from gh_keeper_memory where kind='reel'");
  assert.deepEqual(memory, [{ at: film.at, detail: { seconds: 18 } }]);
  const playlist = await (await get(film.path)).text();
  const sections = playlist.split("#EXT-X-DISCONTINUITY\n");
  assert.equal(sections.length, 3);
  for (const [i, section] of sections.entries()) {
    const files = section.match(/^\d+\.ts$/gm)!;
    assert.equal(files.length, 3);
    for (const [j, file] of files.entries()) {
      const part = await get(film.path.replace("index.m3u8", file));
      assert.equal(await part.text(), ["race", "midday", "sunset"][i] + "-video-" + j);
    }
  }
  const photo = film.story!.frames[0].path;
  assert.equal((await get(photo.replace("/razor/", "/guppy/"))).status, 403);
  await rows("update gh_keeper_reels set visible=false");
  assert.equal((await get(photo)).status, 403);
  assert.equal((await home()).reels.length, 0);
  now += 60_000;
  await submit("hidden", 100);
  await rows("update gh_keeper_reels set visible=true");
  assert.equal((await get(photo)).status, 200);
  await rows("update gh_trial_pets set published=false where id=$1", [pet]);
  assert.equal((await get(photo)).status, 403);
  await rows("update gh_trial_pets set published=true where id=$1", [pet]);
  now += 15 * 60_000;
  assert.equal((await get(photo)).status, 403);
  const fresh = (await latest()).story!.frames[1].path;
  assert.equal((await get(fresh)).status, 200);
  await rows("delete from sessions where id=$1", [sid]);
  assert.equal((await get(fresh)).status, 403);

  now = morning + 15 * hour - 1000;
  await submit("across-midnight", 100);
  assert.equal((await latest()).seconds, 18);
  assert.equal((await latest()).story?.frames[2].at, morning + 7 * hour + 62_000);
  now += 1000;
  assert.equal(diaryDay(now), "2027-01-01");
  for (let i = 0; i < 30; i++, now += DAY) await submit("next-day", 50);
  assert.equal((await rows("select 1 from gh_keeper_reels")).length, 30);
  for (const table of ["gh_keeper_edits", "gh_keeper_stills", "gh_keeper_segments"])
    assert.deepEqual(await rows("select 1 from " + table + " where reel=$1", [film.id]), []);
});
