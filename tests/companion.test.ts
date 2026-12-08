import test from "node:test";
import assert from "node:assert/strict";
import { day } from "../services/api/base";
import { Worker } from "../services/worker/worker";
import { operations } from "../packages/contracts/operations";
import { retiredCommerce } from "../packages/contracts/companion";
import { garden } from "./companion-fixture";
test("the public HTTP boundary retires legacy checkouts, signed callbacks, sponsorship, checkout hints and subscriptions", async (t) => {
  const { api, rows, db, env } = await garden(t);
  const retired = [
    "createOrder",
    "pay",
    "simulateMissingCallback",
    "webhook",
    "retailWebhook",
    "cartPay",
    "cartCheckout",
    "subscribe",
    "purchase",
    "retailCapture",
    "retailPay",
    "bookVisit",
    "applyStay",
    "payStay",
    "welcomeOffer",
    "catalogue",
    "wishlist",
    "petProducts",
    "meals",
  ];
  for (const op of retired) assert.ok(retiredCommerce.has(op));
  for (const op of retiredCommerce) {
    const r = await api(
      "a",
      op as keyof typeof operations,
      "moss",
      { slot_id: "moss", sponsored: true },
      410,
    );
    assert.equal(r.error.code, "COMPANION_COMMERCE_RETIRED");
  }
  await rows("insert into cards values('historic','a','moss','active',0)");
  await new Worker(
    db,
    env,
    async () => {
      throw Error("not due");
    },
    async () => {
      throw Error("no clip");
    },
  ).tick();
  assert.equal((await rows("select state from cards"))[0].state, "cancelled");
  for (const tbl of ["orders", "retail", "payment_events", "jobs"])
    assert.equal((await rows("select 1 from " + tbl)).length, 0);
});
test("a dozen joins and retries witness one planned job, the unattended pen is fed once, and only participants access the receipt", async (t) => {
  const g = await garden(t),
    { api, rows, db, env } = g;
  const slot = "moss-" + day(g.now) + "-meal";
  const plans = await api("visitor", "watchMeals", "moss");
  assert.ok(
    plans.simulation &&
      plans.items.some((s: any) => s.id === slot && s.can_join),
  );
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      api(["a", "b", "visitor"][i % 3], "joinMeal", slot),
    ),
  );
  assert.equal((await api("a", "joinMeal", slot)).participants, 3);
  assert.equal((await rows("select * from jobs")).length, 0);
  const attempts: string[] = [];
  const worker = new Worker(
    db,
    env,
    async (_j, p) => {
      attempts.push(p.id);
      return { status: "served", units: 1 };
    },
    async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
  );
  g.advance(180000);
  await Promise.all([worker.tick(), worker.tick()]);
  await worker.tick();
  assert.deepEqual(attempts.sort(), ["clover", "moss", "pip"]);
  assert.equal(
    (await rows("select 1 from ledger where kind='served'")).length,
    3,
  );
  for (const key of ["orders", "payment_events", "job_orders", "retail"])
    assert.equal((await rows("select 1 from " + key)).length, 0);
  const after = await api("a", "joinMeal", slot);
  assert.equal(after.state, "executed");
  assert.ok(after.receipt_id);
  await api("c", "joinMeal", slot, {}, 409);
  for (const who of ["a", "b", "visitor"])
    assert.deepEqual(
      (await api(who, "receipts")).items.map((v: any) => v.id),
      [after.receipt_id],
    );
  assert.equal((await api("c", "receipts")).items.length, 0);
  assert.equal(
    (await api("c", "watchMeals", "moss")).items.find((v: any) => v.id === slot)
      .receipt_id,
    null,
  );
  await api("c", "share", "", { receipt_id: after.receipt_id }, 404);
  assert.equal(
    (await rows("select 1 from notices where kind='receipt.ready'")).length,
    3,
  );
  assert.equal(
    (await rows("select 1 from bond_events where kind='treat'")).length,
    3,
  );
});
test("rest, device faults, maintenance and an ambiguous result never unlock extra feed", async (t) => {
  const g = await garden(t),
    { api, rows, db, env } = g;
  const slot = "moss-" + day(g.now) + "-meal";
  await rows("update pets set health='resting' where id='moss'");
  await api("a", "joinMeal", slot, {}, 409);
  await rows("update pets set health='active',fault='leak' where id='moss'");
  await api("b", "joinMeal", slot, {}, 409);
  await rows("update pets set maintenance=true,fault='none' where id='moss'");
  await api("b", "joinMeal", slot, {}, 409);
  await rows("update pets set maintenance=false where id='moss'");
  await api("a", "joinMeal", slot);
  let n = 0;
  const worker = new Worker(
    db,
    env,
    async (_j, p) => {
      if (p.id === "moss") n++;
      return { status: "uncertain", cause: "verification" };
    },
    async () => {
      throw Error("no proof");
    },
  );
  g.advance(180000);
  await worker.tick();
  g.advance(60000);
  await worker.tick();
  assert.equal(n, 1);
  assert.equal((await api("a", "joinMeal", slot)).state, "unknown");
  assert.equal(
    (await rows("select 1 from ledger where kind='served'")).length,
    0,
  );
  assert.equal((await rows("select 1 from receipts")).length, 0);
});
