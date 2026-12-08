import { access, stayDraft } from "./stay-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, uuid, type Runtime } from "../services/api/base";
import { Worker } from "../services/worker/worker";
import { operations } from "../packages/contracts/operations";
test("account recovery, care escalation, community and commerce", async (t) => {
  let now = Date.parse("2026-12-07T17:57:00Z");
  const mail: any[] = [];
  const db = await database();
  const env: Runtime = {
    now: () => now,
    toy: async () => ({ status: "applied", position: 38 }),
    secret: "test",
    local: true,
    mediaBase: "http://local/media",
    staffKeys: { admin: "adminpw", operations: "opspw" },
    mail: async (...args) => {
      mail.push(args);
    },
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  let token = "",
    cookie = "",
    csrf = "";
  const call = async (
    op: keyof typeof operations,
    body?: any,
    id = "",
    key?: string,
  ) => {
    const spec = operations[op];
    const r = await fetch(base + spec.path.replace("{id}", id), {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        authorization: token ? "Bearer " + token : "",
        cookie,
        "x-csrf-token": csrf,
        ...(key ? { "idempotency-key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: r.status,
      data: await r.json(),
      cookie: r.headers.get("set-cookie"),
    };
  };
  const yes = async (
    op: keyof typeof operations,
    b?: any,
    id = "",
    key?: string,
  ) => {
    const r = await call(op, b, id, key);
    assert.equal(r.status, 200, op + ": " + JSON.stringify(r.data));
    return r.data;
  };
  const login = async (email: string) => {
    await yes("sendCode", { email, purpose: "login" });
    token = (await yes("loginCode", { email, code: mail.at(-1)[2] }))
      .access_token;
  };
  const email = "reader@example.test",
    password = "Local-Forest-Signin11";
  await yes("sendCode", { email, purpose: "register" });
  const reg = await yes("register", {
    email,
    code: mail.at(-1)[2],
    password,
    nickname: "Forest",
    age: 25,
    terms: true,
  });
  token = reg.access_token;
  const admin = await call("staffLogin", {
    role: "admin",
    password: "adminpw",
  });
  cookie = admin.cookie!.split(";")[0];
  csrf = admin.data.csrf;
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async () => {
      throw Error("forced clip failure");
    },
  );
  await t.test(
    "email rollback revokes session and restores access",
    async () => {
      const next = "new@example.test";
      await yes("emailStart", { email: next, password });
      await yes("emailConfirm", { email: next, code: mail.at(-1)[2] });
      assert.equal((await yes("me")).email, next);
      assert.equal(mail.at(-1)[0], email);
      await yes("emailRevert", { token: mail.at(-1)[2] });
      assert.equal((await call("me")).status, 401);
      now += 61000;
      await login(email);
      assert.equal((await yes("me")).email, email);
    },
  );
  await t.test(
    "community content only appears after moderation, family access requires adoption",
    async () => {
      assert.equal(
        (await call("familyMessages", undefined, "moss")).status,
        404,
      );
      await yes("adopt", { agreement: true }, "moss");
      const p = await yes("post", { pet: "moss", body: "Moss on the rock" });
      assert.equal((await yes("feed")).items.length, 0);
      await yes("moderate", { decision: "published" }, p.id);
      await yes("like", {}, p.id);
      await yes("like", {}, p.id);
      assert.equal((await yes("feed")).items[0].likes, 1);
      await yes("familyMessage", { body: "Hello family" }, "moss");
      await yes("unadopt", undefined, "moss");
      assert.equal(
        (await call("familyMessages", undefined, "moss")).status,
        404,
      );
    },
  );
  await t.test(
    "retired wish, merchandise and payment routes do not write or reserve anything",
    async () => {
      for (const [op, body, id] of [
        ["purchase", { good: "pond-hide", quantity: 6 }, ""],
        [
          "purchase",
          { good: "park-postcards", quantity: 1, address: "old" },
          "",
        ],
        ["address", { recipient: "Demo", delivery: "Demo mailbox" }, ""],
        ["retailPay", {}, "old"],
        ["wishlist", undefined, "moss"],
        ["createOrder", { slot_id: "moss-2026-12-07-snack" }, ""],
        ["pay", {}, "old"],
      ] as const) {
        const result = await call(op, body, id, "retired");
        assert.equal(result.status, 410, op);
        assert.equal(result.data.error.code, "COMPANION_COMMERCE_RETIRED");
      }
      for (const table of ["orders", "retail", "addresses", "payment_events"])
        assert.deepEqual(
          await db.tx((sql) => sql("select 1 from " + table)),
          [],
        );
    },
  );
  await t.test(
    "old offline bookings cannot be reopened even with a zero price or staff access",
    async () => {
      const retired = async (op: keyof typeof operations, body: object) => {
        const result = await call(op, body);
        assert.equal(result.status, 410, op);
        assert.equal(result.data.error.code, "COMPANION_COMMERCE_RETIRED");
      };
      await retired("createVisit", {
        starts_at: new Date(now + 15 * 60000).toISOString(),
        capacity: 1,
        site_id: "park",
        site_name: "GrowingHome",
        guide: "Guided visit",
        duration_minutes: 60,
        price_minor: 0,
        public_at: new Date(now).toISOString(),
        request_id: uuid(),
      });
      await retired("bookVisit", {
        slot_id: "retired",
        request_id: uuid(),
        rules_accepted: true,
        expected_price: 0,
      });
      await retired("stayAccess", access);
      await yes("adopt", { agreement: true }, "moss");
      await retired("applyStay", stayDraft("moss", now));
      assert.deepEqual(
        await db.tx((sql) => sql("select 1 from applications")),
        [],
      );
    },
  );
  await t.test(
    "offline escalation, manual timeout and clip fallback on the original care plan",
    async () => {
      const slot = "moss-2026-12-07-meal";
      await yes("joinMeal", {}, slot);
      await yes("joinMeal", {}, "clover-2026-12-07-meal");
      await yes("faults", { fault: "offline" }, "moss");
      now = Date.parse("2026-12-07T18:00:00Z");
      for (let i = 0; i < 3; i++) {
        await worker.tick();
        now += 4000;
      }
      assert.ok(
        (await yes("jobs")).items.some(
          (j: any) =>
            j.pet === "moss" && j.state === "manual" && j.attempts === 3,
        ),
      );
      for (let i = 0; i < 4; i++) await worker.tick();
      const receipts = (await yes("receipts")).items;
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].kind, "snapshot");
      assert.equal(receipts[0].pet, "clover");
      assert.equal((await yes("joinMeal", {}, slot)).state, "unknown");
      now += DAY;
      await worker.tick();
      await login(email);
      assert.equal((await yes("joinMeal", {}, slot)).state, "cancelled");
      assert.deepEqual(
        await db.tx((sql) =>
          sql("select state,cause from jobs where slot=$1", [slot]),
        ),
        [{ state: "refunded", cause: "manual-timeout" }],
      );
      assert.equal(
        (await db.tx((sql) => sql("select 1 from job_orders"))).length,
        0,
      );
    },
  );
  await t.test(
    "two guests with member accounts get separate 60 second seats",
    async () => {
      const first = await yes("queue", {}, "orchard");
      assert.equal(first.state, "active");
      await yes("command", { mode: "left", command_id: "move-one" }, first.id);
      await yes("command", { mode: "left", command_id: "move-one" }, first.id);
      const saved = token,
        email2 = "play@example.test";
      token = "";
      await yes("sendCode", { email: email2, purpose: "register" });
      token = (
        await yes("register", {
          email: email2,
          password,
          code: mail.at(-1)[2],
          nickname: "Player",
          age: 18,
          terms: true,
        })
      ).access_token;
      assert.equal((await yes("queue", {}, "orchard")).state, "queued");
      assert.equal(
        (
          await call(
            "command",
            { mode: "left", command_id: "move-two" },
            first.id,
          )
        ).status,
        404,
      );
      now += 61000;
      await worker.tick();
      const second = await yes("queueState", undefined, "orchard");
      assert.equal(second.state, "active");
      const renewed = await call("staffLogin", {
        role: "admin",
        password: "adminpw",
      });
      cookie = renewed.cookie!.split(";")[0];
      csrf = renewed.data.csrf;
      await yes("stop", {}, "pip");
      assert.equal(
        (
          await call(
            "command",
            { mode: "right", command_id: "move-two" },
            second.id,
          )
        ).status,
        409,
      );
      token = saved;
    },
  );
  await t.test(
    "deletion refunds, can withdraw, anonymizes after 14 days",
    async () => {
      // A pre-transition paid snack must still be refunded on account closure.
      const o = { id: "legacy-deletion" };
      await db.tx(async (sql) => {
        await sql(
          "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values($1,$2,'clover-2026-12-08-snack',$1,'paid',100,$3,$3)",
          [o.id, reg.user_id, now],
        );
        await sql(
          "insert into finance_entries(id,order_id,kind,amount_minor,ts,reason) values('legacy-charge',$1,'payment',100,$2,'sandbox')",
          [o.id, now],
        );
      });
      await yes("deletion", { password });
      assert.equal((await yes("order", undefined, o.id)).state, "refunded");
      assert.equal(
        (await call("adopt", { agreement: true }, "clover")).status,
        403,
      );
      await yes("undoDeletion");
      await yes("adopt", { agreement: true }, "clover");
      await yes("deletion", { password });
      now += 14 * DAY + 1;
      await worker.tick();
      assert.equal((await call("me")).status, 401);
      await db.tx(async (sql) => {
        for (const table of ["celebrations", "meal_witnesses"])
          assert.deepEqual(
            await sql("select 1 from " + table + " where user_id=$1", [
              reg.user_id,
            ]),
            [],
          );
        assert.deepEqual(
          await sql(
            "select amount_minor from finance_entries where order_id=$1 and kind='refund'",
            [o.id],
          ),
          [{ amount_minor: 100 }],
        );
      });
      assert.equal(
        (
          await db.tx((sql) =>
            sql("select email from users where id=$1", [reg.user_id]),
          )
        )[0].email,
        null,
      );
    },
  );
});
