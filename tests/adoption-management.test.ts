import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, sha, uuid } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { expireAccounts } from "../services/api/auth";

test("adoption caps, concurrent signings, staff releases and departed residents", async (t) => {
  let now = Date.parse("2026-12-10T15:30:00Z");
  const db = await database(),
    staffKeys = {
      keeper: "keep",
      support: "help",
      operations: "ops",
      admin: "root",
    };
  const app = await server(
    db,
    {
      now: () => now,
      local: true,
      secret: "family-management",
      mediaBase: "http://example.test/media",
      staffKeys,
      mail: async () => {},
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "dana", "erin", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms,email) values($1,$1,$2,$3,$4)",
        [id, id === "guest", now, id + "@example.test"],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 14 * DAY],
      );
    }
  });
  let cookie = "",
    csrf = "";
  async function call(
    who: string,
    op: keyof typeof operations,
    id = "pip",
    body?: object,
    key?: string,
    query = "",
  ) {
    const spec = operations[op],
      r = await fetch(host + spec.path.replace("{id}", id) + query, {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          ...(who ? { authorization: "Bearer " + who } : {}),
          ...(key ? { "idempotency-key": key } : {}),
          cookie,
          "x-csrf-token": csrf,
        },
        body: body && JSON.stringify(body),
      });
    const v = await r.json();
    if (op === "staffLogin" && r.ok) {
      cookie = r.headers.get("set-cookie")!.split(";")[0];
      csrf = v.csrf;
    }
    return { s: r.status, v };
  }
  async function yes(...args: Parameters<typeof call>) {
    const r = await call(...args);
    assert.equal(r.s, 200, args[1] + " " + JSON.stringify(r.v));
    return r.v;
  }
  const login = (role: keyof typeof staffKeys) =>
    yes("", "staffLogin", "", { role, password: staffKeys[role] });
  const adopt = (who: string, pet = "pip", key?: string) =>
    yes(who, "adopt", pet, { agreement: true }, key);
  const quota = (who = "alice") => yes(who, "adoptionQuota");
  const desk = async () => (await yes("", "adoptionDesk")).items;
  const resident = async (pet = "pip") =>
    (await desk()).find((r: any) => r.id === pet);
  await db.tx((sql) =>
    sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('reed','riverbank','Reed','dog','garden','{}')",
    ),
  );
  assert.equal((await call("guest", "adoptionQuota")).s, 403);
  assert.deepEqual(await quota(), { maximum: 3, used: 0, remaining: 3 });
  const key = uuid();
  const same = await Promise.all([
    adopt("alice", "pip", key),
    adopt("alice", "pip", key),
  ]);
  const first = same[0].certificate;
  assert.equal(same[1].certificate, first);
  assert.deepEqual(await quota(), { maximum: 3, used: 1, remaining: 2 });
  await adopt("alice", "moss");
  const last = await Promise.all(
    ["clover", "reed"].map((pet) =>
      call("alice", "adopt", pet, { agreement: true }),
    ),
  );
  assert.deepEqual(last.map((r) => r.s).sort(), [200, 409]);
  const failure = last.find((r) => r.s === 409)!.v.error;
  assert.equal(failure.code, "ADOPTION_LIMIT");
  assert.deepEqual(failure.details, { maximum: 3, used: 3, remaining: 0 });
  assert.equal((await adopt("alice")).certificate, first);
  assert.equal((await yes("alice", "adoptions")).items.length, 3);
  const link = (await yes("alice", "shareCertificate", "pip", {})).path
    .split("/")
    .at(-1);
  assert.equal((await call("", "publicCertificate", link)).s, 200);
  await yes("alice", "pat", "pip", {});
  const reason = "Repeated violations of the family guidelines.";
  await login("keeper");
  assert.equal((await call("", "adoptionDesk")).s, 403);
  assert.equal((await call("", "releaseAdoption", first, { reason })).s, 403);
  await login("support");
  assert.equal((await resident()).periods[0].certificate, first);
  assert.equal((await call("", "releaseAdoption", first, { reason })).s, 403);
  await login("operations");
  assert.equal((await call("", "setAdoptionLimit", "", { maximum: 1 })).s, 403);
  assert.equal(
    (await call("", "releaseAdoption", first, { reason: "  " })).s,
    422,
  );
  assert.equal(
    (
      await call("", "releaseAdoption", first, {
        reason: "visit www.example.com",
      })
    ).s,
    422,
  );
  await login("admin");
  assert.equal((await call("", "setAdoptionLimit", "", { maximum: 0 })).s, 422);
  await yes("", "setAdoptionLimit", "", { maximum: 1 });
  assert.equal((await desk())[0].maximum, 1);
  assert.deepEqual(await quota(), { maximum: 1, used: 3, remaining: 0 });
  assert.equal((await adopt("alice", "pip", key)).certificate, first);
  await Promise.all(["bob", "dana", "erin"].map((who) => adopt(who)));
  assert.equal((await yes("guest", "familyCount")).family_count, 4);
  assert.equal((await resident()).family_count, 4);
  assert.equal(
    (await call("bob", "adopt", "moss", { agreement: true })).s,
    409,
  );
  await login("operations");
  now += 1000;
  await yes("", "releaseAdoption", first, { reason });
  await yes("", "releaseAdoption", first, { reason });
  assert.equal(
    (await call("", "releaseAdoption", first, { reason: "Other" })).s,
    409,
  );
  assert.equal((await call("", "publicCertificate", link)).s, 404);
  assert.equal((await call("alice", "shareCertificate", "pip", {})).s, 404);
  assert.equal((await call("alice", "circle")).s, 404);
  assert.equal(
    (await call("alice", "adopt", "pip", { agreement: true }, key)).s,
    409,
  );
  assert.deepEqual(await quota(), { maximum: 1, used: 2, remaining: 0 });
  const record = (await resident()).periods.find(
    (p: any) => p.certificate === first,
  );
  assert.deepEqual(
    {
      reason: record.reason,
      end: record.end_reason,
      active: record.active,
      ended_ms: record.ended_ms,
    },
    { reason, end: "staff", active: false, ended_ms: now },
  );
  assert.equal((await yes("guest", "familyCount")).family_count, 3);
  const details = await yes("alice", "adoptionRelease", first);
  assert.equal(details.reason, reason);
  assert.equal(details.pet, "pip");
  assert.equal((await call("bob", "adoptionRelease", first)).s, 404);
  const alerts = await db.tx((sql) =>
    sql(
      "select user_id,pet,category,ref from notices where kind='adoption.released'",
    ),
  );
  assert.deepEqual(alerts, [
    { user_id: "alice", pet: "pip", category: "relationship", ref: first },
  ]);
  assert.equal(
    (await yes("alice", "progress")).bonds.find((r: any) => r.pet === "pip")
      .points,
    1,
  );
  await login("admin");
  await yes("", "setAdoptionLimit", "", { maximum: 4 });
  now += 1000;
  const next = await adopt("alice", "pip", uuid());
  assert.notEqual(next.certificate, first);
  assert.equal((await call("", "publicCertificate", link)).s, 404);
  await yes("", "releaseAdoption", first, { reason });
  assert.equal(
    (
      await call(
        "alice",
        "unadopt",
        "pip",
        undefined,
        undefined,
        "?certificate=" + first,
      )
    ).s,
    409,
  );
  assert.equal((await adopt("alice")).certificate, next.certificate);
  assert.equal(
    (await resident()).periods.filter((r: any) => r.user_id === "alice").length,
    2,
  );
  assert.equal(
    (await call("alice", "adopt", "pip", { agreement: true }, key)).s,
    409,
  );
  await db.tx((sql) => sql("update pets set health='departed' where id='pip'"));
  assert.deepEqual(await quota(), { maximum: 4, used: 2, remaining: 2 });
  assert.equal((await adopt("alice")).certificate, next.certificate);
  assert.equal(
    (await call("", "releaseAdoption", next.certificate, { reason })).s,
    409,
  );
  await yes("alice", "unadopt", "pip");
  await yes("alice", "unadopt", "pip");
  assert.equal(
    (await call("alice", "adopt", "pip", { agreement: true })).s,
    409,
  );
  assert.equal((await yes("guest", "familyCount")).family_count, 3);
  const audit = (await yes("", "audit")).items;
  assert.ok(
    audit.some(
      (x: any) =>
        x.action === "releaseAdoption" &&
        x.target === first &&
        x.actor === "operations" &&
        x.detail.reason === reason,
    ),
  );
  assert.ok(
    audit.some(
      (x: any) =>
        x.action === "setAdoptionLimit" &&
        x.actor === "admin" &&
        x.detail.maximum === 4,
    ),
  );
  await db.tx(async (sql) => {
    await sql("update users set deletion_ms=$1 where id='alice'", [now]);
    await expireAccounts(sql, now);
    assert.equal(
      (
        await sql("select 1 from adoption_requests where certificate=$1", [
          first,
        ])
      ).length,
      0,
    );
    assert.equal(
      (
        await sql("select 1 from adoption_releases where certificate=$1", [
          first,
        ])
      ).length,
      0,
    );
  });
});
