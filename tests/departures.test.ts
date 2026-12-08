import { recordPayment } from "../services/api/payment-ledger";
import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { DAY, sha, nonce } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { Worker } from "../services/worker/worker";

test("permanent departure preserves memories, protects existing orders and stops all new service", async (t) => {
  let now = Date.parse("2026-12-07T13:30:00Z");
  const db = await database(),
    env = {
      now: () => now,
      mail: async () => {},
      staffKeys: {
        operations: nonce(),
        vet: nonce(),
        keeper: nonce(),
        admin: nonce(),
      },
      local: true,
      secret: nonce(),
      mediaBase: "http://sandbox.test/media",
    };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of ["one", "two", "three", "gone", "ex"]) {
      await sql(
        "insert into users(id,nickname,adult,guest,created_ms,email) values($1,$1,true,false,$2,$3)",
        [id, now, id + "@example.test"],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 3 * DAY],
      );
    }
  });
  let staff: Record<string, string> = {};
  async function call(
    who: string,
    op: keyof typeof operations,
    id = "pip",
    body?: object,
    key = nonce(),
  ) {
    const spec = operations[op];
    const res = await fetch(base + spec.path.replace("{id}", id), {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        "idempotency-key": key,
        ...(who === "desk" ? staff : { authorization: "Bearer " + who }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const v = await res.json();
    if (op === "staffLogin")
      staff = {
        cookie: res.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": v.csrf,
      };
    return { s: res.status, v };
  }
  async function yes(...args: Parameters<typeof call>) {
    const r = await call(...args);
    assert.equal(r.s, 200, args[1] + JSON.stringify(r.v));
    return r.v;
  }
  const login = (role: keyof typeof env.staffKeys) =>
    yes("", "staffLogin", "", { role, password: env.staffKeys[role] });
  const reason = {
    reason: "retired",
    confirm_name: "Pip",
    tribute: "谢谢一起度过的每一天。",
  };
  const close = () => call("desk", "departResident", "pip", reason);
  assert.equal((await call("", "memorial")).s, 404);
  for (const who of ["one", "two", "gone", "ex"])
    await yes(who, "adopt", "pip", { agreement: true });
  const cert = (await yes("one", "adoptions")).items[0];
  await yes("ex", "unadopt");
  const card = { id: "old-card" };
  await db.tx((sql) =>
    sql("insert into cards values($1,'one','pip','active',$2)", [
      card.id,
      now + DAY,
    ]),
  );
  const original = "pip-2026-12-07-meal",
    target = "moss-2026-12-07-meal";
  // Imported pre-transition records. The client can no longer buy or redirect them.
  async function historical(who: string, slot = original, paid = true) {
    const id = nonce();
    await db.tx(async (sql) => {
      const [o] = await sql(
        "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) select $1,$2,id,$1,$3,coalesce(amount_minor,case when kind='meal' then 150 else 100 end),$4,$5 from slots where id=$6 returning *",
        [id, who, paid ? "paid" : "pending", now, now + 900000, slot],
      );
      if (paid) await recordPayment(sql, o, "historical-" + id, now);
    });
    now++;
    return { id };
  }
  const first = await historical("one"),
    second = await historical("two"),
    third = await historical("three");
  const late = await historical("one", "pip-2026-12-08-meal", false);
  const snack = await historical("two", "pip-2026-12-07-snack");
  assert.equal(
    (await call("one", "chooseMealGift", first.id, { target_slot: target })).s,
    410,
  );
  await db.tx(async (sql) => {
    for (const o of [first, second])
      await sql(
        "insert into meal_gift_choices(order_id,from_slot,target_slot,chosen_ms) values($1,$2,$3,$4)",
        [o.id, original, target, now],
      );
    await sql("update users set deletion_ms=$1 where id='gone'", [now]);
    await sql("update slots set capacity=1,amount_minor=150 where id=$1", [
      target,
    ]);
    await sql(
      "insert into resident_milestones values('first','pip','arrival',$1,null,'keeper',$1)",
      [now - DAY],
    );
    await sql(
      "insert into diaries(pet,day,body,published_ms) values('pip','2026-12-06','private narrative',$1)",
      [now - DAY],
    );
    await sql(
      "insert into controls(id,user_id,pet,state,created_ms,started_ms) values('chair','one','pip','active',$1,$1)",
      [now],
    );
    await sql(
      "insert into voice_notes(id,user_id,pet,day,created_ms,language,duration_ms,state,pcm) values('pending','two','pip','2026-12-07',$1,'en',1000,'approved','private')",
      [now],
    );
    await sql(
      "insert into polls values('ballot','pip','naming','demo',$1,$2,$1,'operations',null,'unique','hash')",
      [now, now + DAY],
    );
  });
  await login("keeper");
  assert.equal((await close()).s, 403);
  await login("vet");
  assert.equal((await close()).s, 403);
  assert.equal(
    (await call("desk", "health", "pip", { health: "departed" })).s,
    422,
  );
  await login("operations");
  assert.equal(
    (
      await call("desk", "departResident", "pip", {
        ...reason,
        confirm_name: "Clover",
      })
    ).s,
    422,
  );
  assert.equal(
    (await call("desk", "departResident", "pip", { ...reason, reason: "died" }))
      .s,
    403,
  );
  assert.equal(
    (
      await call("desk", "departResident", "pip", {
        ...reason,
        tribute: "private@example.test",
      })
    ).s,
    422,
  );
  assert.equal(
    (await yes("desk", "departureDesk")).items.find((r: any) => r.id === "pip")
      .family_count,
    2,
  );
  const race = await Promise.all([close(), close()]);
  assert.deepEqual(race.map((x) => x.s).sort(), [200, 409]);
  const memorial = await yes("", "memorial");
  assert.equal(memorial.reason, "retired");
  assert.equal(memorial.diary_days, 1);
  assert.equal(memorial.arrival_ms, now - DAY);
  assert.equal(memorial.tribute, reason.tribute);
  assert.doesNotMatch(
    JSON.stringify(memorial),
    /private narrative|@example|certificate|user_id|recorded_by/,
  );
  assert.equal(
    (await yes("one", "adoptions")).items[0].certificate,
    cert.certificate,
  );
  assert.equal((await yes("one", "adoptionQuota")).used, 0);
  assert.equal((await yes("", "playback", "orchard")).online, false);
  assert.equal((await call("ex", "adopt", "pip", { agreement: true })).s, 409);
  assert.equal(
    (await call("one", "subscribe", "", { pet: "pip", agreement: true })).s,
    410,
  );
  assert.equal((await call("one", "pat", "pip", {})).s, 409);
  assert.equal((await call("one", "say", "orchard", { body: "hi" })).s, 409);
  assert.equal(
    (await call("one", "createOrder", "", { slot_id: "pip-2026-12-08-meal" }))
      .s,
    410,
  );
  assert.equal((await yes("one", "order", first.id)).slot, target);
  assert.equal((await call("one", "mealGifts")).s, 410);
  for (const [who, o] of [
    ["two", second],
    ["three", third],
    ["two", snack],
  ] as const)
    assert.equal((await yes(who, "order", o.id)).state, "refunded");
  assert.equal((await yes("one", "order", late.id)).state, "cancelled");
  assert.equal((await call("one", "pay", late.id, {})).s, 410);
  await login("admin");
  assert.equal(
    (await call("desk", "health", "pip", { health: "active" })).s,
    409,
  );
  assert.equal((await call("desk", "stop", "pip", {})).s, 409);
  await db.tx(async (sql) => {
    assert.deepEqual(
      (
        await sql(
          "select user_id from notices where kind='resident.departed' order by user_id",
        )
      ).map((x) => x.user_id),
      ["one", "two"],
    );
    assert.equal(
      (await sql("select state from cards where id=$1", [card.id]))[0].state,
      "cancelled",
    );
    assert.equal(
      (await sql("select id from controls where state='active'")).length,
      0,
    );
    assert.equal(
      (
        await sql(
          "select id from voice_notes where pcm is not null or state <> 'suppressed'",
        )
      ).length,
      0,
    );
    assert.equal(
      (await sql("select id from polls where cancelled_ms is null")).length,
      0,
    );
    assert.equal(
      (await sql("select id from audit where action='order.gifted'")).length,
      1,
    );
  });
  now = Date.parse("2026-12-07T18:00:01Z");
  const dispatches: string[] = [];
  const worker = new Worker(
    db,
    env,
    async (j) => {
      dispatches.push(j.pet);
      return { status: "served", units: 1 };
    },
    async () => ({ kind: "snapshot", media: { image: "demo.png" } }),
  );
  await worker.tick();
  assert.ok(!dispatches.includes("pip"));
  assert.equal(dispatches.filter((x) => x === "moss").length, 1);
  assert.equal((await yes("one", "order", first.id)).state, "served");
  assert.equal((await yes("one", "receipts")).items[0].pet, "moss");

  // The vet can record a death. The same operation is unavailable to keepers
  // and a pending wish cannot be charged afterwards.
  const donation = { id: "old-donation" };
  await login("vet");
  await yes("desk", "departResident", "clover", {
    reason: "died",
    confirm_name: "Clover",
    tribute: "谢谢曾经一起度过的日子。",
  });
  assert.equal((await yes("", "memorial", "clover")).reason, "died");
  assert.equal((await call("two", "retailPay", donation.id, {})).s, 410);
  assert.equal(
    (await call("two", "purchase", "", { good: "meadow-tunnel", quantity: 1 }))
      .s,
    410,
  );
  assert.equal((await call("", "wishlist", "clover")).s, 410);
  await assert.rejects(
    db.tx((sql) => sql("update pets set health='active' where id='clover'")),
    /cannot reopen/,
  );
  assert.equal((await yes("", "pet", "clover")).health, "departed");
});
