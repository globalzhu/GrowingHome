import { historicalMeal } from "./historical-meal";
import assert from "node:assert/strict";
import test from "node:test";
import { type Context, day, nonce, one } from "../services/api/base";
import { database, type SQL } from "../services/api/db";
import { mealPreparation, manualTasks } from "../services/api/care-meals";
import { interactions } from "../services/api/interactions";
import { commerce, refund } from "../services/api/orders";
import { Worker } from "../services/worker/worker";

test("reversing a historical charge never cancels a resident's planned meal", async (t) => {
  const at = Date.parse("2026-12-10T18:00:00Z");
  let now = at - 31 * 60000;
  const db = await database();
  t.after(() => db.close());
  const env = {
    local: true,
    now: () => now,
    secret: nonce(),
    staffKeys: {},
    mediaBase: "",
    mail: async () => {},
    evidence: async (id: string) => id + "-evidence.mp4",
  };
  const dispatched: string[] = [];
  const worker = new Worker(
    db,
    env,
    async (j) => {
      dispatched.push(j.id);
      return { status: "served", units: 1 };
    },
    async () => ({ kind: "video", media: { portrait: "receipt.mp4" } }),
  );
  await worker.tick();
  const user = await db.tx((sql) =>
    one(
      sql,
      "insert into users(id,nickname,adult,guest,created_ms) values('buyer','Buyer',true,false,$1) returning *",
      [now],
    ),
  );
  const ctx = (sql: SQL, id: string, body = {}): Context => ({
    sql,
    env,
    now,
    user,
    body,
    params: { id },
    query: {},
    raw: "",
    ip: "test",
    headers: { "idempotency-key": nonce() },
  });
  const pip = "pip-" + day(at) + "-meal",
    clover = "clover-" + day(at) + "-meal",
    moss = "moss-" + day(at) + "-meal";
  await db.tx((sql) =>
    mealPreparation("planMeal", {
      ...ctx(sql, pip, { preparation: "wet" }),
      staff: { actor: "vet" },
    }),
  );
  const buy = async (slot: string) =>
    (await historicalMeal(db, user.id, slot, now)).id;
  const cancel = (id: string) =>
    db.tx((sql) => commerce("cancel", ctx(sql, id)));
  const manual = await buy(pip),
    automatic = await buy(clover),
    deleting = await buy(moss);
  const snack = await buy("pip-" + day(at) + "-snack");
  await cancel(snack);
  now = at - 30 * 60000;
  await worker.tick();
  const tasks = () => db.tx((sql) => manualTasks(sql, now));
  assert.deepEqual(
    (await tasks()).map((r) => r.id),
    [pip],
  );
  await cancel(manual);
  await cancel(manual);
  assert.deepEqual(
    (await tasks()).map((r) => r.id),
    [pip],
  );
  await db.tx((sql) =>
    interactions("manualFeed", {
      ...ctx(sql, pip, { verified: true, video_base64: "A".repeat(80) }),
      staff: { actor: "keeper" },
    }),
  );
  now = at - 2 * 60000;
  await worker.tick();
  await cancel(automatic);
  await db.tx(async (sql) => {
    const order = await one(sql, "select * from orders where id=$1", [
      deleting,
    ]);
    await refund(sql, order, now, "account-deletion");
  });
  now = at;
  await worker.tick();
  await worker.tick();
  assert.deepEqual(dispatched.sort(), [clover, moss]);
  await db.tx(async (sql) => {
    assert.deepEqual(await sql("select distinct state from orders"), [
      { state: "refunded" },
    ]);
    assert.deepEqual(
      await sql(
        "select j.state from jobs j join job_orders jo on jo.job=j.id where jo.order_id=$1",
        [snack],
      ),
      [{ state: "refunded" }],
    );
    assert.deepEqual(
      await sql(`select j.id,r.sponsors from jobs j join receipts r on r.job=j.id
      join ledger l on l.job=j.id and l.kind='served' where j.state='served' order by j.id`),
      [clover, moss, pip].map((id) => ({ id, sponsors: ["GrowingHome"] })),
    );
    assert.deepEqual(
      await sql("select id from notices where kind='receipt.ready'"),
      [],
    );
  });
});
