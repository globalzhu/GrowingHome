import assert from "node:assert/strict";
import test from "node:test";
import { database } from "../services/api/db";
import { nonce } from "../services/api/base";
import { server } from "../services/api/server";

test("ECS staff-only server requires same-origin writes, no consumer or simulator routes, no demo seed", async () => {
  const db = await database();
  const origin = "https://petgrowing.com";
  const password = nonce();
  let now = Date.now();
  const app = await server(
    db,
    {
      local: false,
      now: () => now,
      secret: nonce(),
      staffKeys: { admin: password },
      mediaBase: origin + "/media",
      mail: async () => {
        throw Error("Unexpected mail");
      },
    },
    ".",
    { staffOrigin: origin },
  );
  try {
    await app.listen(0, "127.0.0.1");
    const { request } = await import("node:http");
    const url = await app.getUrl();
    const call = async (
      path: string,
      code: number,
      body?: object,
      extra: Record<string, string> = {},
    ) =>
      new Promise<{ json: any; cookie: string }>((resolve, reject) => {
        const req = request(
          url + path,
          {
            method: body ? "POST" : "GET",
            headers: {
              Host: "petgrowing.com",
              Origin: origin,
              "Content-Type": "application/json",
              ...extra,
            },
          },
          (res) => {
            let payload = "";
            res.setEncoding("utf8");
            res.on("data", (b) => (payload += b));
            res.on("end", () => {
              try {
                assert.equal(res.statusCode, code, path);
                resolve({
                  json: JSON.parse(payload),
                  cookie: res.headers["set-cookie"]?.[0] ?? "",
                });
              } catch (e) {
                reject(e);
              }
            });
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    assert.equal((await call("/healthz", 200)).json.mode, "staff");
    await call("/healthz", 403, undefined, { Host: "unexpected.test" });
    await call("/api/v1/auth/guest", 404, {});
    await call("/media/demo.mp4", 404);
    const auth = "/admin/v1/auth/",
      login = { role: "admin", password };
    await call(auth + "login", 403, login, { Origin: "https://other.test" });
    await call(auth + "login", 415, login, { "Content-Type": "text/plain" });
    await call("/admin/v1/equipment", 401);
    const { json, cookie } = await call(auth + "login", 200, login);
    assert.match(cookie, /; Secure/);
    assert.match(cookie, /Max-Age=604800/);
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const session = { Cookie: cookie.split(";")[0] };
    await call(auth + "session", 401);
    await call(auth + "session", 403, undefined, {
      ...session,
      Origin: "https://other.test",
    });
    const restored = await call(auth + "session", 200, undefined, session);
    assert.deepEqual(restored.json, {
      role: "admin",
      csrf: json.csrf,
      remaining_ms: 604800000,
    });
    assert.equal(restored.cookie, "");

    assert.equal(
      (await call("/admin/v1/equipment", 200, undefined, session)).json.plans
        .length,
      43,
    );
    await call(auth + "logout", 403, {}, session);
    const logout = await call(
      auth + "logout",
      200,
      {},
      { ...session, "X-CSRF-Token": json.csrf },
    );
    assert.match(logout.cookie, /; Secure/);
    await call(auth + "session", 401, undefined, session);
    const next = await call(auth + "login", 200, login);
    const saved = { Cookie: next.cookie.split(";")[0] };
    now += 604800000 - 1;
    assert.equal(
      (await call(auth + "session", 200, undefined, saved)).json.remaining_ms,
      1,
    );
    now += 1;
    await call(auth + "session", 401, undefined, saved);
    await call("/admin/v1/equipment", 401, undefined, saved);
    await call("/admin/v1/equipment", 401, undefined, session);
    assert.equal(
      (await db.tx((sql) => sql("select count(*)::int n from pets")))[0].n,
      0,
    );
  } finally {
    await app.close();
    await db.close();
  }
});
