import assert from "node:assert/strict";
import test from "node:test";
import { database } from "../services/api/db";
import { nonce } from "../services/api/base";
import { server } from "../services/api/server";

test("ECS app registration, isolation, daily interactions, session expiry", async () => {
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
    { staffOrigin: origin, mobile: true },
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
    await db.tx(async (sql) => {
      await sql("insert into gh_unit_kits values('private',1,$1)", [
        {
          unit: {
            species: "东部锦龟",
            age: "成年",
            count: 3,
            purpose: "occupied",
            name: "secret",
          },
          parts: ["secret"],
        },
      ]);
      await sql(
        "insert into gh_app_groups values('pond','private','东部锦龟')",
      );
    });
    const path = "/app/v1/",
      account = { username: "Cloud_1", password: "test-cloud42" };
    await call(path + "home", 401);
    await call(path + "auth/guest", 404, {});
    await call(path + "register", 403, account, {
      Origin: "https://wrong.test",
    });
    await call(path + "register", 422, { ...account, role: "admin" });
    await call(path + "register", 422, { ...account, password: "12345678" });
    const { json: registered } = await call(path + "register", 200, account);
    assert.equal(registered.home.groups[0].count, 3);
    assert.doesNotMatch(
      JSON.stringify(registered),
      /private|secret|device|inventory/,
    );
    await call(path + "register", 409, account);
    await call(path + "login", 401, { ...account, password: "wrong-pass12" });
    const bearer = { Authorization: "Bearer " + registered.token };
    await call("/admin/v1/equipment", 401, undefined, bearer);
    const admin = await call("/admin/v1/auth/login", 200, {
      role: "admin",
      password,
    });
    await call(path + "home", 401, undefined, {
      Cookie: admin.cookie.split(";")[0],
    });
    const preview = (await call(path + "feed", 200)).json;
    assert.equal(preview.username, "");
    assert.equal(preview.groups[0].following, false);
    for (const kind of ["follow", "unfollow", "follow"]) {
      const result = (
        await call(path + "interact", 200, { group: "pond", kind }, bearer)
      ).json;
      assert.equal(result.groups[0].following, kind === "follow");
      assert.equal(result.groups[0].days, 0);
    }
    assert.equal(
      (await call(path + "feed", 200)).json.groups[0].following,
      false,
    );
    const act = { group: "pond", kind: "heart" };
    await call(path + "interact", 422, { ...act, kind: "feed" }, bearer);
    await call(path + "interact", 404, { ...act, group: "none" }, bearer);
    for (const kind of ["heart", "heart", "hello"]) {
      const { json } = await call(
        path + "interact",
        200,
        { ...act, kind },
        bearer,
      );
      assert.equal(json.groups[0].days, 1);
      assert.equal(json.groups[0].hearts, 1);
    }
    await call(path + "logout", 200, {}, bearer);
    await call(path + "home", 401, undefined, bearer);
    const { json: again } = await call(path + "login", 200, account);
    assert.equal(again.home.groups[0].greeted, true);
    const session = { Authorization: "Bearer " + again.token };
    now += 86400000;
    const { json: next } = await call(path + "interact", 200, act, session);
    assert.equal(next.groups[0].days, 2);
    await db.tx((sql) =>
      sql(
        "update gh_unit_kits set data=jsonb_set(data,'{unit,purpose}','\"bench\"')",
      ),
    );
    assert.deepEqual(
      (await call(path + "home", 200, undefined, session)).json.groups,
      [],
    );
    await call(path + "interact", 404, act, session);
    now += 6 * 86400000;
    await call(path + "home", 401, undefined, session);
  } finally {
    await app.close();
    await db.close();
  }
});
