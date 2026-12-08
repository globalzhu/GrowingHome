import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { sha, DAY, day, uuid } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { expireAccounts } from "../services/api/auth";

test("community publication, audiences, moderation and revocable media", async (t) => {
  let now = Date.parse("2026-12-07T14:10:00Z");
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "square-"));
  const mail: string[] = [];
  const env = {
    local: true,
    now: () => now,
    mediaBase: "",
    staffKeys: { operations: "op", keeper: "keep", support: "help" },
    secret: "square",
    mail: async (_to: string, _subject: string, body: string) => {
      mail.push(body);
    },
    snapshot: async () => "private-image-bytes",
  };
  const app = await server(db, env, dir);
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  env.mediaBase = host + "/media";
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let csrf = "",
    cookie = "";
  async function call(
    user: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    query = "",
  ) {
    const spec = operations[op];
    const r = await fetch(host + spec.path.replace("{id}", id) + query, {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        ...(user ? { authorization: "Bearer " + user } : {}),
        cookie,
        "x-csrf-token": csrf,
        "idempotency-key": "photo-1",
      },
      body: body && JSON.stringify(body),
    });
    const v = await r.json();
    if (op === "staffLogin" && r.ok) {
      cookie = r.headers.get("set-cookie")!.split(";")[0];
      csrf = v.csrf;
    }
    return { s: r.status, v, cache: r.headers.get("cache-control") };
  }
  async function yes(...args: Parameters<typeof call>) {
    const r = await call(...args);
    assert.equal(r.s, 200, args[1] + " " + JSON.stringify(r.v));
    return r.v;
  }
  async function login(role: keyof typeof env.staffKeys) {
    await yes("", "staffLogin", "", { role, password: env.staffKeys[role] });
  }
  const approve = (id: string) =>
    yes("", "moderate", id, { decision: "published" });
  const post = (body: string, props: object = {}) =>
    yes("ada", "post", "", { pet: "pip", body, ...props });
  await db.tx(async (sql) => {
    for (const id of ["ada", "bo", "cee", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms,adult,email) values($1,$2,$3,$4,true,$5)",
        [id, id.toUpperCase(), id === "guest", now, id + "@example.test"],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 30 * DAY],
      );
    }
  });
  await login("operations");
  await t.test(
    "member approval, comments, reactions, author opt-in and mutual blocks",
    async () => {
      await yes("ada", "adopt", "pip", { agreement: true });
      const p = await post("Pip found a sunny corner.");
      assert.equal(p.state, "pending");
      assert.equal(
        (await yes("ada", "memberFeed", "", undefined, "?scope=mine")).items[0]
          .state,
        "pending",
      );
      assert.equal((await call("", "publicPost", p.id)).s, 404);
      assert.equal(
        (await call("", "feed", "", undefined, "?scope=mine")).s,
        401,
      );
      await approve(p.id);
      const shared = await call("", "publicPost", p.id);
      assert.match(shared.cache!, /no-store/);
      assert.equal(shared.v.author_id, null);
      assert.equal((await yes("bo", "memberFeed")).items[0].author_id, "ada");
      assert.equal(
        (await call("guest", "comment", p.id, { body: "hey" })).s,
        403,
      );
      await yes("bo", "like", p.id, {});
      await yes("bo", "like", p.id, {});
      const c = await yes("bo", "comment", p.id, { body: "🌿" });
      assert.equal((await yes("", "comments", p.id)).items.length, 0);
      await approve(c.id);
      const line = (await yes("bo", "memberFeed")).items[0];
      assert.deepEqual([line.likes, line.liked, line.comments], [1, true, 1]);
      await yes("bo", "unlike", p.id);
      assert.equal((await yes("", "comments", p.id)).items[0].body, "🌿");
      await yes("bo", "followUser", "ada", {});
      assert.equal((await yes("bo", "userGarden", "ada")).items.length, 0);
      await yes("ada", "setGardenPrivacy", "", { visible: true });
      assert.deepEqual((await yes("bo", "userGarden", "ada")).items, [
        { id: "pip", name: "Pip" },
      ]);
      assert.equal(
        (
          await yes(
            "bo",
            "memberFeed",
            "",
            undefined,
            "?scope=following&zone=garden&pet=pip",
          )
        ).items.length,
        1,
      );
      assert.equal(
        (await yes("bo", "memberFeed", "", undefined, "?zone=wetland")).items
          .length,
        0,
      );
      await yes("ada", "say", "orchard", { body: "Here we are" });
      await yes("bo", "hideAuthor", p.id, {});
      assert.equal((await yes("bo", "memberFeed")).items.length, 0);
      assert.equal(
        (await yes("bo", "roomMessages", "orchard")).items.length,
        0,
      );
      assert.equal((await yes("ada", "memberComments", p.id)).items.length, 0);
      assert.equal((await yes("ada", "memberFeed")).items[0].comments, 0);
      for (const [who, other] of [
        ["bo", "ada"],
        ["ada", "bo"],
      ]) {
        assert.equal((await call(who, "userGarden", other)).s, 404);
        assert.equal((await call(who, "followUser", other, {})).s, 404);
      }
      assert.equal((await call("bo", "like", p.id, {})).s, 404);
      await yes("bo", "unblockAuthor", "ada");
      assert.equal((await yes("bo", "userGarden", "ada")).following, false);
      assert.equal((await call("bo", "removePost", p.id)).s, 404);
      await yes("ada", "removePost", p.id);
      assert.equal((await call("", "comments", p.id)).s, 404);
      assert.equal(
        (
          await call("cee", "report", "", {
            post_id: c.id,
            reason: "invisible",
          })
        ).s,
        404,
      );
    },
  );
  await t.test(
    "private group rejects former adopters even if they know a message ID",
    async () => {
      await yes("bo", "adopt", "pip", { agreement: true });
      const msg = await yes("ada", "familyMessage", "pip", {
        body: "Hello at our cabin",
      });
      assert.equal(msg.state, "published");
      assert.equal(
        (await yes("bo", "familyMessages", "pip")).items[0].mine,
        false,
      );
      assert.equal((await call("", "publicPost", msg.id)).s, 404);
      const events = await db.tx((sql) =>
        sql(
          "select channel,detail from event_outbox where kind='family.changed'",
        ),
      );
      assert.ok(
        events.every(
          (r) =>
            ["user:ada", "user:bo"].includes(r.channel) &&
            !JSON.stringify(r.detail).includes("Hello"),
        ),
      );
      const checkpoint = await db.tx(
        async (sql) =>
          (await sql("select max(seq) as seq from event_outbox"))[0].seq,
      );
      await yes("bo", "unadopt", "pip");
      const updates = await db.tx((sql) =>
        sql(
          "select channel,detail from event_outbox where seq>$1 and kind='family.changed'",
          [checkpoint],
        ),
      );
      assert.ok(
        updates.some((x) => x.channel === "user:bo" && x.detail.pet === "pip"),
        "the former member must invalidate their open view",
      );
      assert.equal((await call("bo", "familyMessages", "pip")).s, 404);
      assert.equal(
        (await call("bo", "report", "", { post_id: msg.id, reason: "attempt" }))
          .s,
        404,
      );
      assert.equal((await call("bo", "hideAuthor", msg.id, {})).s, 404);
    },
  );
  await t.test(
    "photos remain private until approval, and removing the original invalidates all shares",
    async () => {
      const photo = await yes("ada", "capture", "pip", {
        camera: "wide",
        frame: "garden",
        sticker: "heart",
      });
      for (const [who, pet] of [
        ["bo", "pip"],
        ["ada", "moss"],
      ])
        assert.equal(
          (await call(who, "post", "", { body: "no", pet, photo_id: photo.id }))
            .s,
          404,
        );
      const p = await post("Leaf", { photo_id: photo.id });
      assert.equal((await call("", "postImage", p.id)).s, 404);
      await login("support");
      assert.equal((await call("", "reviewAttachment", p.id)).s, 403);
      await login("operations");
      const early = await call("", "moderate", p.id, { decision: "published" });
      assert.equal(early.v.error.code, "PREVIEW_REQUIRED");
      const preview = await yes("", "reviewAttachment", p.id);
      assert.equal(preview.png_base64, "private-image-bytes");
      await login("operations");
      const stale = await call("", "moderate", p.id, {
        decision: "published",
        preview_key: preview.preview_key,
      });
      assert.equal(stale.v.error.code, "PREVIEW_REQUIRED");
      const current = await yes("", "reviewAttachment", p.id);
      await yes("", "moderate", p.id, {
        decision: "published",
        preview_key: current.preview_key,
      });
      const audit = await db.tx((sql) =>
        sql("select action,detail from audit where target=$1", [p.id]),
      );
      assert.ok(audit.some((x) => x.action === "reviewAttachment"));
      assert.ok(!JSON.stringify(audit).includes(current.preview_key));
      assert.equal(
        (await yes("", "postImage", p.id)).png_base64,
        "private-image-bytes",
      );
      assert.ok(
        !JSON.stringify(await yes("", "publicPost", p.id)).includes(photo.id),
      );
      await yes("ada", "removeSnapshot", photo.id);
      assert.equal((await call("", "postImage", p.id)).s, 404);
      assert.equal((await call("", "publicPost", p.id)).s, 404);
    },
  );
  await t.test(
    "a served receipt is scoped to sponsor and pet; a withdrawn post blocks future MP4 ranges",
    async () => {
      await writeFile(
        join(dir, "sample.mp4"),
        Buffer.from("synthetic-fixture"),
      );
      const slot = "pip-" + day(now) + "-snack";
      await db.tx(async (sql) => {
        await sql(
          "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values('o','ada',$1,'key','served',250,$2,$2)",
          [slot, now],
        );
        await sql(
          "insert into jobs(id,pet,slot,state,due_ms,created_ms,served_ms) values('j','pip',$1,'served',$2,$2,$2)",
          [slot, now],
        );
        await sql("insert into job_orders values('j','o')");
        await sql("insert into ledger values('served-j','j','served',1,$1)", [
          now,
        ]);
        await sql("insert into receipts values('rec','j','video',$1,'[]')", [
          JSON.stringify({ landscape: "sample.mp4" }),
        ]);
      });
      for (const [who, pet] of [
        ["bo", "pip"],
        ["ada", "moss"],
      ])
        assert.equal(
          (await call(who, "post", "", { body: "no", pet, receipt_id: "rec" }))
            .s,
          404,
        );
      const p = await post("Meal time", { receipt_id: "rec" });
      const url = env.mediaBase + "/post/" + p.id + ".mp4";
      const range = () => fetch(url, { headers: { range: "bytes=0-3" } });
      assert.equal((await range()).status, 404);
      const preview = await yes("", "reviewAttachment", p.id);
      await yes("", "moderate", p.id, {
        decision: "published",
        preview_key: preview.preview_key,
      });
      assert.equal((await yes("", "publicPost", p.id)).video_url, url);
      const r = await range();
      assert.equal(r.status, 206);
      assert.equal(await r.text(), "synt");
      await yes("bo", "report", "", { post_id: p.id, reason: "check this" });
      assert.deepEqual((await yes("", "moderation")).items[0].reports, [
        "check this",
      ]);
      await yes("", "moderate", p.id, { decision: "rejected" });
      assert.equal((await range()).status, 404);
      assert.equal((await call("", "publicPost", p.id)).s, 404);
    },
  );
  await t.test(
    "official badges are server assigned, access is role-specific, muting covers all four text surfaces and voice",
    async () => {
      await login("keeper");
      const p = await yes("", "officialPost", "", {
        body: "A new tunnel arrived.",
        category: "unboxing",
        pet: "clover",
      });
      assert.equal(
        (await yes("", "feed", "", undefined, "?scope=official")).items[0]
          .official,
        "keeper",
      );
      assert.equal(
        (
          await call("bo", "post", "", {
            pet: "pip",
            body: "hi",
            official: "keeper",
          })
        ).s,
        422,
      );
      const mute = { hours: 1, reason: "Repeated solicitation" };
      assert.equal((await call("", "muteMember", "ada", mute)).s, 403);
      await login("operations");
      const suspect = await post("call me at 555-000-1111");
      assert.ok(
        (await yes("", "moderation")).items
          .find((x: any) => x.id === suspect.id)
          .flags.includes("CONTACT_INFORMATION"),
      );
      await yes("", "muteMember", "ada", mute);
      for (const [op, id, body] of [
        ["say", "orchard", { body: "hey" }],
        ["familyMessage", "pip", { body: "hi" }],
        ["post", "", { pet: "pip", body: "hey" }],
        ["comment", p.id, { body: "hi" }],
        ["submitVoice", "pip", { language: "en", pcm16le: "AAAA" }],
      ] as const) {
        const r = await call("ada", op, id, body);
        assert.equal(
          r.v.error?.code,
          "COMMUNITY_MUTED",
          op + " " + JSON.stringify(r),
        );
      }
      assert.ok((await yes("ada", "memberFeed")).items.length);
      now += 3600000;
      await login("operations");
      assert.equal((await yes("", "activeMutes")).items.length, 0);
      await yes("ada", "say", "orchard", { body: "back" });
      await yes("", "muteMember", "ada", mute);
      await yes("", "unmuteMember", "ada");
      await yes("", "withdrawOfficial", p.id);
      assert.equal((await call("", "publicPost", p.id)).s, 404);
      const logs = await db.tx((sql) =>
        sql("select action from audit where target='ada' order by ts"),
      );
      assert.equal(logs.filter((l) => l.action === "muteMember").length, 2);
    },
  );
  await t.test(
    "stable same-time pagination, export and closing an account",
    async () => {
      await db.tx(async (sql) => {
        for (let i = 0; i < 29; i++)
          await sql(
            "insert into contributions(id,owner_id,pet,channel,body,state,ts) values($1,'ada','moss','post','event','published',$2)",
            [uuid(), now],
          );
      });
      const a = await yes("", "feed", "", undefined, "?pet=moss"),
        b = await yes(
          "",
          "feed",
          "",
          undefined,
          "?pet=moss&cursor=" + encodeURIComponent(a.next_cursor),
        );
      assert.equal(a.items.length, 25);
      assert.equal(b.next_cursor, null);
      assert.equal(new Set([...a.items, ...b.items].map((x) => x.id)).size, 29);
      assert.equal(
        (await call("", "feed", "", undefined, "?cursor=bad")).s,
        422,
      );
      await yes("ada", "exportMe", "", {});
      assert.equal(JSON.parse(mail.at(-1)!).community.garden_visible, true);
      await db.tx(async (sql) => {
        await sql("update users set deletion_ms=$1 where id='ada'", [
          now + 1000,
        ]);
      });
      assert.equal((await call("", "publicPost", a.items[0].id)).s, 404);
      await db.tx(async (sql) => {
        await expireAccounts(sql, now + 1000);
      });
      assert.equal((await yes("", "feed")).items.length, 0);
    },
  );
});
