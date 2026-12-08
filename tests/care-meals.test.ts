import { historicalMeal } from "./historical-meal";
import assert from "node:assert/strict";
import test from "node:test";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, day, nonce, sha } from "../services/api/base";
import { Worker } from "../services/worker/worker";
import { operations } from "../packages/contracts/operations";

test("today's care queue joins manual meals to their original job, with distinct service and refund deadlines", async (t) => {
  const at = Date.parse("2026-12-10T18:00:00Z"),
    half = 1800000;
  let now = at - half - 8000;
  const db = await database(),
    roles = { admin: nonce(), keeper: nonce(), vet: nonce(), support: nonce() };
  const videos: string[] = [],
    dispatched: string[] = [];
  const env = {
    now: () => now,
    local: true,
    staffKeys: roles,
    mediaBase: "",
    secret: nonce(),
    mail: async () => {},
    evidence: async (id: string) => {
      videos.push(id);
      return id + "-evidence.mp4";
    },
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const origin = await app.getUrl();
  env.mediaBase = origin + "/media";
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,adult,guest,created_ms) values('buyer','verified',true,false,$1)",
      [now],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values('member','buyer',$1,$1,$2,$2)",
      [sha("member"), now + 8 * DAY],
    );
  });
  const worker = new Worker(
    db,
    env,
    async (j) => {
      dispatched.push(j.id);
      return { status: "served", units: 1 };
    },
    async (job, _names, _pet, proof) => {
      if (videos.includes(job)) assert.equal(proof, job + "-evidence.mp4");
      return { kind: "video", media: { portrait: job + ".mp4" } };
    },
  );
  const auth: Record<string, Record<string, string>> = {
    buyer: { authorization: "Bearer member" },
  };
  async function request(
    role: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    status = 200,
  ) {
    const route = operations[op],
      r = await fetch(origin + route.path.replace("{id}", id), {
        method: route.method,
        headers: {
          "content-type": "application/json",
          "idempotency-key": nonce(),
          ...auth[role],
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const v = await r.json();
    if (status === 0) return r.status;
    assert.equal(r.status, status, op + " " + JSON.stringify(v.error));
    if (op === "staffLogin")
      auth[role] = {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": v.csrf,
      };
    return v;
  }
  const login = async () => {
    for (const [role, password] of Object.entries(roles))
      await request(role, "staffLogin", "", { role, password });
  };
  await login();
  const pip = "pip-" + day(at) + "-meal",
    moss = "moss-" + day(at) + "-meal",
    clover = "clover-" + day(at) + "-meal";
  const plan = { preparation: "wet" },
    proof = { verified: true, video_base64: "A".repeat(80) };
  const rows = async () =>
    (await request("keeper", "todayCare")).items as any[];
  await request("support", "todayCare", "", undefined, 403);
  await request("keeper", "planMeal", pip, plan, 403);
  await request("vet", "planMeal", pip, plan);
  await request("vet", "planMeal", moss, { preparation: "fresh" });
  const shelf = (await request("keeper", "mealPreparation")).items;
  assert.equal(
    shelf.find((p: any) => p.id === "pip").meals[0].preparation,
    "wet",
  );
  const first = (await historicalMeal(db, "buyer", pip, now)).id,
    second = (await historicalMeal(db, "buyer", pip, now)).id,
    late = await historicalMeal(db, "buyer", pip, now, false),
    refund = (await historicalMeal(db, "buyer", moss, now)).id;
  const witness = await request("buyer", "joinMeal", pip, {});
  assert.equal(witness.joined, true);
  assert.equal((await request("buyer", "joinMeal", pip, {})).participants, 1);
  await request("vet", "planMeal", pip, { preparation: "automatic" }, 409);
  await worker.tick();
  assert.equal((await rows()).filter((r) => r.type === "manual").length, 0);
  now = at - half;
  await worker.tick();
  await worker.tick();
  assert.equal(dispatched.length, 0);
  const due = (await rows()).filter((r) => r.type === "manual");
  assert.equal(due.length, 2);
  assert.ok(
    due.every(
      (r) => r.window === "open" && r.meal_ms === at && r.due_ms === at + half,
    ),
  );
  await request("buyer", "meals", "pip", undefined, 410);
  await request("buyer", "createOrder", "", { slot_id: pip }, 410);
  await request("buyer", "pay", late.id, {}, 410);
  assert.notEqual((await request("buyer", "order", late.id)).state, "paid");
  await request("vet", "manualFeed", pip, proof, 403);
  const manualJob = async (id: string) =>
    (await request("keeper", "jobs")).items.find((r: any) => r.id === id);
  assert.equal((await manualJob(pip)).window, "open");
  const clean = await request("vet", "scheduleCare", "", {
    pet: "pip",
    kind: "cleaning",
    day: day(now),
  });
  const stream = (await request("buyer", "playback", "orchard")).cameras[0].url;
  await request("keeper", "startCare", clean.id, {});
  assert.equal((await manualJob(pip)).blocked, true);
  assert.equal((await request("buyer", "pet", "pip")).health, "maintenance");
  assert.equal((await request("buyer", "playback", "orchard")).online, false);
  assert.equal((await fetch(stream)).status, 409);
  await request("buyer", "pat", "pip", {}, 409);
  await request(
    "buyer",
    "createOrder",
    "",
    { slot_id: "pip-" + day(now) + "-snack" },
    410,
  );
  assert.equal(
    (await request("keeper", "manualFeed", pip, proof, 409)).error.code,
    "HABITAT_MAINTENANCE",
  );
  assert.equal(videos.length, 0);
  await request("keeper", "finishCare", clean.id, { checked: true });
  const attempts = await Promise.all(
    [0, 1].map(() => request("keeper", "manualFeed", pip, proof, 0)),
  );
  assert.deepEqual(attempts.sort(), [200, 404]);
  assert.deepEqual(videos, [pip]);
  await worker.tick();
  const receipts = await Promise.all(
    [first, second].map((id) => request("buyer", "order", id)),
  );
  assert.ok(receipts[0].receipt_id);
  assert.equal(receipts[0].receipt_id, receipts[1].receipt_id);
  const joined = (await request("buyer", "watchMeals", "pip")).items.find(
    (s: any) => s.id === pip,
  );
  assert.equal(joined.receipt_id, receipts[0].receipt_id);
  assert.equal(joined.participants, 1);
  assert.equal((await rows()).filter((r) => r.activity === "manual").length, 1);
  assert.equal(
    (await rows()).filter((r) => r.activity === "cleaning").length,
    1,
  );
  now = at;
  await worker.tick();
  assert.deepEqual(dispatched, [clover]);
  now = at + half + 1;
  await login();
  assert.equal(
    (await request("keeper", "manualFeed", moss, proof, 409)).error.code,
    "MANUAL_WINDOW_CLOSED",
  );
  assert.equal((await rows()).find((r) => r.id === moss).window, "expired");
  assert.equal((await manualJob(moss)).window, "expired");
  now = at + DAY - 1;
  await worker.tick();
  assert.equal((await request("buyer", "order", refund)).state, "paid");
  now++;
  await worker.tick();
  assert.equal((await request("buyer", "order", refund)).state, "refunded");
  await db.tx(async (sql) => {
    assert.equal(
      (await sql("select * from ledger where job=$1 and kind='served'", [pip]))
        .length,
      1,
    );
    assert.equal(
      (await sql("select * from hopper_dispenses where job=$1", [pip])).length,
      0,
    );
    assert.equal(
      (
        await sql(
          "select * from audit where action='manualFeed' and target=$1",
          [pip],
        )
      ).length,
      1,
    );
  });
});
