import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { realtime } from "../services/api/realtime";
import { notice, type Runtime } from "../services/api/base";
test("private websocket delivery follows the live session and revocation", async (t) => {
  const db = await database();
  const env: Runtime = {
    now: Date.now,
    local: true,
    secret: "test",
    mediaBase: "/media",
    staffKeys: {},
    mail: async () => {},
  };
  const app = await server(db, env, ".local");
  await app.listen(0, "127.0.0.1");
  const stop = await realtime(app.getHttpServer(), db, env);
  t.after(async () => {
    stop();
    await app.close();
    await db.close();
  });
  const url = await app.getUrl();
  const user = await (
    await fetch(url + "/api/v1/auth/guest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  ).json();
  const ws = new WebSocket(url.replace("http:", "ws:") + "/api/v1/realtime");
  await once(ws, "open");
  const subscribed = once(ws, "message");
  ws.send(JSON.stringify({ op: "subscribe", access_token: user.access_token }));
  assert.equal(JSON.parse(String((await subscribed)[0])).type, "subscribed");
  const received = once(ws, "message");
  await db.tx((sql) =>
    notice(sql, user.user_id, "receipt.ready", "receipt-id", Date.now()),
  );
  assert.equal(JSON.parse(String((await received)[0])).data.ref, "receipt-id");
  const closed = once(ws, "close");
  await fetch(url + "/api/v1/auth/logout", {
    method: "POST",
    headers: {
      authorization: "Bearer " + user.access_token,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal((await closed)[0], 1008);
});
test(
  "resting habitat broadcasts a public state change and stops issuing or serving active camera playlists",
  { timeout: 15000 },
  async (t) => {
    const db = await database();
    const env: Runtime = {
      now: Date.now,
      local: true,
      secret: "state-fixture",
      mediaBase: "/media",
      staffKeys: { vet: "care" },
      mail: async () => {},
    };
    const app = await server(db, env, ".local");
    await app.listen(0, "127.0.0.1");
    const stop = await realtime(app.getHttpServer(), db, env);
    t.after(async () => {
      stop();
      await app.close();
      await db.close();
    });
    const url = await app.getUrl(),
      play = url + "/api/v1/habitats/pond/playback";
    const original = await (await fetch(play)).json();
    assert.ok(original.online);
    const manifest = await (await fetch(url + original.cameras[0].url)).text();
    assert.match(manifest, /#EXTM3U/);
    const seg = manifest.split("\n").find((s) => s.startsWith("/media/"))!;
    const ws = new WebSocket(url.replace("http:", "ws:") + "/api/v1/realtime");
    await once(ws, "open");
    const sub = once(ws, "message");
    ws.send(JSON.stringify({ op: "subscribe", habitat: "pond" }));
    await sub;
    const login = await fetch(url + "/admin/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "vet", password: "care" }),
    });
    const hdr = {
      cookie: login.headers.get("set-cookie")!.split(";")[0],
      "x-csrf-token": (await login.json()).csrf,
      "content-type": "application/json",
    };
    const state = once(ws, "message");
    const result = await fetch(url + "/admin/v1/pets/moss/health", {
      method: "PUT",
      headers: hdr,
      body: JSON.stringify({ health: "resting" }),
    });
    assert.equal(result.status, 200);
    const e = JSON.parse(String((await state)[0]));
    assert.equal(e.channel, "habitat:pond");
    assert.deepEqual(e.data, {
      pet: "moss",
      health: "resting",
      available: false,
    });
    assert.equal(e.type, "state");
    const current = await (await fetch(play)).json();
    assert.equal(current.online, false);
    assert.deepEqual(current.cameras, []);
    assert.equal((await fetch(url + original.cameras[0].url)).status, 409);
    assert.equal((await fetch(url + seg)).status, 409);
  },
);
