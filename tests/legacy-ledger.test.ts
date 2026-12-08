import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { operations } from "../packages/contracts/operations";
import { DAY, day, sha, sign, uuid, type Runtime } from "../services/api/base";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { movement } from "../services/api/retail";
import { seed } from "../services/api/welfare";
import { Worker } from "../services/worker/worker";
import { historicalMeal } from "./historical-meal";

test("retired checkout • a durable legacy ledger survives restarts without new charges or fulfilment", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-legacy-ledger-"));
  const captureAt = Date.parse("2027-03-19T23:58:00Z"),
    originalDay = day(captureAt);
  let now = captureAt + 120000;
  const env: Runtime = {
    local: true,
    secret: uuid(),
    now: () => now,
    staffKeys: { finance: uuid(), keeper: uuid() },
    mail: async () => {},
    mediaBase: "http://local.invalid/media",
  };
  let db = await database(dir);
  let app: Awaited<ReturnType<typeof server>> | undefined;
  t.after(async () => {
    await app?.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const q = (query: string, ...params: unknown[]) =>
    db.tx((sql) => sql(query, params));
  await db.tx((sql) => seed(sql, captureAt));
  for (const who of ["old-member", "other"]) {
    await q(
      "insert into users(id,nickname,adult,guest,created_ms) values($1,$1,true,false,$2)",
      who,
      captureAt - DAY,
    );
    await q(
      "insert into sessions values($1,$1,$2,$2,$3,$3)",
      who,
      sha(who),
      now + DAY,
    );
  }
  const make = (pet: string, at = captureAt) =>
    historicalMeal(
      db,
      "old-member",
      pet + "-" + originalDay + "-meal",
      at,
      false,
    );
  const hold = await make("moss"),
    captured = await make("pip"),
    expired = await make("clover", captureAt - 1200000);
  const original = await make("moss", captureAt - 7 * 3600000);
  // Simulate the previous version just after the provider captured funds but
  // before its callback. No payment API or acquisition helper is invoked.
  for (const o of [captured, expired, original]) {
    const ts = o === original ? captureAt - 7 * 3600000 : captureAt;
    await q(
      "insert into sandbox_transactions(id,order_id,kind,amount_minor,ts,event_id) values($1,$2,'payment',$3,$4,$5)",
      "charge-" + o.id,
      o.id,
      o.amount_minor,
      ts,
      "event-" + o.id,
    );
  }
  for (const o of [hold, captured, expired])
    await q(
      "insert into payment_checks(order_id,next_ms) values($1,$2)",
      o.id,
      captureAt + 300000,
    );
  await q(
    "update orders set state='cancelled',cancel_reason='expired' where id=$1",
    expired.id,
  );
  // A historic partial refund must retain both its original human decision
  // and the service evidence, even when no new purchases are accepted.
  const refunded = 50,
    servedAt = captureAt - 5 * 3600000;
  await q(
    "update orders set state='served',refunded_minor=$2 where id=$1",
    original.id,
    refunded,
  );
  await q(
    "insert into payment_events(id,order_id,result,ts) values($1,$2,'succeeded',$3)",
    "event-" + original.id,
    original.id,
    servedAt - 5000,
  );
  await q(
    "insert into finance_entries(id,order_id,kind,amount_minor,ts,reason) select id,order_id,kind,amount_minor,ts,'sandbox' from sandbox_transactions where order_id=$1",
    original.id,
  );
  await q(
    "insert into jobs(id,pet,slot,state,due_ms,created_ms,served_ms) select 'prior-job','moss',slot,'served',$2,$2,$2 from orders where id=$1",
    original.id,
    servedAt,
  );
  await q("insert into job_orders values('prior-job',$1)", original.id);
  await q(
    "insert into ledger values('posted','prior-job','served',1,$1)",
    servedAt,
  );
  await q(
    `insert into receipts values('prior-receipt','prior-job','video','{"landscape":"prior.mp4"}','[]')`,
  );
  await q(
    "insert into tickets(id,user_id,order_id,category,state,created_ms,updated_ms) values('case-old','old-member',$1,'order','resolved',$2,$3)",
    original.id,
    servedAt,
    captureAt - 1,
  );
  await q(
    `insert into refund_requests(id,request_id,ticket_id,order_id,amount_minor,reason,created_ms,requester_session,reviewer_session,
    required_role,state,reviewed_ms,note) values('decision-old',$1,'case-old',$2,$3,'confidential reason',$4,
    'old-submitter','old-approver','finance','approved',$5,'confidential review')`,
    uuid(),
    original.id,
    refunded,
    servedAt,
    captureAt - 1,
  );
  await q(
    "insert into sandbox_transactions(id,order_id,kind,amount_minor,ts) values('historic-return',$1,'refund',$2,$3)",
    original.id,
    refunded,
    captureAt - 1,
  );
  await q(
    "insert into finance_entries(id,order_id,kind,amount_minor,ts,reason,refund_id) values('historic-return',$1,'refund',$2,$3,'support-refund','decision-old')",
    original.id,
    refunded,
    captureAt - 1,
  );
  await q(
    "insert into cards values('old-renewal','old-member','moss','active',$1)",
    captureAt,
  );
  await q(
    "insert into addresses values('old-address','old-member','private recipient','private street')",
  );
  const [good] = await q("select * from goods where id='park-postcards'");
  const retailAmount = good.price * 2;
  for (const [id, qty] of [
    ["stock-no-charge", 1],
    ["stock-captured", 2],
  ] as const) {
    await q(
      "insert into retail(id,owner_id,good,qty,amount,idem,address,state,ts) values($1,'old-member',$2,$3,$4,$1,'old-address','pending',$5)",
      id,
      good.id,
      qty,
      qty * good.price,
      captureAt,
    );
    await db.tx((sql) =>
      movement(sql, { id, good: good.id, qty }, captureAt, "reserve"),
    );
    await q(
      "insert into retail_intents(subject_id,amount_minor,next_ms) values($1,$2,$3)",
      id,
      qty * good.price,
      captureAt + 300000,
    );
    await q(
      "insert into retail_allocations values($1,$1,$2)",
      id,
      qty * good.price,
    );
  }
  await q(
    "insert into retail_captures values('provider-stock','stock-captured',$1,$2,'event-stock')",
    retailAmount,
    captureAt,
  );
  await q(
    "insert into finance_dirty_days values($1) on conflict do nothing",
    originalDay,
  );

  const sessions = new Map<string, Record<string, string>>();
  let origin = "";
  async function api(
    who: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    status = 200,
    query = "",
  ) {
    const raw = body === undefined ? undefined : JSON.stringify(body),
      spec = operations[op];
    const r = await fetch(origin + spec.path.replace("{id}", id) + query, {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        "idempotency-key": uuid(),
        authorization: "Bearer " + who,
        "x-signature": sign(
          env.secret,
          (op === "retailWebhook" ? "retail-payment:" : "payment:") +
            (raw ?? ""),
        ),
        ...sessions.get(who),
      },
      body: raw,
    });
    const result = await r.json();
    assert.equal(
      r.status,
      status,
      op + " " + JSON.stringify(result).slice(0, 380),
    );
    if (op === "staffLogin")
      sessions.set(who, {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": result.csrf,
      });
    if (status === 410)
      assert.equal(result.error.code, "COMPANION_COMMERCE_RETIRED");
    return result;
  }
  async function restart() {
    await app?.close();
    await db.close();
    db = await database(dir);
    app = await server(db, env, dir);
    await app.listen(0, "127.0.0.1");
    origin = await app.getUrl();
    sessions.clear();
    for (const [role, password] of Object.entries(env.staffKeys))
      await api(role, "staffLogin", "", { role, password });
  }
  const report = (date: string) =>
    api("finance", "financeReconciliation", "", undefined, 200, "?day=" + date);
  const detail = (id: string) => api("finance", "financeOrder", id);
  const count = async (query: string, ...args: unknown[]) =>
    (await q(query, ...args)).length;
  const tick = () =>
    new Worker(
      db,
      env,
      async () => {
        throw Error("must not dispense for a retired payment");
      },
      async () => {
        throw Error("no new job");
      },
    ).tick();
  async function retainedHistory() {
    const view = await detail(original.id);
    assert.equal(view.state, "served");
    assert.equal(view.refund_state, "partial");
    assert.equal(view.job.receipt_id, "prior-receipt");
    assert.equal(view.capture.ts, captureAt - 7 * 3600000);
    assert.equal(view.transactions[0].id, "historic-return");
    assert.equal(view.transactions[0].amount_minor, refunded);
    assert.equal(view.refunds[0].state, "approved");
    assert.equal(view.refunds[0].note, "confidential review");
    assert.equal(
      (await api("old-member", "order", original.id)).refunded_minor,
      refunded,
    );
    await api("other", "order", original.id, undefined, 404);
    await api("keeper", "financeOrder", original.id, undefined, 403);
    await api("keeper", "financeExport", "", undefined, 403);
    assert.equal(
      (await api("old-member", "receipts")).items[0].id,
      "prior-receipt",
    );
    assert.equal((await api("other", "receipts")).items.length, 0);
    assert.equal(
      (await q("select stock from goods where id=$1", good.id))[0].stock,
      good.stock,
    );
    assert.equal(
      await count(
        "select 1 from stock_events where kind='release' and reason='commerce-retired'",
      ),
      2,
    );
    assert.equal(await count("select 1 from cards where state='active'"), 0);
    assert.equal(await count("select 1 from retail_captures"), 1);
    assert.equal(
      await count("select 1 from sandbox_transactions where kind='payment'"),
      3,
    );
  }
  await restart();
  await t.test(
    "startup releases unpaid holds while preserving provider-only discrepancies and original approvals",
    async () => {
      await retainedHistory();
      for (const row of [hold, captured])
        assert.equal((await detail(row.id)).state, "cancelled");
      for (const id of ["stock-no-charge", "stock-captured"])
        assert.equal((await detail(id)).state, "cancelled");
      const pending = await report(originalDay);
      assert.equal(pending.discrepancies, 3);
      assert.equal(
        pending.provider_net_minor - pending.net_minor,
        captured.amount_minor + expired.amount_minor + retailAmount,
      );
      now = captureAt + 299999;
      await tick();
      assert.equal((await report(originalDay)).discrepancies, 3);
      assert.equal(
        await count("select 1 from finance_entries where kind='refund'"),
        1,
      );
    },
  );
  await t.test(
    "even correctly signed legacy callbacks and member replay cannot capture a new payment",
    async () => {
      const event = (order_id: string, amount_minor: number) => ({
        event_id: "legacy-replay-" + uuid(),
        order_id,
        amount_minor,
        currency: "USD",
        result: "succeeded",
      });
      await api(
        "old-member",
        "webhook",
        "",
        event(hold.id, hold.amount_minor),
        410,
      );
      await api(
        "old-member",
        "retailWebhook",
        "",
        event("stock-no-charge", good.price),
        410,
      );
      for (const op of ["pay", "simulateMissingCallback"] as const)
        await api("old-member", op, hold.id, {}, 410);
      for (const op of ["retailCapture", "retailPay", "cartPay"] as const)
        await api("old-member", op, "stock-no-charge", {}, 410);
      await api(
        "old-member",
        "createOrder",
        "",
        { slot_id: "moss-" + originalDay + "-meal", sponsored: true },
        410,
      );
      await api("old-member", "subscribe", "", { pet: "moss" }, 410);
      assert.equal(
        await count("select 1 from payment_events where order_id=$1", hold.id),
        0,
      );
      assert.equal(await count("select 1 from retail_callbacks"), 0);
      await retainedHistory();
    },
  );
  await t.test(
    "the five-minute recovery reverses unsettled captures once and corrects the original UTC daily close",
    async () => {
      now = captureAt + 300000;
      await tick();
      await tick();
      for (const row of [
        captured,
        expired,
        { id: "stock-captured", amount_minor: retailAmount },
      ]) {
        const entry = await detail(row.id);
        assert.equal(
          entry.state,
          "refunded",
          row.id === expired.id
            ? "expired hold rebooked instead of being reversed"
            : row.id,
        );
        assert.equal(entry.refunded_minor, row.amount_minor);
        assert.equal(entry.capture.ts, captureAt);
        assert.equal(entry.transactions.length, 1);
        assert.equal(entry.transactions[0].ts, now);
        assert.equal(entry.job, null);
      }
      assert.equal((await detail(hold.id)).capture, null);
      assert.equal((await detail("stock-no-charge")).capture, null);
      const earlier = await report(originalDay),
        today = await report(day(now));
      assert.equal(earlier.discrepancies, 0);
      assert.equal(
        earlier.captured_minor,
        original.amount_minor +
          captured.amount_minor +
          expired.amount_minor +
          retailAmount,
      );
      assert.equal(earlier.refunded_minor, refunded);
      assert.equal(today.discrepancies, 0);
      assert.equal(today.captured_minor, 0);
      assert.equal(
        today.refunded_minor,
        captured.amount_minor + expired.amount_minor + retailAmount,
      );
      assert.equal(
        earlier.net_minor + today.net_minor,
        original.amount_minor - refunded,
      );
      assert.equal(
        earlier.daily.find((r: Row) => r.day === originalDay).discrepancies,
        0,
      );
      const csv = (
        await api(
          "finance",
          "financeExport",
          "",
          undefined,
          200,
          "?day=" + originalDay,
        )
      ).csv;
      assert.ok(
        csv.includes(original.id) &&
          csv.includes("historic-return") &&
          csv.includes("stock-captured"),
      );
      assert.doesNotMatch(
        csv,
        /confidential|private street|private recipient|old-member/,
      );
    },
  );
  await restart();
  await tick();
  await t.test(
    "a second database restart cannot duplicate a charge, release, refund or job",
    async () => {
      await retainedHistory();
      assert.equal(
        await count("select 1 from finance_entries where kind='refund'"),
        3,
      );
      assert.equal(await count("select 1 from retail_provider_refunds"), 1);
      assert.equal(
        await count("select 1 from audit where action='payment.recovered'"),
        2,
      );
      assert.equal(
        await count(
          "select 1 from audit where action='shop.payment.recovered'",
        ),
        1,
      );
      assert.ok(
        await count("select 1 from audit where action='financeExport'"),
      );
      assert.equal(await count("select 1 from jobs"), 1);
      assert.equal(
        await count("select 1 from orders where state in ('paid','pending')"),
        0,
      );
      assert.equal(
        await count(
          "select 1 from notices where kind ~ '^(order|shop|subscription|refund)'",
        ),
        0,
      );
    },
  );
});
