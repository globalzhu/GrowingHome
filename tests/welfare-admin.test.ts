import { historicalMeal } from "./historical-meal";
import assert from "node:assert/strict";
import test from "node:test";
import { operations } from "../packages/contracts/operations";
import { database, type Row } from "../services/api/db";
import { DAY, day, sha, uuid } from "../services/api/base";
import { server } from "../services/api/server";
import { Worker } from "../services/worker/worker";

async function fixture(t: test.TestContext) {
  let now = Date.parse("2026-12-12T17:50:00Z");
  const db = await database(),
    staffKeys = {
      admin: uuid(),
      vet: uuid(),
      keeper: uuid(),
      operations: uuid(),
      support: uuid(),
      finance: uuid(),
    };
  const env = {
    staffKeys,
    secret: uuid(),
    local: true,
    mediaBase: "",
    mail: async () => {},
    now: () => now,
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const out: string[] = [];
  const worker = new Worker(
    db,
    env,
    async (j) => {
      out.push(j.id);
      return { status: "served", units: 1 };
    },
    async () => ({ kind: "video", media: { portrait: "mock.mp4" } }),
  );
  const auth: Record<string, Record<string, string>> = {};
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,adult,guest,created_ms) values('buyer','Buyer',true,false,$1)",
      [now],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values('session','buyer',$1,$2,$3,$3)",
      [sha("buyer"), sha(uuid()), now + 10 * DAY],
    );
  });
  async function api(
    op: keyof typeof operations,
    id = "",
    body?: Row,
    role = "vet",
    code = 200,
    query = "",
  ) {
    const spec = operations[op];
    const r = await fetch(
      (await app.getUrl()) +
        spec.path.replace("{id}", encodeURIComponent(id)) +
        query,
      {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          "idempotency-key": uuid(),
          ...(auth[role] ?? { authorization: "Bearer " + role }),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const data = await r.json();
    assert.equal(r.status, code, op + " " + JSON.stringify(data.error));
    if (op === "staffLogin")
      auth[role] = {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      };
    if (["pet", "pets", "welfareDesk", "petProducts"].includes(op))
      assert.match(r.headers.get("cache-control")!, /no-store/);
    return data;
  }
  for (const [role, password] of Object.entries(staffKeys))
    await api("staffLogin", "", { role, password }, role);
  auth.unsafe = { cookie: auth.vet.cookie };
  const desk = async (id = "pip") =>
    (await api("welfareDesk")).items.find((p: Row) => p.id === id);
  const save = async (p: Row, delta: Row, expected = 200) =>
    api(
      "saveWelfare",
      p.id,
      { version: p.version, policy: { ...p.policy, ...delta } },
      "vet",
      expected,
    );
  const status = async (
    p: Row,
    health: string,
    back: number | null = null,
    note = "",
    code = 200,
  ) =>
    api(
      "setResidence",
      p.id,
      { version: p.version, health, return_ms: back, public_note: note },
      "vet",
      code,
    );
  const slot = (kind: string, d = 0) =>
    "pip-" + day(now + d * DAY) + "-" + kind;
  const historical = async (kind: string, d = 0, paid = true) =>
    (await historicalMeal(db, "buyer", slot(kind, d), now, paid)).id;
  return {
    db,
    login: (role: keyof typeof staffKeys) =>
      api("staffLogin", "", { role, password: staffKeys[role] }, role),
    worker,
    out,
    api,
    desk,
    save,
    status,
    slot,
    historical,
    now: () => now,
    advance: (ms: number) => (now += ms),
  };
}
test("only authorized staff can change welfare; revisions, privacy, historical obligations and autonomous meal continuity", async (t) => {
  const { api, desk, db, save, slot, historical, worker, advance, out } =
    await fixture(t);
  const original = await desk(),
    payload = { version: original.version, policy: original.policy };
  for (const role of ["keeper", "operations", "support", "finance"]) {
    await api("welfareDesk", "", undefined, role, 403);
    await api("weightAlerts", "", undefined, role, 403);
    await api("saveWelfare", "pip", payload, role, 403);
    assert.ok(
      (await api("dashboard", "", undefined, role)).pets.every(
        (p: Row) => !("policy" in p),
      ),
    );
  }
  await api("saveWelfare", "pip", payload, "unsafe", 403);
  await save(original, { weight_min_g: 900 }, 422);
  await save(original, { weight_min_g: 900, weight_max_g: 800 }, 422);
  await save(original, { play_daily_seconds: 1201 }, 422);
  const meal = await historical("meal"),
    snack = await historical("snack"),
    hold = await historical("snack", 1, false);
  advance(8 * 60000);
  await worker.tick();
  assert.equal((await api("order", snack, undefined, "buyer")).state, "served");
  const edited = await save(original, {
    allow_meal: false,
    allow_snack: false,
    weight_min_g: 1234,
    weight_max_g: 9000,
    voice_per_hour: 0,
  });
  assert.ok(edited.version > original.version);
  for (const [op, body] of [
    ["health", { health: "active" }],
    [
      "policy",
      { snacks: 5, cooldown_seconds: 1, quiet_start: 0, quiet_end: 0 },
    ],
  ] as const) {
    assert.equal(
      (await api(op, "pip", body, "vet", 409)).error.code,
      "WELFARE_CHANGED",
    );
  }
  await save(original, { snacks: 5 }, 409);
  assert.equal(
    (await api("order", meal, undefined, "buyer")).state,
    "refunded",
  );
  assert.equal(
    (await api("order", hold, undefined, "buyer")).state,
    "cancelled",
  );
  assert.equal((await api("order", snack, undefined, "buyer")).state, "served");
  for (const op of ["meals", "petProducts"] as const)
    assert.equal(
      (await api(op, "pip", undefined, "buyer", 410)).error.code,
      "COMPANION_COMMERCE_RETIRED",
    );
  assert.equal(
    (await api("createOrder", "", { slot_id: slot("snack") }, "buyer", 410))
      .error.code,
    "COMPANION_COMMERCE_RETIRED",
  );
  const planned = (
    await api("watchMeals", "pip", undefined, "buyer")
  ).items.find((s: Row) => s.id === slot("meal"));
  assert.equal(planned.can_join, false);
  assert.equal(
    (await api("joinMeal", planned.id, {}, "buyer", 409)).error.code,
    "MEAL_OBSERVE_ONLY",
  );
  const previous = await api("pet", "pip");
  assert.equal(previous.welfare.usage.limit, 0);
  assert.equal(previous.welfare.usage.snacks, 1);
  assert.equal(previous.welfare.ledger[0].grams, 5);
  assert.doesNotMatch(
    JSON.stringify(previous),
    /weight_min|weight_max|weight_limited|1234|user_id|device_id|buyer|gateway|origin|latitude|longitude/,
  );
  advance(120000);
  await worker.tick();
  await worker.tick();
  assert.equal(out.filter((x) => x === slot("meal")).length, 1);
  const pet = await api("pet", "pip");
  assert.equal(pet.welfare.usage.meals, 1);
  assert.deepEqual(
    pet.welfare.ledger.map((x: Row) => x.kind),
    ["meal", "snack"],
  );
  assert.equal(
    (await api("pets")).items.find((p: Row) => p.id === "pip").today_slots,
    0,
  );
  assert.equal(
    (
      await db.tx((sql) =>
        sql("select sponsors from receipts where job=$1", [slot("meal")]),
      )
    )[0].sponsors[0],
    "GrowingHome",
  );
  const audit = await db.tx((sql) =>
    sql("select detail from audit where action='saveWelfare'"),
  );
  assert.equal(audit.length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /1234|9000/);
  assert.equal((await desk()).policy.allow_meal, false);
});
test("away preserves eligible historical obligations, blocks early clearance and never resumes automatically", async (t) => {
  const {
    api,
    status,
    desk,
    historical,
    slot,
    advance,
    now,
    worker,
    db,
    out,
    login,
  } = await fixture(t);
  const p = await desk(),
    back = now() + DAY;
  await status(p, "away", null, "", 422);
  await status(p, "away", now() + 31 * DAY, "", 422);
  await status(p, "active", back, "", 422);
  for (const note of [
    "联系 12345678",
    "详情见 https://site.org",
    "10 Main Street",
    "电话 555 0100",
    "地址在一号楼",
  ])
    await status(p, "resting", null, note, 422);
  const today = await historical("meal"),
    early = await historical("snack", 1),
    eligible = await historical("meal", 1),
    hold = await historical("snack", 2, false),
    more = await historical("snack", 2);
  const away = await status(p, "away", back, "正在外出，回来后再见。");
  for (const id of [today, early])
    assert.equal(
      (await api("order", id, undefined, "buyer")).state,
      "refunded",
    );
  assert.equal(
    (await api("order", eligible, undefined, "buyer")).state,
    "paid",
  );
  await api("pay", hold, {}, "buyer", 410);
  assert.equal((await api("order", hold, undefined, "buyer")).state, "pending");
  assert.equal((await api("pet", "pip")).welfare.return_ms, back);
  const planned = (await api("watchMeals", "pip", undefined, "buyer")).items;
  assert.ok(planned.length > 0 && planned.every((s: Row) => !s.can_join));
  await api("joinMeal", slot("meal", 1), {}, "buyer", 409);
  await api(
    "petProducts",
    "pip",
    undefined,
    "vet",
    410,
    "?date=" + day(now() + DAY),
  );
  await api("createOrder", "", { slot_id: slot("snack", 1) }, "buyer", 410);

  await db.tx((sql) =>
    sql(
      "insert into applications(id,owner_id,pet,kind,state,ts) values('stay','buyer','pip','sleepovers','away',$1)",
      [now()],
    ),
  );
  await status(away, "active", null, "", 409);
  await api("health", "pip", { health: "active" }, "vet", 409);
  await db.tx((sql) =>
    sql("update applications set state='returned' where id='stay'"),
  );
  advance(DAY + 600000);
  await worker.tick();
  assert.equal((await api("pet", "pip")).health, "away");
  assert.equal(
    (await api("order", eligible, undefined, "buyer")).state,
    "refunded",
  );
  assert.equal(out.filter((x) => x.startsWith("pip-")).length, 0);
  await api("welfareDesk", "", undefined, "vet", 401);
  await login("vet");
  await login("keeper");
  const active = await status(await desk(), "active");
  assert.equal(active.return_ms, null);
  assert.equal(active.public_note, "");
  assert.equal((await api("order", more, undefined, "buyer")).state, "paid");
  await api("stop", "pip", {}, "keeper");
  assert.equal(
    (await api("order", more, undefined, "buyer")).state,
    "refunded",
  );
  await status(active, "active", null, "", 409);
  const resting = await status(await desk(), "resting", null, "今天安静休息。");
  await api("stop", "pip", {}, "keeper");
  assert.equal((await desk()).public_note, resting.public_note);
  assert.doesNotMatch(
    JSON.stringify(
      await db.tx((sql) =>
        sql("select detail from audit where action='setResidence'"),
      ),
    ),
    /正在外出/,
  );
});
