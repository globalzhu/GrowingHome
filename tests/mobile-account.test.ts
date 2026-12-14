import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { nonce, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { mountMobile } from "../services/api/mobile";
import { inviteDigest } from "../services/api/mobile-trial";

test("mobile member settings keep public identity, check the old password and revoke only peer sessions", async (t) => {
  let now = Date.now();
  const db = await database();
  t.after(() => db.close());
  const app = express();
  app.use(express.json());
  mountMobile(app, db, {
    now: () => now,
    local: true,
    staffKeys: {},
    secret: nonce(),
    mediaBase: "",
    mail: async () => {
      throw Error("Unexpected mail");
    },
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const request = async (
    route: string,
    status: number,
    token?: string,
    body?: object,
  ) => {
    const res = await fetch(
      "http://127.0.0.1:" + address.port + "/app/v1/" + route,
      {
        method: body ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: "Bearer " + token }),
        },
        body: JSON.stringify(body),
      },
    );
    assert.equal(res.status, status, route);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    return res.json() as Promise<any>;
  };
  const username = "member1@example.invalid",
    currentPassword = "P7-" + nonce(),
    newPassword = "N2-" + nonce();
  const register = async (username: string) => {
    const invite = nonce().slice(0, 16);
    await db.tx((sql) =>
      sql(
        "insert into gh_trial_invites(digest,expires_ms,remaining,code_id) values ($1,$2,1,$3)",
        [inviteDigest(invite), now + 300000, uuid()],
      ),
    );
    return request("register", 200, undefined, {
      username,
      password: currentPassword,
      invite,
    });
  };
  const first = await register(username);
  const other = await register("member2@example.invalid");
  const { token } = await request("login", 200, undefined, {
    username,
    password: currentPassword,
  });
  const id = first.home.me.id;
  const pet = first.home.groups[0].id;
  await db.tx((sql) =>
    sql("update gh_trial_pets set adopter=$1 where id=$2", [id, pet]),
  );
  const rename = "account/nickname",
    change = "account/password";
  const nickname = "东东的朋友🐢";
  await request(rename, 401, undefined, { nickname });
  await request(rename, 422, token, { nickname, id: other.home.me.id });
  for (const invalid of [
    "  ",
    "\u200d",
    "含\n换行",
    "a\u202eb",
    "🐢".repeat(25),
  ])
    await request(rename, 422, token, { nickname: invalid });
  const revision = (await request("publication", 200)).revision;
  assert.deepEqual(
    await request(rename, 200, token, { nickname: " " + nickname + " " }),
    { id, nickname },
  );
  const after = await request("home", 200, other.token);
  assert.notEqual(after.publicationRevision, revision);
  assert.deepEqual(after.me, other.home.me);
  assert.deepEqual(
    after.groups.find((c: { id: string }) => c.id === pet).owner,
    { id, nickname },
  );
  assert.equal((await request("feed", 200)).groups[0].owner, null);

  const valid = { currentPassword, newPassword };
  await request(change, 401, undefined, valid);
  await request(change, 422, token, { ...valid, user_id: other.home.me.id });
  assert.equal(
    (
      await request(change, 422, token, {
        currentPassword,
        newPassword: currentPassword,
      })
    ).code,
    "SAME_PASSWORD",
  );
  assert.equal(
    (
      await request(change, 422, token, {
        currentPassword,
        newPassword: "password1234",
      })
    ).code,
    "WEAK_PASSWORD",
  );
  for (let i = 0; i < 5; i++)
    assert.deepEqual(
      await request(change, 403, token, {
        currentPassword: nonce(),
        newPassword,
      }),
      { code: "CURRENT_PASSWORD" },
    );
  assert.equal(
    (await request(change, 429, first.token, valid)).code,
    "SLOW_DOWN",
  );
  now += 600001;
  assert.deepEqual(await request(change, 200, token, valid), { ok: true });
  await request("home", 401, first.token);
  assert.deepEqual((await request("home", 200, token)).me, { id, nickname });
  assert.deepEqual((await request("home", 200, other.token)).me, other.home.me);
  await request("login", 401, undefined, {
    username,
    password: currentPassword,
  });
  assert.deepEqual(
    (
      await request("login", 200, undefined, {
        username,
        password: newPassword,
      })
    ).home.me,
    { id, nickname },
  );
});
