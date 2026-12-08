import { access, stayDraft } from "./stay-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { sha, DAY, day } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { rotation, recordGrowth } from "../services/api/growth";
import { expireAccounts } from "../services/api/auth";
test("daily rotation, timed visits, non-decaying bonds, chat moderation, hearts and weekly family goals", async (t) => {
  let now = Date.parse("2026-12-07T18:05:00Z");
  const db = await database(),
    env = {
      local: true,
      secret: "growth",
      mediaBase: "",
      staffKeys: { operations: "example", admin: "local-admin" },
      now: () => now,
      mail: async () => {},
      snapshot: async () => "test-image",
    };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  let cookie = "",
    csrf = "";
  const call = async (
    user: string,
    op: keyof typeof operations,
    id = "",
    body?: any,
    key?: string,
  ) => {
    const s = operations[op],
      r = await fetch(url + s.path.replace("{id}", id), {
        method: s.method,
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + user,
          cookie,
          "x-csrf-token": csrf,
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const v = await r.json();
    if (op === "staffLogin") {
      csrf = v.csrf;
      cookie = r.headers.get("set-cookie")!.split(";")[0];
    }
    return { s: r.status, v };
  };
  const yes = async (
    user: string,
    op: keyof typeof operations,
    id = "",
    body?: any,
    key?: string,
  ) => {
    const r = await call(user, op, id, body, key);
    assert.equal(r.s, 200, op + " " + JSON.stringify(r.v));
    return r.v;
  };
  const monday = day(now);
  const uid = Array.from({ length: 500 }, (_, i) => "reader" + i).find((x) =>
    ["visit", "chat", "pat"].every((k) =>
      rotation(x, monday).includes(k as any),
    ),
  )!;
  assert.ok(uid);
  const all = new Set<string>();
  for (let k = 0; k < 30; k++) {
    const ids = rotation(uid, day(now + k * DAY));
    assert.equal(new Set(ids).size, 3);
    ids.forEach((id) => all.add(id));
  }
  assert.equal(all.size, 5);
  await db.tx(async (sql) => {
    for (const user of [uid, "bob", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [user, user === "guest", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [user, sha(user), now + 20 * DAY],
      );
    }
  });
  const progress = () => yes(uid, "progress");
  await t.test(
    "only 30-second viewing, a pat or a witnessed execution counts a day",
    async () => {
      await yes(uid, "adopt", "pip", { agreement: true });
      await yes(
        uid,
        "capture",
        "pip",
        { camera: "wide", frame: "garden", sticker: "heart" },
        "snapshot",
      );
      const start = await yes(uid, "visitStart", "pip", {});
      now += 29999;
      assert.equal(
        (await call(uid, "visitFinish", "pip", start)).v.error.code,
        "VISIT_TOO_SHORT",
      );
      assert.equal((await progress()).days, 0);
      now++;
      assert.equal((await call("bob", "visitFinish", "pip", start)).s, 404);
      await yes(uid, "visitFinish", "pip", start);
      await yes(uid, "visitFinish", "pip", start);
      assert.equal((await progress()).days, 1);
      assert.equal((await progress()).bonds[0].points, 4);
      assert.equal((await call(uid, "chest", "", {})).s, 409);
      assert.equal((await call(uid, "claim", "adopt", {})).s, 409);
    },
  );
  await t.test(
    "chat, visibility, slow mode, blocking and human review",
    async () => {
      const chat = await yes(uid, "say", "orchard", {
        body: "Good evening, Pip!",
      });
      assert.equal(chat.state, "published");
      assert.equal(
        (await call(uid, "say", "orchard", { body: "again" })).s,
        429,
      );
      assert.equal(
        (await yes("bob", "roomMessages", "orchard")).items.length,
        1,
      );
      await yes("bob", "hideAuthor", chat.id, {});
      assert.equal(
        (await yes("bob", "roomMessages", "orchard")).items.length,
        0,
      );
      const [author] = (await yes("bob", "blockedAuthors")).items;
      await yes("bob", "unblockAuthor", author.id);
      const suspect = await yes("bob", "say", "orchard", {
        body: "Call me at 555-555-5555",
      });
      assert.equal(suspect.state, "pending");
      assert.equal((await yes("bob", "progress")).bonds.length, 0);
      await yes("bob", "staffLogin", "", {
        role: "operations",
        password: "example",
      });
      await yes("bob", "moderate", suspect.id, { decision: "rejected" });
      assert.equal((await yes("bob", "progress")).bonds.length, 0);
      assert.equal(
        (await yes("bob", "roomMessages", "orchard")).items.length,
        1,
      );
    },
  );
  await t.test(
    "ten distinct taps, concurrent claims, single chest, idempotent exchanges and style access",
    async () => {
      for (let i = 0; i < 9; i++) await yes(uid, "pat", "pip", {}, "pat-" + i);
      assert.equal((await yes(uid, "pat", "pip", {}, "pat-8")).count, 9);
      assert.equal((await call(uid, "claim", "pat", {})).s, 409);
      await yes(uid, "pat", "pip", {}, "pat-9");
      const done = await progress();
      assert.ok(done.quests.every((q: any) => q.target === q.count));
      assert.equal(done.days, 1);
      await Promise.all([
        yes(uid, "claim", "pat", {}),
        yes(uid, "claim", "pat", {}),
      ]);
      assert.equal((await progress()).hearts, 1);
      const [a, b] = await Promise.all([
        yes(uid, "chest", "", {}),
        yes(uid, "chest", "", {}),
      ]);
      assert.deepEqual(a, b);
      const after = await progress();
      assert.equal(after.hearts, 3 + a.hearts);
      assert.equal(after.chest_open, true);
      assert.equal(after.rewards.length, 1);
      assert.ok(after.badges.includes("all_quests"));
      assert.equal((await call("guest", "chest", "", {})).s, 403);
      const item = (await yes(uid, "growthShop")).items.find(
        (r: any) => r.kind === "sticker" && !r.owned,
      );
      const sku = item.sku;
      assert.equal(
        (await call(uid, "wear", "", { sku, enabled: true })).s,
        409,
      );
      await Promise.all([
        yes(uid, "exchange", "", { sku }, "exchange"),
        yes(uid, "exchange", "", { sku }, "exchange"),
      ]);
      assert.equal((await progress()).hearts, after.hearts - item.cost);
      assert.equal(
        (await call(uid, "exchange", "", { sku: "frame.honey" }, "exchange")).s,
        409,
      );
      await yes(uid, "wear", "", { sku, enabled: true });
      await yes(uid, "wear", "", { sku, enabled: true });
      assert.ok(
        (await yes(uid, "growthShop")).items.find((r: any) => r.sku === sku)
          .selected,
      );
      const photo = { camera: "wide", frame: "garden", sticker: item.value };
      assert.equal((await call("bob", "capture", "pip", photo, "no")).s, 403);
      await yes(uid, "capture", "pip", photo, "styled");
      assert.equal(
        (await call("bob", "exchange", "", { sku }, "empty")).v.error.code,
        "INSUFFICIENT_HEARTS",
      );
    },
  );
  await t.test(
    "skipping Tuesday preserves Monday, separate pet levels and permanent history",
    async () => {
      const before = await progress();
      assert.equal(before.week[0], true);
      await yes(uid, "unadopt", "pip");
      now += 2 * DAY;
      const after = await progress();
      assert.equal(after.days, 1);
      assert.equal(after.bonds[0].active, false);
      assert.equal(after.bonds[0].points, before.bonds[0].points);
      assert.equal(after.chest_open, false);
      assert.ok(after.quests.every((x: any) => !x.claimed && x.count === 0));
      await yes(uid, "pat", "moss", {});
      const back = await progress();
      assert.equal(back.days, 2);
      assert.deepEqual(back.week, [
        true,
        false,
        true,
        false,
        false,
        false,
        false,
      ]);
      assert.equal(back.bonds.length, 2);
      assert.equal((await call(uid, "familyGoal", "pip")).s, 404);
    },
  );
  await t.test(
    "family milestone goes to active adopters only and account expiry removes growth data",
    async () => {
      for (const u of [uid, "bob"])
        await yes(u, "adopt", "moss", { agreement: true });
      await db.tx(async (sql) => {
        await sql(
          "insert into bond_events select $1,'moss','pat','team-'||i,1,$2,$3,true from generate_series(1,9999) i",
          [uid, day(now), now + 1],
        );
      });
      now += 2;
      await yes("bob", "pat", "moss", {});
      const goal = await yes(uid, "familyGoal", "moss");
      assert.equal(goal.completed, true);
      assert.equal(goal.count, 10000);
      assert.ok((await progress()).badges.includes("team_pats"));
      assert.equal(
        (await progress()).bonds.find((b: any) => b.pet === "moss").level,
        10,
      );
      await db.tx(async (sql) => {
        await sql("update users set deletion_ms=$2 where id=$1", [uid, now]);
        await expireAccounts(sql, now);
        for (const table of [
          "bond_events",
          "heart_purchases",
          "member_cosmetics",
          "growth_badges",
          "watch_tickets",
        ])
          assert.equal(
            (await sql("select * from " + table + " where user_id=$1", [uid]))
              .length,
            0,
          );
        assert.equal(
          (await sql("select id from chest_rewards where owner_id=$1", [uid]))
            .length,
          0,
        );
      });
    },
  );
  await t.test(
    "sleepovers stay closed even for a verified adult with a long-running follow and high bond",
    async () => {
      const who = "guardian";
      await db.tx(async (sql) => {
        await sql(
          "insert into users(id,nickname,guest,created_ms,adult,identity_checked) values($1,$1,false,$2,true,true)",
          [who, now],
        );
        await sql(
          "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
          [who, sha(who), now + 100 * DAY],
        );
      });
      await yes("", "staffLogin", "", {
        role: "admin",
        password: "local-admin",
      });
      assert.equal((await call("", "stayAccess", "", access)).s, 410);
      await yes(who, "adopt", "pip", { agreement: true });
      const apply = () => call(who, "applyStay", "", stayDraft("pip", now));
      const denied = async () => {
        const result = await apply();
        assert.equal(result.s, 410);
        assert.equal(result.v.error.code, "COMPANION_COMMERCE_RETIRED");
      };
      await db.tx(async (sql) => {
        await sql(
          "insert into bond_events select $1,'moss','pat','other-'||i,1,$2,$3,false from generate_series(1,600) i",
          [who, day(now), now],
        );
        await sql(
          "insert into activity select $1,($2::date+i)::text,'pat' from generate_series(0,14) i",
          [who, day(now)],
        );
      });
      now += 60 * DAY;
      await denied();
      await db.tx(async (sql) => {
        await sql(
          "insert into bond_events select $1,'pip','pat','own-'||i,1,$2,$3,true from generate_series(1,99) i",
          [who, day(now - 1000), now - 1000],
        );
      });
      await denied();
      now--;
      await yes(who, "pat", "pip", {});
      await denied();
      now++;
      await db.tx(async (sql) => {
        await sql("update users set identity_checked=false where id=$1", [who]);
      });
      await denied();
      await db.tx(async (sql) => {
        await sql(
          "update users set identity_checked=true,adult=false where id=$1",
          [who],
        );
      });
      await denied();
      await db.tx(async (sql) => {
        await sql("update users set adult=true where id=$1", [who]);
      });
      await denied();
      assert.deepEqual(
        await db.tx((sql) =>
          sql("select 1 from applications where owner_id=$1", [who]),
        ),
        [],
      );
      await yes(who, "unadopt", "pip");
      await yes(who, "adopt", "pip", { agreement: true });
      await denied();
    },
  );
  await t.test(
    "erasing a host during a stay preserves the return task and cooldown, removes check-ins and never restores the inbox",
    async () => {
      await db.tx(async (sql) => {
        await sql("update users set deletion_ms=$1 where id='guardian'", [now]);
        await sql("update flags set enabled=false where name='sleepovers'");
        await sql("update pets set health='away' where id='pip'");
        await sql(
          `insert into applications(id,owner_id,pet,kind,state,ts,departure_ms,household_checked,insured,deposit_checked)
        values('return-task','guardian','pip','sleepovers','away',$1,$1,true,true,true)`,
          [now - DAY],
        );
        await sql(
          "insert into checkins values('private','return-task','private household message',$1)",
          [now],
        );
        await expireAccounts(sql, now, "guardian");
        assert.equal(
          (await sql("select * from checkins where application='return-task'"))
            .length,
          0,
        );
        assert.deepEqual(
          await sql(
            "select guest,identity_checked from users where id='guardian'",
          ),
          [{ guest: true, identity_checked: false }],
        );
        assert.deepEqual(
          await sql(
            "select id,state,household_checked,insured,deposit_checked from applications where owner_id='guardian'",
          ),
          [
            {
              id: "return-task",
              state: "away",
              household_checked: false,
              insured: false,
              deposit_checked: false,
            },
          ],
        );
      });
      await yes("", "staffLogin", "", {
        role: "operations",
        password: "example",
      });
      assert.ok(
        (await yes("", "applications")).items.some(
          (row: { id: string }) => row.id === "return-task",
        ),
      );
      for (const state of ["returned", "completed"])
        await yes("", "moveApplication", "return-task", { state });
      await db.tx(async (sql) => {
        assert.deepEqual(await sql("select health from pets where id='pip'"), [
          { health: "resting" },
        ]);
        assert.deepEqual(
          await sql(
            "select state,departure_ms::float8 from applications where id='return-task'",
          ),
          [{ state: "completed", departure_ms: now - DAY }],
        );
        assert.equal(
          (await sql("select 1 from notices where user_id='guardian'")).length,
          0,
        );
      });
    },
  );
});
