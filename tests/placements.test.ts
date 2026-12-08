import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, sha } from "../services/api/base";
import { operations } from "../packages/contracts/operations";

test("local rescue placements require site and resident clearance, guardian review and verified handoff", async (t) => {
  let now = Date.parse("2026-12-10T15:30:00Z");
  const db = await database(),
    staffKeys = {
      keeper: "keep",
      vet: "vet",
      support: "help",
      operations: "ops",
      admin: "root",
    };
  const env = {
    now: () => now,
    local: true,
    secret: "placement",
    mediaBase: "http://example.test/media",
    staffKeys,
    mail: async () => {},
  };
  const app = await server(db, env, ".local/media");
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
  const adopt = (who: string, pet = "pip") =>
    yes(who, "adopt", pet, { agreement: true });
  const apply = (who: string, pet = "pip") =>
    call(who, "applyAdoption", pet, { agreement: true });
  const enable = (enabled = true) =>
    yes("", "placementAccess", "", { enabled, qualified: enabled });
  const configure = (pet = "pip", adoptable = true) =>
    yes("", "setPlacementProfile", pet, { rescue: true, adoptable });
  const desk = async (pet = "pip") =>
    (await yes("", "placementDesk")).items.find((r: any) => r.id === pet);
  const status = (who: string, pet = "pip") => yes(who, "placementStatus", pet);
  const move = (id: string, body: object) =>
    call("", "moveApplication", id, body);
  const approve = { state: "approved", local_reviewed: true };
  const handoff = {
    state: "completed",
    handoff_verified: true,
    confirm_name: "Pip",
  };
  await db.tx(async (sql) => {
    await sql("update users set adult=true where id in ('alice','bob','dana')");
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('sun','terrace','Sun','cat','garden','{}')",
    );
    await sql(
      "insert into bond_events values('bob','pip','visit','trusted',100,'2026-12-10',$1,true)",
      [now],
    );
  });
  assert.equal((await apply("guest")).s, 403);
  assert.equal((await apply("alice")).v.error.code, "FEATURE_CLOSED");
  await login("keeper");
  assert.equal((await call("", "placementDesk")).s, 403);
  assert.equal(
    (
      await call("", "setPlacementProfile", "pip", {
        rescue: true,
        adoptable: true,
      })
    ).s,
    403,
  );
  await login("operations");
  assert.equal(
    (await call("", "placementAccess", "", { enabled: true, qualified: true }))
      .s,
    403,
  );
  await login("admin");
  assert.equal(
    (await call("", "flag", "real_adoption", { enabled: true })).s,
    409,
  );
  assert.equal(
    (await call("", "placementAccess", "", { enabled: true, qualified: false }))
      .s,
    409,
  );
  await enable();
  assert.equal((await apply("alice")).v.error.code, "PLACEMENT_INELIGIBLE");
  assert.equal(
    (
      await call("", "setPlacementProfile", "clover", {
        rescue: true,
        adoptable: true,
      })
    ).s,
    409,
  );
  assert.equal(
    (
      await call("", "setPlacementProfile", "pip", {
        rescue: false,
        adoptable: true,
      })
    ).s,
    409,
  );
  await configure();
  await configure("sun");
  assert.equal((await apply("alice")).v.error.code, "ADOPTION_REQUIRED");
  for (const who of ["alice", "bob", "erin"]) await adopt(who);
  assert.equal((await apply("erin")).v.error.code, "ADULT_REQUIRED");
  assert.equal(
    (await call("alice", "applyAdoption", "pip", { agreement: false })).s,
    422,
  );
  const [a, a2] = await Promise.all([apply("alice"), apply("alice")]);
  assert.equal(a.s, 200, JSON.stringify(a.v));
  assert.equal(a.v.id, a2.v.id);
  assert.equal((await status("alice")).applications.length, 1);
  assert.deepEqual((await status("bob")).applications, []);
  assert.equal((await call("bob", "withdrawPlacement", a.v.id, {})).s, 404);
  now += 100;
  const b = await apply("bob");
  assert.equal(b.s, 200);
  const queue = (await desk()).applications;
  assert.equal(queue[0].id, b.v.id);
  assert.equal(queue[0].guardian, true);
  assert.equal((await status("alice")).guardian, false);
  assert.equal((await status("bob")).guardian, true);
  assert.equal((await move(a.v.id, approve)).v.error.code, "GUARDIAN_PENDING");
  assert.equal((await move(b.v.id, { state: "approved" })).s, 422);
  assert.equal((await move(b.v.id, handoff)).s, 409);
  await login("vet");
  assert.equal((await move(b.v.id, approve)).s, 403);
  assert.ok(
    !(await yes("", "applications")).items.some(
      (r: any) => r.kind === "real_adoption",
    ),
  );
  await login("operations");
  assert.equal((await move(b.v.id, approve)).s, 200);
  assert.equal(
    (await move(a.v.id, approve)).v.error.code,
    "PLACEMENT_RESERVED",
  );
  await adopt("dana");
  assert.equal((await apply("dana")).v.error.code, "PLACEMENT_RESERVED");
  assert.equal((await move(b.v.id, { state: "completed" })).s, 422);
  assert.equal(
    (await move(b.v.id, { ...handoff, confirm_name: "Moss" })).s,
    422,
  );
  await login("keeper");
  assert.equal((await move(b.v.id, handoff)).s, 403);
  await login("admin");
  await enable(false);
  assert.equal((await move(b.v.id, handoff)).v.error.code, "FEATURE_CLOSED");
  await enable();
  await configure("pip", false);
  assert.equal(
    (await move(b.v.id, handoff)).v.error.code,
    "PLACEMENT_INELIGIBLE",
  );
  await configure();
  env.local = false;
  assert.equal((await move(b.v.id, handoff)).v.error.code, "FEATURE_CLOSED");
  assert.equal(
    (await call("", "placementAccess", "", { enabled: true, qualified: true }))
      .s,
    409,
  );
  env.local = true;
  await db.tx((sql) =>
    sql(
      "insert into applications(id,owner_id,pet,kind,state,ts) values('away','dana','pip','sleepovers','away',$1)",
      [now],
    ),
  );
  assert.equal((await move(b.v.id, handoff)).v.error.code, "STAY_IN_PROGRESS");
  assert.equal((await status("bob")).applications[0].state, "approved");
  assert.equal((await status("bob")).applications[0].completed_ms, null);
  await db.tx((sql) =>
    sql("update applications set state='returned' where id='away'"),
  );
  await login("operations");
  const completed = await move(b.v.id, handoff);
  assert.equal(completed.s, 200, JSON.stringify(completed.v));
  assert.equal((await status("bob")).applications[0].state, "completed");
  assert.equal((await status("alice")).applications[0].state, "declined");
  assert.equal((await move(b.v.id, handoff)).s, 409);
  assert.equal((await apply("dana")).v.error.code, "PET_UNAVAILABLE");
  const end = await db.tx(async (sql) => {
    const [departure] = await sql(
      "select reason from resident_departures where pet='pip'",
    );
    const alerts = await sql(
      "select user_id,kind from notices where kind like 'placement.%' order by user_id,kind",
    );
    return { departure, alerts };
  });
  assert.equal(end.departure.reason, "adopted");
  assert.deepEqual(end.alerts, [
    { user_id: "alice", kind: "placement.declined" },
    { user_id: "bob", kind: "placement.approved" },
    { user_id: "bob", kind: "placement.completed" },
  ]);
  assert.equal((await yes("bob", "adoptionQuota")).used, 0);
  assert.equal((await yes("bob", "adoptions")).items[0].pet, "pip");
  await adopt("alice", "sun");
  const cat = await apply("alice", "sun");
  assert.equal(cat.s, 200);
  assert.equal((await move(cat.v.id, approve)).s, 200);
  assert.equal((await desk("sun")).reserved, true);
  await yes("alice", "unadopt", "sun");
  assert.equal((await desk("sun")).reserved, false);
  assert.equal(
    (await status("alice", "sun")).applications[0].state,
    "withdrawn",
  );
  await adopt("alice", "sun");
  assert.equal(
    (await move(cat.v.id, { ...handoff, confirm_name: "Sun" })).v.error.code,
    "INVALID_TRANSITION",
  );
  await adopt("bob", "sun");
  const other = await apply("bob", "sun");
  assert.equal((await move(other.v.id, approve)).s, 200);
  assert.equal((await desk("sun")).reserved, true);
  await db.tx((sql) =>
    sql("update users set deletion_ms=$1 where id='bob'", [now + DAY]),
  );
  assert.equal((await desk("sun")).reserved, false);
  await db.tx((sql) => sql("update users set deletion_ms=null where id='bob'"));
  assert.equal((await status("bob", "sun")).applications[0].state, "withdrawn");
  assert.equal(
    (await move(other.v.id, { ...handoff, confirm_name: "Sun" })).s,
    409,
  );
  await yes("alice", "withdrawPlacement", cat.v.id, {});
  await yes("alice", "withdrawPlacement", cat.v.id, {});
  const replacement = await apply("alice", "sun");
  assert.notEqual(replacement.v.id, cat.v.id);
  assert.equal((await move(replacement.v.id, { state: "declined" })).s, 422);
  assert.equal(
    (
      await move(replacement.v.id, {
        state: "declined",
        reason: "Local review could not be completed.",
      })
    ).s,
    200,
  );
  assert.ok(
    (await status("alice", "sun")).applications.some(
      (r: any) => r.reason === "Local review could not be completed.",
    ),
  );
  await login("admin");
  const audit = (await yes("", "audit")).items;
  assert.ok(
    audit.some(
      (r: any) =>
        r.action === "moveApplication" &&
        r.target === b.v.id &&
        r.detail.handoff_verified,
    ),
  );
  assert.ok(
    audit.some(
      (r: any) => r.action === "resident.departed" && r.target === "pip",
    ),
  );
});
