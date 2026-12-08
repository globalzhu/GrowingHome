import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, sha, notice } from "../services/api/base";
import { dispatchNotifications } from "../services/api/notifications";
import { Worker } from "../services/worker/worker";

test("notification channels, regional quiet hours, local-day push cap, reminders and privacy", async (t) => {
  let now = Date.parse("2026-12-10T12:00:00Z"),
    external = 0;
  const db = await database(),
    env = {
      now: () => now,
      mediaBase: "http://sandbox/media",
      local: true,
      secret: "notifications-fixture",
      staffKeys: {},
      mail: async () => {
        external++;
      },
    };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const base = (await app.getUrl()) + "/api/v1";
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const u of ["alice", "bob", "guest", "carol"]) {
      await sql(
        "insert into users(id,nickname,email,guest,created_ms) values($1,$1,$2,$3,$4)",
        [u, u === "guest" ? null : u + "@example.test", u === "guest", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [u, sha(u), now + 10 * DAY],
      );
    }
  });
  const prefs = "/me/notification-settings",
    delivered = "/me/notification-deliveries";
  async function call(user: string, path: string, b?: object) {
    const res = await fetch(base + path, {
      method: b ? "PUT" : "GET",
      headers: {
        authorization: "Bearer " + user,
        "content-type": "application/json",
      },
      body: b ? JSON.stringify(b) : undefined,
    });
    return { s: res.status, v: await res.json() };
  }
  const rows = async (user = "alice") =>
    (await call(user, delivered)).v.items as {
      state: string;
      kind: string;
      channel: string;
      pet: string;
      reason: string;
      category: string;
    }[];
  const send = (user: string, kind: string, ref: string, pet?: string) =>
    db.tx((sql) => notice(sql, user, kind, ref, now, pet));
  const flush = () => db.tx((sql) => dispatchNotifications(sql, now));
  const defaults = (await call("alice", prefs)).v;
  assert.equal(defaults.daily_limit, 3);
  assert.equal((await call("guest", prefs)).s, 403);
  assert.equal((await call("guest", delivered)).s, 403);
  assert.equal(
    (await call("alice", prefs, { ...defaults, time_zone: "invalid/timezone" }))
      .s,
    422,
  );
  assert.equal(
    (await call("alice", prefs, { ...defaults, muted_pets: ["missing"] })).s,
    422,
  );
  assert.equal(
    (await call("alice", prefs, { ...defaults, daily_limit: 13 })).s,
    422,
  );
  await Promise.all([
    send("alice", "diary.ready", "pip"),
    send("alice", "diary.ready", "pip"),
  ]);
  for (let i = 0; i < 3; i++) await send("alice", "badge.earned", "badge-" + i);
  await send("alice", "receipt.ready", "receipt-account-alice");
  const incoming = await rows();
  assert.equal(
    incoming.filter((x) => x.channel === "inbox" && x.state === "delivered")
      .length,
    5,
  );
  assert.equal(incoming.filter((x) => x.state === "pending").length, 6);
  await Promise.all([flush(), flush()]);
  const a = await rows();
  assert.equal(a.length, 11);
  assert.equal(
    a.filter(
      (x) =>
        x.channel === "push" &&
        x.state === "simulated" &&
        x.category !== "transaction",
    ).length,
    3,
  );
  assert.equal(a.filter((x) => x.reason === "daily_limit").length, 1);
  assert.deepEqual(
    a
      .filter((x) => x.category === "transaction" && x.state === "simulated")
      .map((x) => x.channel)
      .sort(),
    ["email", "push"],
  );
  assert.equal(a.find((x) => x.kind === "diary.ready")!.pet, "pip");
  assert.equal((await rows("bob")).length, 0);
  assert.equal(JSON.stringify(a).includes("@example.test"), false);
  const saved = {
    ...defaults,
    muted_pets: ["pip"],
    activity: false,
    transaction: false,
  };
  assert.equal((await call("alice", prefs, saved)).s, 200);
  assert.deepEqual((await call("alice", prefs)).v, saved);
  assert.deepEqual((await call("bob", prefs)).v, defaults);
  await send("alice", "voice.played", "note-1", "pip");
  await send("alice", "event.started", "activity-1", "moss");
  await send("alice", "ticket.updated", "ticket-1", "moss");
  // A stale worker cannot revive a retired purchase notification.
  for (const kind of [
    "refund",
    "order.paid",
    "wish.opened",
    "subscription.charged",
    "shop.paid",
  ])
    await send("alice", kind, "retired", "moss");
  await flush();
  const muted = await rows();
  assert.ok(
    !muted.some((r) => /^(refund|order|shop|wish|subscription)\b/.test(r.kind)),
  );
  assert.equal(
    muted.find((x) => x.channel === "push" && x.kind === "voice.played")!
      .reason,
    "resident_off",
  );
  assert.equal(
    muted.find((x) => x.channel === "push" && x.kind === "event.started")!
      .reason,
    "category_off",
  );
  assert.equal(
    muted.find((x) => x.channel === "push" && x.kind === "ticket.updated")!
      .reason,
    "category_off",
  );
  assert.equal(
    muted.find((x) => x.channel === "email" && x.kind === "ticket.updated")!
      .state,
    "simulated",
  );
  assert.equal((await call("alice", "/notifications")).v.items.length, 8);
  now = Date.parse("2026-12-10T15:59:00Z");
  const shanghai = { ...defaults, time_zone: "Asia/Shanghai", daily_limit: 1 };
  await call("bob", prefs, shanghai);
  await send("bob", "receipt.ready", "receipt-2");
  await flush();
  const quiet = await rows("bob");
  assert.equal(quiet.find((x) => x.channel === "push")!.reason, "quiet_hours");
  assert.equal(quiet.find((x) => x.channel === "email")!.state, "simulated");
  await call("bob", prefs, { ...shanghai, quiet_start: 0, quiet_end: 0 });
  await send("bob", "badge.earned", "before-midnight");
  await flush();
  now += 60000;
  await send("bob", "badge.earned", "after-midnight");
  await flush();
  assert.equal(
    (await rows("bob")).filter(
      (x) => x.kind === "badge.earned" && x.state === "simulated",
    ).length,
    2,
  );
  await send("bob", "badge.earned", "over-limit");
  await flush();
  assert.equal(
    (await rows("bob")).filter((x) => x.reason === "daily_limit").length,
    1,
  );
  await send("bob", "receipt.ready", "receipt-3");
  await flush();
  assert.equal(
    (await rows("bob")).filter(
      (x) =>
        x.channel === "push" &&
        x.state === "simulated" &&
        x.kind === "receipt.ready",
    ).length,
    1,
  );
  await db.tx((sql) =>
    sql("insert into adoptions values('carol','pip',true,'cert',$1)", [now]),
  );
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async () => ({ kind: "video", media: { landscape: "demo.mp4" } }),
  );
  now = Date.parse("2026-12-10T17:49:59Z");
  await worker.tick();
  assert.deepEqual(await rows("carol"), []);
  now += 1000;
  await worker.tick();
  await worker.tick();
  const reminder = await rows("carol");
  assert.equal(reminder.length, 2);
  assert.ok(reminder.every((x) => x.kind === "meal.soon" && x.pet === "pip"));
  assert.equal(reminder.find((x) => x.channel === "push")!.state, "simulated");
  assert.equal(external, 0);
  env.local = false;
  assert.equal((await call("alice", delivered)).s, 404);
  env.local = true;
  await db.tx((sql) => sql("delete from notices where user_id='alice'"));
  assert.equal((await rows()).length, 0);
  assert.equal((await rows("carol")).length, 2);
  await send("alice", "community.unmuted", "alice");
  await send("alice", "community.unmuted", "alice");
  now += 1000;
  await send("alice", "community.unmuted", "alice");
  assert.equal((await call("alice", "/notifications")).v.items.length, 2);
  await t.test(
    "the inbox pages equal timestamps and read-all reaches hidden pages but never another account",
    async () => {
      await db.tx(async (sql) => {
        await sql(
          "insert into notices(id,user_id,kind,ref,ts) select gen_random_uuid()::text,'alice','badge.earned',i::text,$1 from generate_series(1,135) i",
          [now + 300],
        );
      });
      const first = (await call("alice", "/notifications")).v;
      assert.equal(first.unread, 137);
      assert.equal(first.items.length, 100);
      const second = (
        await call(
          "alice",
          "/notifications?cursor=" + encodeURIComponent(first.next_cursor),
        )
      ).v;
      assert.equal(second.next_cursor, null);
      assert.equal(
        new Set([...first.items, ...second.items].map((r) => r.id)).size,
        137,
      );
      assert.equal((await call("alice", "/notifications?cursor=bad")).s, 422);
      const other = (await call("bob", "/notifications")).v;
      async function mark(path: string, body: object) {
        const r = await fetch(base + "/notifications/" + path, {
          method: "POST",
          headers: {
            authorization: "Bearer alice",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 200);
      }
      await mark("read", { ids: [other.items[0].id, first.items[0].id] });
      assert.equal((await call("alice", "/notifications")).v.unread, 136);
      const seen = (
        await call("alice", "/notifications?category=relationship&seen=true")
      ).v;
      assert.equal(seen.items.length, 1);
      assert.equal(seen.items[0].id, first.items[0].id);
      assert.equal(seen.unread, 136);
      assert.deepEqual(
        (await call("alice", "/notifications?category=activity")).v.items,
        [],
      );
      assert.equal((await call("alice", "/notifications?seen=maybe")).s, 422);
      assert.equal(
        (await call("alice", "/notifications?category=other")).s,
        422,
      );
      await mark("read-all", {});
      await mark("read-all", {});
      assert.equal((await call("alice", "/notifications")).v.unread, 0);
      assert.equal(
        (await call("bob", "/notifications")).v.unread,
        other.unread,
      );
    },
  );
});
