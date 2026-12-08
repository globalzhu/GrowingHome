import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { DAY, day, nonce, sha, sign } from "../services/api/base";
import { server } from "../services/api/server";
import { inventory, openChest } from "../services/api/rewards";
import { Worker } from "../services/worker/worker";
import { seed } from "../services/api/welfare";
const start = Date.parse("2026-12-10T10:00:00Z");
function secretFor(user: string, now: number, min: number, max: number) {
  for (let i = 0; i < 10000; i++) {
    const secret = "qa-" + i;
    const draw =
      Buffer.from(
        sign(secret, JSON.stringify(["chest-v1", user, day(now)])),
        "hex",
      ).readUInt32BE(0) /
      2 ** 32;
    if (draw >= min && draw < max) return secret;
  }
  throw Error("No test key selected");
}

test("chests keep one draw per day without sponsorship, extra food or a payment requirement", async (t) => {
  const db = await database();
  let now = start;
  const env = {
    local: true,
    secret: "reward-fixture",
    now: () => now,
    mail: async () => {},
    staffKeys: {},
    mediaBase: "http://test/media",
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of [
      "alice",
      "bob",
      "carol",
      "dave",
      "erin",
      "frank",
      "guest",
    ]) {
      await sql(
        "insert into users(id,nickname,guest,adult,created_ms) values($1,$1,$2,true,$3)",
        [id, id === "guest", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 10 * DAY],
      );
    }
  });
  const owned = (user: string) => db.tx((sql) => inventory(sql, user));
  const chest = (user: string, key: string) =>
    db.tx((sql) => openChest(sql, user, now, key));
  const make = (
    user: string,
    id: string,
    key: string,
    slot = "pip-" + day(now) + "-snack",
    sponsored = true,
  ) =>
    post(user, "/orders", key, {
      slot_id: slot,
      sponsored,
      ...(id ? { reward_id: id } : {}),
    });
  async function post(user: string, path: string, key: string, b: object) {
    const r = await fetch(base + "/api/v1" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + user,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(b),
    });
    return { s: r.status, v: await r.json() };
  }
  await t.test(
    "one member-day draw even on concurrent requests, all outcomes covered",
    async () => {
      const k = secretFor("alice", now, 0, 0.05);
      const [a, b] = await Promise.all([chest("alice", k), chest("alice", k)]);
      assert.deepEqual(a, b);
      assert.equal(a.kind, "hearts");
      assert.deepEqual(await chest("alice", "a-different-secret"), a);
      assert.equal((await owned("alice")).length, 1);
      const kinds = [
        ["bob", "hearts", 0.05, 0.35],
        ["carol", "sticker", 0.35, 0.6],
        ["dave", "frame", 0.6, 0.85],
        ["erin", "avatar_frame", 0.85, 1],
      ] as const;
      for (const [u, kind, min, max] of kinds) {
        const r = await chest(u, secretFor(u, now, min, max));
        assert.equal(r.kind, kind);
        assert.equal(r.hearts, kind === "hearts" ? Number(r.value) : 0);
      }
      const sticker = (await owned("carol"))[0];
      assert.equal(
        (await make("carol", sticker.id, "invalid")).v.error.code,
        "COMPANION_COMMERCE_RETIRED",
      );
    },
  );
  assert.equal(
    (
      await db.tx((sql) =>
        sql("select 1 from chest_rewards where kind='snack'"),
      )
    ).length,
    0,
  );
  assert.equal((await db.tx((sql) => sql("select 1 from orders"))).length, 0);
});

test("legacy chests keep the original balance across two database restarts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-reward-migration-"));
  let db = await database(dir);
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,guest,created_ms) values('old','Old',false,0)",
    );
    await sql(
      "insert into awards values('old',$1,'chest',3),('old',$1,'adopt',1)",
      [day(start)],
    );
  });
  for (let i = 0; i < 2; i++) {
    await db.close();
    db = await database(dir);
    await db.tx(async (sql) => {
      assert.equal((await inventory(sql, "old")).length, 1);
      assert.equal(
        (await openChest(sql, "old", start, "unrelated-key")).hearts,
        3,
      );
      assert.deepEqual(
        await sql("select kind,points from awards where owner_id='old'"),
        [{ kind: "adopt", points: 1 }],
      );
    });
  }
});
