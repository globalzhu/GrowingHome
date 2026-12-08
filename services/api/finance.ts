import {
  type Context,
  DAY,
  day,
  deny,
  Failure,
  log,
  one,
  type Runtime,
  sha,
  uuid,
} from "./base";
import type { SQL, Row } from "./db";
import type { Op } from "../../packages/contracts/registry";
import { payEvent } from "./orders";
import { refundState } from "./payment-ledger";
import { postRetailRefund, retailPaymentTick } from "./retail-payments";
import {
  pollInterval,
  postRefund,
  sandboxCapture,
  schedulePaymentCheck,
} from "./payment-ledger";

// The product specifies tiers but no amounts. In this USD sandbox, a standard
// snack fits the finance tier. Cumulative refunds above it require an admin.
const threshold = 100,
  pageSize = 50;
const states = ["pending", "approved", "rejected", "superseded"];
const session = (c: Context) => sha("refund-session:" + c.staff!.token);
const allowed = (c: Context, r: Row) =>
  r.state === "pending" &&
  r.requester_session !== session(c) &&
  (c.staff!.actor === "admin" ||
    (c.staff!.actor === "finance" && r.required_role === "finance"));
function review(c: Context, r: Row) {
  return {
    id: r.id,
    ticket_id: r.ticket_id,
    order_id: r.retail_id ?? r.order_id,
    order_kind: r.retail_id ? "physical" : "feeding",
    cart_id: r.cart_id ?? null,
    amount_minor: r.amount_minor,
    reason: r.reason,
    state: r.state,
    required_role: r.required_role,
    created_ms: Number(r.created_ms),
    reviewed_ms: r.reviewed_ms == null ? null : Number(r.reviewed_ms),
    note: r.note,
    can_review: allowed(c, r),
  };
}
function cursor(raw: unknown) {
  if (raw == null) return [null, null];
  if (typeof raw !== "string" || !/^[\w-]{1,512}$/.test(raw))
    deny(422, "INVALID_CURSOR");
  try {
    const pair = JSON.parse(Buffer.from(raw, "base64url").toString());
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      Number.isSafeInteger(pair[0]) &&
      pair[0] >= 0 &&
      typeof pair[1] === "string" &&
      !pair[1].includes("\0") &&
      pair[1].length > 0 &&
      !pair[1].includes("\0") &&
      pair[1].length <= 180
    )
      return pair;
  } catch {}
  deny(422, "INVALID_CURSOR");
}
function page(items: Row[]) {
  const last = items[pageSize - 1];
  return {
    threshold_minor: threshold,
    items: items.slice(0, pageSize),
    next_cursor:
      items.length > pageSize
        ? Buffer.from(JSON.stringify([last.created_ms, last.id])).toString(
            "base64url",
          )
        : null,
  };
}

const reviewRows = `select r.*,(select cart_id from cart_lines where retail_id=r.retail_id) cart_id from refund_requests r`;

// All mutations run under the same transaction lock as dispatch and stock.
// A cart is paid once, so evaluate the tier against the checkout, even when
// different agents open separate tickets for its individual lines.
async function refundTarget(sql: SQL, t: Row) {
  if (t.retail_id)
    return one(
      sql,
      "select * from finance_retail_lines where id=$1 and owner_id=$2",
      [t.retail_id, t.user_id],
    );
  if (!t.order_id) deny(409, "TICKET_ORDER_REQUIRED");
  return one(
    sql,
    "select *,refunded_minor checkout_refunded_minor from orders where id=$1 and user_id=$2 for update",
    [t.order_id, t.user_id],
  );
}
async function requestRefund(c: Context) {
  const {
    sql,
    body: b,
    params: { id },
    now,
  } = c;
  const t = await one(
    sql,
    `select * from tickets where id=$1 and erased_ms is null for update`,
    [id],
  );
  if (
    c.staff!.actor !== "admin" &&
    (!["claimed", "waiting"].includes(t.state) ||
      t.claim_session !== c.staff!.token ||
      Number(t.claim_until_ms) <= now)
  )
    deny(403, "TICKET_CLAIM_REQUIRED");
  const o = await refundTarget(sql, t);
  const [prior] = await sql(reviewRows + " where request_id=$1", [
    b.request_id,
  ]);
  if (prior) {
    if (
      prior.requester_session !== session(c) ||
      prior.ticket_id !== id ||
      prior.order_id !== t.order_id ||
      prior.retail_id !== t.retail_id ||
      prior.reason !== b.reason ||
      prior.amount_minor !== b.amount_minor
    )
      deny(409, "IDEMPOTENCY_CONFLICT");
    return review(c, prior);
  }
  if (t.state === "resolved") deny(409, "TICKET_RESOLVED");
  if (
    !(
      t.retail_id ? ["paid", "shipped", "delivered"] : ["paid", "served"]
    ).includes(o.state) ||
    o.amount_minor <= o.refunded_minor
  )
    deny(409, "ORDER_NOT_REFUNDABLE");
  const total = o.refunded_minor + b.amount_minor;
  if (total > o.amount_minor) deny(409, "REFUND_EXCEEDS_REMAINING");
  if (
    (
      await sql(
        `select 1 from refund_requests where ${t.retail_id ? "retail_id" : "order_id"}=$1 and state='pending'`,
        [o.id],
      )
    ).length
  )
    deny(409, "REFUND_PENDING");
  const row = await one(
    sql,
    `insert into refund_requests
      (id,request_id,ticket_id,order_id,amount_minor,reason,created_ms,requester_session,required_role,retail_id,state)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending') returning *`,
    [
      uuid(),
      b.request_id,
      id,
      t.order_id,
      b.amount_minor,
      b.reason,
      now,
      session(c),
      o.checkout_refunded_minor + b.amount_minor > threshold
        ? "admin"
        : "finance",
      t.retail_id,
    ],
  );
  return review(c, { ...row, cart_id: o.cart_id });
}

async function decide(c: Context) {
  const {
    sql,
    body: b,
    params: { id },
    now,
  } = c;
  const r = await one(sql, reviewRows + " where r.id=$1 for update of r", [id]);
  if (r.state !== "pending") {
    if (
      r.state === b.decision &&
      r.note === b.note &&
      r.reviewer_session === session(c)
    )
      return review(c, r);
    deny(409, "REFUND_ALREADY_DECIDED");
  }
  if (r.requester_session === session(c)) deny(403, "REFUND_SELF_REVIEW");
  if (!allowed(c, r)) deny(403, "REFUND_ADMIN_REQUIRED");
  const t = await one(
    sql,
    `select * from tickets where id=$1 and erased_ms is null and state<>'resolved'
    and order_id is not distinct from $2::text and retail_id is not distinct from $3::text for update`,
    [r.ticket_id, r.order_id, r.retail_id],
  );
  const o = await refundTarget(sql, t);
  if (
    b.decision === "approved" &&
    c.staff!.actor !== "admin" &&
    o.checkout_refunded_minor + r.amount_minor > threshold
  )
    deny(403, "REFUND_ADMIN_REQUIRED");
  const resolved = await one(
    sql,
    `update refund_requests set state=$1,note=$2,reviewer_session=$3,
     reviewed_ms=$4 where id=$5 returning *`,
    [b.decision, b.note, session(c), now, id],
  );
  if (b.decision === "approved") {
    if (r.retail_id) {
      await postRetailRefund(sql, o.id, now, "support-refund", resolved);
      if (o.cart_id)
        await sql(
          `update refund_requests a set required_role='admin'
        from finance_retail_lines l where a.retail_id=l.id and l.cart_id=$1 and a.state='pending'
        and l.checkout_refunded_minor+a.amount_minor>$2`,
          [o.cart_id, threshold],
        );
    } else await postRefund(sql, o.id, now, "support-refund", resolved);
  }
  return review(c, { ...resolved, cart_id: r.cart_id });
}

const purchases = "select o.* from finance_purchases o";
async function detail(c: Context) {
  const {
    sql,
    params: { id },
  } = c;
  const o = await one(sql, purchases + " where o.id=$1", [id]);
  const physical = o.kind === "physical";
  const refunds = (
    await sql(
      reviewRows +
        ` where ${physical ? "retail_id" : "order_id"}=$1 order by created_ms desc,id desc`,
      [id],
    )
  ).map((r) => review(c, r));
  const [job] = physical
    ? []
    : await sql(
        `select j.id,j.state,j.cause,j.due_ms::float8,j.served_ms::float8,r.id receipt_id
     from job_orders jo join jobs j on j.id=jo.job left join receipts r on r.job=j.id where jo.order_id=$1`,
        [id],
      );
  const payments = await sql(
    `select id,result,ts::float8 from ${physical ? "retail_payment_events" : "payment_events"} where order_id=$1 order by ts,id`,
    [id],
  );
  const [capture] = await sql(
    `select id,amount_minor,reason,ts::float8 from ${physical ? "retail_finance_entries" : "finance_entries"} where order_id=$1 and kind='payment'`,
    [id],
  );
  const transactions = await sql(
    `select id,amount_minor,reason,ts::float8 from ${physical ? "retail_finance_entries" : "finance_entries"} where order_id=$1 and kind='refund' order by ts,id`,
    [id],
  );
  return {
    ...line(o),
    job: job ?? null,
    capture: capture ?? null,
    pending_refund: refunds.find((r) => r.state === "pending") ?? null,
    refunds,
    payments,
    transactions,
  };
}
function line(o: Row) {
  return {
    id: o.id,
    state: o.state,
    slot: o.slot,
    amount_minor: o.amount_minor,
    refunded_minor: o.refunded_minor,
    refund_state: refundState(o),
    checkout_refunded_minor: o.checkout_refunded_minor,
    cart_id: o.cart_id,
    qty: o.qty,
    currency: "USD",
    shipped_ms: o.shipped_ms == null ? null : Number(o.shipped_ms),
    delivered_ms: o.delivered_ms == null ? null : Number(o.delivered_ms),
    kind: o.kind,
    name: o.name,
    pet: o.pet,
    created_ms: Number(o.created_ms),
    remaining_minor: ["paid", "served", "shipped", "delivered"].includes(
      o.state,
    )
      ? o.amount_minor - o.refunded_minor
      : 0,
  };
}
async function orders(c: Context) {
  const {
    sql,
    query: { q = "" },
  } = c;
  if (typeof q !== "string" || q.length > 180 || q.includes("\0"))
    deny(422, "INVALID_SEARCH");
  const rows = await sql(
    purchases +
      ` where ($1::bigint is null or (o.created_ms,o.id)<($1::bigint,$2::text))
    and (position(lower($3) in lower(o.id))>0 or position(lower($3) in lower(o.cart_id))>0) order by o.created_ms desc,o.id desc limit $4`,
    [...cursor(c.query.cursor), q.trim(), pageSize + 1],
  );
  const pending = await sql(
    reviewRows +
      " where (order_id=any($1::text[]) or retail_id=any($1::text[])) and state='pending'",
    [rows.map((r) => r.id)],
  );
  const byID = new Map(
    pending.map((r) => [r.retail_id ?? r.order_id, review(c, r)]),
  );
  return page(
    rows.map((r) => ({ ...line(r), pending_refund: byID.get(r.id) ?? null })),
  );
}

function date(raw: unknown, now: number) {
  if (raw == null) return day(now);
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw))
    deny(422, "INVALID_DAY");
  const t = Date.parse(raw + "T00:00:00Z");
  if (!Number.isFinite(t) || day(t) !== raw || t < 0 || raw > day(now))
    deny(422, "INVALID_DAY");
  return raw;
}
async function statement(sql: SQL, when: string) {
  const start = Date.parse(when + "T00:00:00Z");
  const items = await sql(
    `select coalesce(l.id,p.id) id,coalesce(l.order_id,p.order_id) order_id,
      coalesce(l.order_kind,p.order_kind) order_kind,coalesce(l.cart_id,p.cart_id) cart_id,
      coalesce(l.kind,p.kind) kind,coalesce(l.amount_minor,0) amount_minor,p.amount_minor provider_minor,
      coalesce(l.ts,p.ts)::float8 ts,coalesce(
        l.order_id=p.order_id and l.amount_minor=p.amount_minor and l.kind=p.kind,false) matched,
      p.kind as provider_kind,s.service_minor,s.deposit_minor
    from (select * from reconciliation_entries where ts>=$1 and ts<$2) l
    full join (select * from reconciliation_transactions where ts>=$1 and ts<$2) p on p.id=l.id and p.order_kind=l.order_kind
    left join stay_finance_entries s on l.order_kind='stay' and s.id=l.id
    order by ts,id`,
    [start, start + DAY],
  );
  let captured = 0,
    refunded = 0,
    provider = 0,
    discrepancies = 0;
  for (const entry of items) {
    if (entry.kind === "payment") captured += entry.amount_minor;
    else refunded += entry.amount_minor;
    provider +=
      (entry.provider_kind === "refund" ? -1 : 1) * (entry.provider_minor ?? 0);
    if (!entry.matched) discrepancies++;
  }
  return {
    day: when,
    currency: "USD",
    captured_minor: captured,
    refunded_minor: refunded,
    net_minor: captured - refunded,
    provider_net_minor: provider,
    discrepancies,
    items,
  };
}

function csv(report: Awaited<ReturnType<typeof statement>>) {
  const fields = [
    "id",
    "order_id",
    "kind",
    "currency",
    "amount_minor",
    "provider_minor",
    "timestamp_utc",
    "matched",
    "order_kind",
    "cart_id",
    "service_minor",
    "deposit_minor",
  ];
  const value = (v: unknown) => {
    const s = String(v ?? "");
    return (
      '"' + (/^[\s]*[=+@-]/.test(s) ? "'" : "") + s.replaceAll('"', '""') + '"'
    );
  };
  const lines = report.items.map((t) =>
    [
      t.id,
      t.order_id,
      t.kind,
      "USD",
      t.amount_minor,
      t.provider_minor,
      new Date(t.ts).toISOString(),
      t.matched,
      t.order_kind,
      t.cart_id,
      t.service_minor,
      t.deposit_minor,
    ]
      .map(value)
      .join(","),
  );
  return {
    filename: "growinghome-sandbox-" + report.day + ".csv",
    csv: [fields.join(","), ...lines, ""].join("\r\n"),
  };
}

export async function finance(op: Op, c: Context) {
  const {
    sql,
    env,
    now,
    params: { id },
  } = c;
  switch (op) {
    case "financeDesk":
      return orders(c);
    case "financeOrder":
      return detail(c);
    case "requestRefund":
    case "reviewRefund":
      if (!env.local) deny(404, "NOT_FOUND");
      return op === "requestRefund" ? requestRefund(c) : decide(c);
    case "refundDesk": {
      const state = c.query.state ?? null;
      if (state !== null && !states.includes(state)) deny(422, "INVALID_STATE");
      const items = await sql(
        reviewRows +
          ` where
       ($1::bigint is null or (created_ms,id)<($1::bigint,$2::text)) and ($3::text is null or state=$3)
       order by created_ms desc,id desc limit $4`,
        [...cursor(c.query.cursor), state, pageSize + 1],
      );
      return page(items.map((r) => review(c, r)));
    }
    case "financeReconciliation":
    case "financeExport": {
      const report = await statement(sql, date(c.query.day, now));
      if (op === "financeExport") return csv(report);
      return {
        ...report,
        daily:
          await sql(`select day,net_minor::float8,provider_net_minor::float8,
        discrepancies,checked_ms::float8 from finance_daily order by day desc limit 31`),
      };
    }
    case "simulateMissingCallback": {
      if (!env.local) deny(404, "NOT_FOUND");
      const o = await one(
        sql,
        "select * from orders where id=$1 and user_id=$2 for update",
        [id, c.user!.id],
      );
      if (
        o.amount_minor <= 0 ||
        o.state !== "pending" ||
        Number(o.created_ms) + 900000 <= now
      )
        deny(409, "ORDER_NOT_PENDING");
      const charge = await sandboxCapture(sql, o, "sandbox-" + id, now);
      await schedulePaymentCheck(sql, id, now);
      return { id, state: o.state, captured_ms: Number(charge.ts) };
    }
  }
}

async function reconcilePending(sql: SQL, env: Runtime, now: number) {
  const due = await sql(
    `select c.order_id,o.state,o.created_ms,s.event_id,s.amount_minor
      from payment_checks c join orders o on o.id=c.order_id left join sandbox_transactions s
        on s.order_id=o.id and s.kind='payment'
      where c.next_ms<=$1 order by c.next_ms,c.order_id limit 100`,
    [now],
  );
  for (const r of due) {
    if (!r.event_id) {
      if (r.state !== "pending" || Number(r.created_ms) + 900000 <= now) {
        await sql("delete from payment_checks where order_id=$1", [r.order_id]);
        continue;
      }
    } else {
      await sql("savepoint recover_payment");
      try {
        await payEvent(
          {
            sql,
            env,
            now,
            body: {},
            headers: {},
            query: {},
            params: {},
            ip: "sandbox",
            raw: "",
          },
          {
            event_id: r.event_id,
            order_id: r.order_id,
            amount_minor: r.amount_minor,
            currency: "USD",
            result: "succeeded",
          },
        );
        await sql("delete from payment_checks where order_id=$1", [r.order_id]);
        await sql("release savepoint recover_payment");
        await log(
          sql,
          "sandbox",
          "payment.recovered",
          r.order_id,
          { amount_minor: r.amount_minor },
          now,
        );
        continue;
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        await sql("rollback to savepoint recover_payment");
        await sql("release savepoint recover_payment");
        await log(
          sql,
          "sandbox",
          "payment.discrepancy",
          r.order_id,
          { code: error.code },
          now,
        );
      }
    }
    await sql(
      "update payment_checks set attempts=attempts+1,next_ms=$2 where order_id=$1",
      [r.order_id, now + pollInterval],
    );
  }
}

export async function financeTick(sql: SQL, env: Runtime, now: number) {
  if (!env.local) return;
  await reconcilePending(sql, env, now);
  await retailPaymentTick(sql, env, now);
  const pending = await sql(
    `select day from finance_dirty_days where day<$1 union
    select $2::text where not exists(select 1 from finance_daily where day=$2) order by day limit 31`,
    [day(now), day(now - DAY)],
  );
  for (const r of pending) {
    const result = await statement(sql, r.day);
    await sql(
      `insert into finance_daily values($1,$2,$3,$4,$5) on conflict(day) do update
      set net_minor=$2,provider_net_minor=$3,discrepancies=$4,checked_ms=$5`,
      [
        r.day,
        result.net_minor,
        result.provider_net_minor,
        result.discrepancies,
        now,
      ],
    );
    await sql("delete from finance_dirty_days where day=$1", [r.day]);
    await log(
      sql,
      "sandbox",
      "payment.daily",
      r.day,
      {
        net_minor: result.net_minor,
        provider_net_minor: result.provider_net_minor,
        discrepancies: result.discrepancies,
      },
      now,
    );
  }
}
