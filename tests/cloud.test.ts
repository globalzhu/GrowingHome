import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { Worker } from "../services/worker/worker";
import { nonce, sign, type Runtime } from "../services/api/base";
test("local park, accounts, commerce, welfare, receipts and staff permissions", async (t) => {
  let now = Date.parse("2026-12-07T17:57:00Z");
  const mailbox: any[] = [];
  const db = await database();
  const env: Runtime = {
    now: () => now,
    local: true,
    secret: "test-key",
    mediaBase: "http://localhost/media",
    staffKeys: {
      vet: "vet-key",
      support: "support-key",
      admin: "admin-key",
      keeper: "keeper-key",
    },
    mail: async (email, purpose, body) => {
      mailbox.push({ email, purpose, body });
    },
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const request = async (
    path: string,
    body?: any,
    token?: string,
    headers: Record<string, string> = {},
    method?: string,
  ) => {
    const r = await fetch(
      url + (path.startsWith("/admin") ? path : "/api/v1" + path),
      {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    const data = await r.json();
    return { status: r.status, data, headers: r.headers };
  };
  const post = async (
    path: string,
    body: any,
    token?: string,
    headers?: Record<string, string>,
  ) => {
    const r = await request(path, body, token, headers);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const get = async (path: string, token?: string) => {
    const r = await request(path, undefined, token);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const authStaff = async (role: string) => {
    const r = await request("/admin/v1/auth/login", {
      role,
      password: role + "-key",
    });
    assert.equal(r.status, 200);
    return {
      cookie: r.headers.get("set-cookie")!.split(";")[0],
      "x-csrf-token": r.data.csrf,
    };
  };
  const key = (k: string) => ({ "idempotency-key": k });
  const slot = "moss-2026-12-07-meal";
  let served = 0;
  const worker = new Worker(
    db,
    env,
    async () => {
      served++;
      return { status: "served", units: 1 };
    },
    async (id) => ({
      kind: "video",
      media: {
        landscape: id + "-landscape.mp4",
        portrait: id + "-portrait.mp4",
      },
    }),
  );
  const guest = await post("/auth/guest", {});
  const g = guest.access_token;
  let member: string, memberId: string;
  await t.test("public habitat excludes device and site data", async () => {
    const h = await get("/home");
    assert.equal(h.pets.length, 3);
    assert.ok(!JSON.stringify(h).match(/latitude|longitude|address|rtsp/i));
    assert.equal((await get("/habitats/pond/playback")).cameras.length, 2);
  });
  await t.test(
    "guest observation, idempotency, receipt, no cross-account access",
    async () => {
      await post("/pets/moss/pat", {}, g);
      const join = "/planned-meals/" + slot + "/join";
      const first = await post(join, {}, g);
      assert.equal(first.joined, true);
      assert.deepEqual(await post(join, {}, g), first);
      await worker.tick();
      assert.equal(served, 0);
      now += 180000;
      await worker.tick();
      await worker.tick();
      assert.equal(served, 3);
      const rs = await get("/me/receipts", g);
      assert.equal(rs.items.length, 1);
      assert.equal((await post(join, {}, g)).receipt_id, rs.items[0].id);
      const s = await post("/share-links", { receipt_id: rs.items[0].id }, g);
      assert.equal((await get("/public/share/" + s.token)).kind, "video");
      const other = await post("/auth/guest", {});
      assert.deepEqual(
        (await get("/me/receipts", other.access_token)).items,
        [],
      );
      assert.equal(
        (
          await request(
            "/share-links",
            { receipt_id: rs.items[0].id },
            other.access_token,
          )
        ).status,
        404,
      );
    },
  );
  const email = "member@example.test";
  await t.test(
    "code rate limit, fifth failure invalidation and guest migration",
    async () => {
      await post("/auth/email/code", { email, purpose: "register" });
      assert.equal(
        (await request("/auth/email/code", { email, purpose: "register" }))
          .status,
        429,
      );
      let code = mailbox.at(-1).body;
      const body = {
        email,
        password: "My-correct-Secret9",
        nickname: "Moss friend",
        age: 19,
        terms: true,
      };
      for (let i = 0; i < 5; i++)
        assert.equal(
          (
            await request(
              "/auth/register",
              { ...body, code: code === "000000" ? "111111" : "000000" },
              g,
            )
          ).status,
          401,
        );
      assert.equal(
        (await request("/auth/register", { ...body, code }, g)).status,
        401,
      );
      now += 61000;
      await post("/auth/email/code", { email, purpose: "register" });
      code = mailbox.at(-1).body;
      const u = await post("/auth/register", { ...body, code }, g);
      assert.equal(u.user_id, guest.user_id);
      memberId = u.user_id;
      const r = await post("/auth/refresh", { refresh_token: u.refresh_token });
      assert.equal(
        (await request("/auth/refresh", { refresh_token: u.refresh_token }))
          .status,
        401,
      );
      member = r.access_token;
      assert.equal((await get("/me/receipts", member)).items.length, 1);
    },
  );
  await t.test(
    "concurrent legacy orders and even correctly signed payment callbacks are retired",
    async () => {
      const orders = await Promise.all(
        [...Array(6)].map((_, i) =>
          request("/orders", { slot_id: slot }, member, key("rush" + i)),
        ),
      );
      assert.ok(
        orders.every(
          (o) =>
            o.status === 410 &&
            o.data.error.code === "COMPANION_COMMERCE_RETIRED",
        ),
      );
      const evt = {
        event_id: "gw-123",
        order_id: "legacy",
        result: "succeeded",
        amount_minor: 250,
        currency: "USD",
      };
      const hdr = {
        "x-signature": sign(env.secret, "payment:" + JSON.stringify(evt)),
      };
      for (const headers of [undefined, hdr, hdr])
        assert.equal(
          (await request("/webhooks/payments/sandbox", evt, undefined, headers))
            .status,
          410,
        );
      await worker.tick();
      assert.equal(served, 3);
      assert.equal(
        (await db.tx((sql) => sql("select 1 from orders"))).length,
        0,
      );
    },
  );
  await t.test("staff ACL, CSRF, rest refunds and audit", async () => {
    const support = await authStaff("support"),
      vet = await authStaff("vet"),
      admin = await authStaff("admin");
    // An outstanding charge that predates the free companion experience.
    const o = { id: "historic-rest" };
    await db.tx(async (sql) => {
      await sql(
        "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values($1,$2,'clover-2026-12-08-snack',$1,'paid',100,$3,$3)",
        [o.id, memberId, now],
      );
      await sql(
        "insert into finance_entries(id,order_id,kind,amount_minor,ts,reason) values('pre-transition',$1,'payment',100,$2,'sandbox')",
        [o.id, now],
      );
    });
    const p = "/admin/v1/pets/clover/health";
    assert.equal(
      (await request(p, { health: "resting" }, undefined, support, "PUT"))
        .status,
      403,
    );
    assert.equal(
      (
        await request(
          p,
          { health: "resting" },
          undefined,
          { cookie: vet.cookie },
          "PUT",
        )
      ).status,
      403,
    );
    assert.equal(
      (await request(p, { health: "resting" }, undefined, vet, "PUT")).status,
      200,
    );
    assert.equal((await get("/orders/" + o.id, member)).state, "refunded");
    assert.equal(
      (
        await request("/admin/v1/audit", undefined, undefined, admin)
      ).data.items.some((a: any) => a.action === "health"),
      true,
    );
  });
  await t.test(
    "shared and unattended meals execute once without orders or user names",
    async () => {
      const vet = await authStaff("vet");
      await request(
        "/admin/v1/pets/clover/health",
        { health: "active" },
        undefined,
        vet,
        "PUT",
      );
      for (let i = 0; i < 3; i++) {
        let token = member;
        if (i) {
          const email = "family" + i + "@example.test";
          await post("/auth/email/code", { email, purpose: "register" });
          token = (
            await post("/auth/register", {
              email,
              code: mailbox.at(-1).body,
              nickname: "Family " + i,
              age: 22,
              password: "Bright-Family99",
              terms: true,
            })
          ).access_token;
        }
        const plan = await post(
          "/planned-meals/moss-2026-12-08-meal/join",
          {},
          token,
        );
        assert.equal(plan.participants, i + 1);
      }
      now = Date.parse("2026-12-08T18:00:00Z");
      await worker.tick();
      await worker.tick();
      const rows = await db.tx((sql) =>
        sql(
          "select j.pet,r.sponsors from jobs j join receipts r on r.job=j.id join slots s on s.id=j.slot where s.kind='meal' and s.day='2026-12-08'",
        ),
      );
      assert.equal(rows.length, 3);
      assert.equal(served, 6);
      assert.equal(
        (await db.tx((sql) => sql("select 1 from job_orders"))).length,
        0,
      );
      assert.deepEqual(
        rows.find((r) => r.pet === "moss")!.sponsors,
        rows.find((r) => r.pet === "clover")!.sponsors,
      );
      assert.doesNotMatch(JSON.stringify(rows), /Moss friend|Family [12]/);
    },
  );
});
