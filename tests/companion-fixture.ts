import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { sha, DAY, type Runtime } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
export async function garden(t: test.TestContext) {
  let now = Date.parse("2026-12-10T17:57:00Z");
  const env: Runtime = {
    now: () => now,
    local: true,
    mail: async () => {},
    mediaBase: "http://localhost/media",
    secret: "only-tests",
    staffKeys: {
      admin: "only-test",
      keeper: "test-keeper",
      support: "test-support",
      finance: "test-finance",
      vet: "test-vet",
    },
  };
  const db = await database(),
    app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of ["a", "b", "c", "visitor"]) {
      await sql(
        "insert into users(id,nickname,adult,guest,created_ms) values($1,$1,true,$2,$3)",
        [id, id === "visitor", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 10 * DAY],
      );
    }
  });
  const sessions = new Map<string, Record<string, string>>();
  async function api(
    who: string,
    op: keyof typeof operations,
    id = "",
    body: any = {},
    status = 200,
    query = "",
  ) {
    const spec = operations[op];
    const r = await fetch(host + spec.path.replace("{id}", id) + query, {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + who,
        "idempotency-key": "repeat",
        ...sessions.get(who),
      },
      body: spec.method === "GET" ? undefined : JSON.stringify(body),
    });
    const data = await r.json();
    assert.equal(
      r.status,
      status,
      op + " " + JSON.stringify(data).slice(0, 220),
    );
    if (op === "staffLogin" && r.ok)
      sessions.set(who, {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      });
    return data;
  }
  const staff = (role: string) =>
    api(role, "staffLogin", "", { role, password: env.staffKeys[role] });
  const rows = (q: string, a: any[] = []) => db.tx((sql) => sql(q, a));
  return {
    db,
    env,
    api,
    staff,
    rows,
    advance: (ms: number) => {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}
