import test from "node:test";
import assert from "node:assert/strict";
import { operations } from "../packages/contracts/operations";
import { DAY, type Runtime, sha } from "../services/api/base";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { mediaURL } from "../services/api/stream";
import { wishFixture } from "./wish-fixture";

test("wishlist unboxing keeps the arrival deadline, requires review, and revokes every media range", async (t) => {
  let now = Date.parse("2026-12-11T10:00:00Z");
  const fixture = await wishFixture(t),
    db = await database();
  const env: Runtime = {
    now: () => now,
    local: true,
    secret: "unbox-test",
    mediaBase: "",
    staffKeys: {
      operations: "ops",
      keeper: "keep",
      vet: "vet",
      support: "help",
    },
    mail: async () => {},
    evidence: fixture.evidence,
  };
  const app = await server(db, env, fixture.root);
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  env.mediaBase = host + "/media";
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const good = "pond-hide",
    order = "alice-gift";
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "eve", "visitor"]) {
      await sql(
        "insert into users(id,nickname,guest,adult,created_ms) values($1,$1,$2,true,$3)",
        [id, id === "visitor", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 10 * DAY],
      );
    }
    for (const id of ["alice", "bob"])
      await sql(
        `insert into retail values($1,$2,$3,3,300,$1,null,'contributed',$4,null)`,
        [id + "-gift", id, good, now],
      );
    await sql(
      "update goods set state='funded',funded=target,stock=0 where id=$1",
      [good],
    );
  });
  type Actor = string | { cookie: string; csrf: string };
  async function call(
    actor: Actor,
    op: keyof typeof operations,
    id = good,
    body?: object,
  ) {
    const spec = operations[op];
    const response = await fetch(host + spec.path.replace("{id}", id), {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        ...(typeof actor === "string"
          ? { authorization: actor ? "Bearer " + actor : "" }
          : { cookie: actor.cookie, "x-csrf-token": actor.csrf }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      s: response.status,
      v: await response.json(),
      headers: response.headers,
    };
  }
  async function yes(...args: Parameters<typeof call>) {
    const result = await call(...args);
    assert.equal(result.s, 200, args[1] + " " + JSON.stringify(result.v));
    return result.v;
  }
  async function login(role: string) {
    const result = await call("", "staffLogin", "", {
      role,
      password: env.staffKeys[role],
    });
    assert.equal(result.s, 200);
    return {
      cookie: result.headers.get("set-cookie")!.split(";")[0],
      csrf: result.v.csrf as string,
    };
  }
  const upload = { state: "opened", video_base64: fixture.video_base64 };
  let keeper = await login("keeper"),
    ops = await login("operations"),
    other = await login("operations");
  const today = async () =>
    (await yes(keeper, "todayCare")).items.filter(
      (r: any) => r.type === "unbox",
    );
  const mine = async () =>
    (await yes("alice", "retailOrders")).items.find((r: any) => r.id === order);
  const fetchPreview = (url: string, cookie = ops.cookie, method = "GET") =>
    fetch(host + url, { method, headers: { cookie } });
  const counters = async () =>
    db.tx(
      async (sql) =>
        (
          await sql(`select
    (select count(*)::int from growth_badges where kind='wish_fulfilled') as badges,
    (select count(*)::int from notices where kind='wish.opened') as notices`)
        )[0],
    );

  await t.test(
    "separate roles, ordered transitions and an overdue task that survives until submission",
    async () => {
      assert.equal((await call(await login("support"), "wishDesk")).s, 403);
      assert.equal((await call(await login("vet"), "wishDesk")).s, 403);
      assert.equal(
        (await call(keeper, "fulfilWish", good, { state: "ordered" })).s,
        403,
      );
      assert.equal(
        (await call(ops, "fulfilWish", good, { state: "arrived" })).s,
        409,
      );
      assert.equal(
        (await call(ops, "fulfilWish", "park-postcards", { state: "ordered" }))
          .s,
        404,
      );
      await yes(ops, "fulfilWish", good, { state: "ordered" });
      assert.equal((await call(keeper, "fulfilWish", good, upload)).s, 409);
      assert.deepEqual(await today(), []);
      const arrival = now;
      const marked = await Promise.all(
        [ops, other].map((actor) =>
          call(actor, "fulfilWish", good, { state: "arrived" }),
        ),
      );
      assert.deepEqual(marked.map((r) => r.s).sort(), [200, 409]);
      const [task] = await today();
      assert.equal(task.id, good);
      assert.equal(task.name, "Moss");
      assert.equal(task.product, "A new basking hide");
      assert.equal(task.due_ms, arrival + 3 * DAY);
      assert.equal(task.overdue, false);
      now += 3 * DAY + 1;
      [keeper, ops, other] = await Promise.all(
        ["keeper", "operations", "operations"].map(login),
      );
      const [overdue] = await today();
      assert.equal(overdue.overdue, true);
      assert.equal(overdue.due_ms, task.due_ms);
      assert.equal((await call(ops, "fulfilWish", good, upload)).s, 403);
      assert.equal(
        (await call(keeper, "fulfilWish", good, { state: "opened" })).s,
        422,
      );
      assert.equal(
        (
          await call(keeper, "fulfilWish", good, {
            ...upload,
            video_base64: "A".repeat(128),
          })
        ).v.error.code,
        "INVALID_VIDEO",
      );
      assert.equal((await today()).length, 1);
      const submitted = await Promise.all(
        [keeper, await login("keeper")].map((who) =>
          call(who, "fulfilWish", good, upload),
        ),
      );
      assert.deepEqual(submitted.map((s) => s.s).sort(), [200, 409]);
      assert.deepEqual(await today(), []);
      assert.equal((await mine()).state, "contributed");
      assert.equal((await mine()).video_available, false);
      assert.deepEqual(await counters(), { badges: 0, notices: 0 });
      assert.equal((await call("alice", "wishVideo", order)).s, 404);
      const desk = await yes(ops, "wishDesk");
      assert.ok(
        desk.items.some(
          (r: any) => r.id === good && r.review_state === "pending",
        ),
      );
      assert.doesNotMatch(
        JSON.stringify(desk),
        /evidence|video_base64|preview_key|alice-gift/,
      );
      const [row] = await db.tx((sql) =>
        sql("select evidence from wish_deliveries where good=$1", [good]),
      );
      assert.equal((await fetch(mediaURL(env, now, row.evidence))).status, 403);
    },
  );
  await t.test(
    "operational review needs a preview of this exact upload in the same session",
    async () => {
      assert.equal((await call(keeper, "previewWish")).s, 403);
      const preview = await yes(ops, "previewWish"),
        proof = { decision: "approved", preview_key: preview.preview_key };
      assert.equal((await fetchPreview(preview.video_url, "")).status, 404);
      assert.equal(
        (await fetchPreview(preview.video_url, other.cookie)).status,
        404,
      );
      assert.equal(
        (await fetchPreview(preview.video_url, ops.cookie, "HEAD")).status,
        200,
      );
      assert.equal(
        (await call(ops, "reviewWish", good, proof)).v.error.code,
        "PREVIEW_REQUIRED",
      );
      assert.equal((await fetchPreview(preview.video_url)).status, 200);
      assert.equal(
        (await call(other, "reviewWish", good, proof)).v.error.code,
        "PREVIEW_REQUIRED",
      );
      assert.equal((await call(keeper, "reviewWish", good, proof)).s, 403);
      now += 600000;
      assert.equal(
        (await call(ops, "reviewWish", good, proof)).v.error.code,
        "PREVIEW_REQUIRED",
      );
      assert.equal((await fetchPreview(preview.video_url)).status, 404);
      const retry = await yes(ops, "previewWish");
      assert.equal((await fetchPreview(retry.video_url)).status, 200);
      await yes(ops, "reviewWish", good, {
        decision: "rejected",
        preview_key: retry.preview_key,
      });
      assert.equal((await today())[0].overdue, true);
      await yes(keeper, "fulfilWish", good, upload);
      assert.equal(
        (
          await call(ops, "reviewWish", good, {
            ...proof,
            preview_key: retry.preview_key,
          })
        ).v.error.code,
        "PREVIEW_REQUIRED",
      );
      assert.deepEqual(await counters(), { badges: 0, notices: 0 });
      const current = await yes(ops, "previewWish");
      assert.equal((await fetchPreview(current.video_url)).status, 200);
      const actions = await Promise.all(
        [0, 1].map(() =>
          call(ops, "reviewWish", good, {
            decision: "approved",
            preview_key: current.preview_key,
          }),
        ),
      );
      assert.deepEqual(actions.map((r) => r.s).sort(), [200, 409]);
      assert.equal((await fetchPreview(current.video_url)).status, 404);
      assert.deepEqual(await counters(), { badges: 0, notices: 0 });
      const item = await mine();
      assert.equal(item.kind, "wish");
      assert.equal(item.name, "A new basking hide");
      assert.equal(item.pet, "moss");
      assert.equal(item.state, "served");
      assert.equal(item.video_available, true);
    },
  );
  await t.test(
    "only contributors receive playback tickets, which expire and stop working after logout or withdrawal",
    async () => {
      assert.equal((await call("", "wishVideo", order)).s, 401);
      assert.equal((await call("visitor", "wishVideo", order)).s, 403);
      assert.equal((await call("eve", "wishVideo", order)).s, 404);
      assert.equal((await call("bob", "wishVideo", order)).s, 404);
      const bob = await yes("bob", "wishVideo", "bob-gift");
      await db.tx((sql) => sql("delete from sessions where id='bob'"));
      assert.equal((await fetch(bob.video_url)).status, 404);
      const ticket = await call("alice", "wishVideo", order);
      assert.equal(ticket.s, 200);
      assert.match(ticket.headers.get("cache-control")!, /no-store/);
      assert.doesNotMatch(ticket.v.video_url, /evidence|alice|pond-hide/);
      const range = (url: string) =>
        fetch(url, { headers: { range: "bytes=0-7" } });
      const r = await range(ticket.v.video_url);
      assert.equal(r.status, 206);
      assert.match(r.headers.get("cache-control")!, /no-store/);
      assert.equal((await r.arrayBuffer()).byteLength, 8);
      now = ticket.v.expires_ms;
      assert.equal((await range(ticket.v.video_url)).status, 404);
      const current = await yes("alice", "wishVideo", order);
      assert.equal((await range(current.video_url)).status, 206);
      await yes(ops, "reviewWish", good, { decision: "withdrawn" });
      assert.equal((await range(current.video_url)).status, 404);
      assert.equal((await call("alice", "wishVideo", order)).s, 404);
      assert.equal((await mine()).video_available, false);
      assert.equal((await today())[0].review_state, "withdrawn");
      await yes(keeper, "fulfilWish", good, upload);
      const replacement = await yes(ops, "previewWish");
      assert.equal((await fetchPreview(replacement.video_url)).status, 200);
      await yes(ops, "reviewWish", good, {
        decision: "approved",
        preview_key: replacement.preview_key,
      });
      assert.equal((await range(current.video_url)).status, 404);
      assert.equal((await mine()).video_available, true);
      assert.deepEqual(await counters(), { badges: 0, notices: 0 });
      const audit = await db.tx((sql) =>
        sql("select action,detail from audit where target=$1", [good]),
      );
      assert.ok(audit.some((r) => r.action === "previewWish"));
      assert.doesNotMatch(
        JSON.stringify(audit),
        /preview_key|video_base64|evidence\.mp4/,
      );
      assert.ok(!JSON.stringify(audit).includes(fixture.video_base64));
      assert.ok(!JSON.stringify(audit).includes(replacement.preview_key));
    },
  );
});
