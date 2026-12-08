// Test-only migration fixture. Insert a pre-retirement obligation directly,
// without re-enabling checkout or exercising a payment HTTP handler.
import type { Store } from "../services/api/db";
import { one, uuid } from "../services/api/base";
import { createJob } from "../services/api/orders";

export function historicalMeal(
  db: Store,
  owner: string,
  slot: string,
  at: number,
  paid = true,
) {
  return db.tx(async (sql) => {
    const s = await one(sql, "select * from slots where id=$1", [slot]);
    // Only pre-cutover fixtures have a price. Current schedules have none.
    s.amount_minor ??= s.kind === "snack" ? 100 : 150;
    const id = uuid(),
      state = paid ? "paid" : "pending";
    const order = await one(
      sql,
      `insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until,requested_slot)
      values($1,$2,$3,$1,$4,$5,$6,$7,$3) returning *`,
      [id, owner, slot, state, s.amount_minor, at, at + 300000],
    );
    if (paid) {
      await sql(
        `insert into finance_entries(id,order_id,kind,amount_minor,ts,reason)
        values($1,$2,'payment',$3,$4,'legacy')`,
        ["charge-" + id, id, s.amount_minor, at],
      );
      await sql(
        `insert into sandbox_transactions(id,order_id,kind,amount_minor,ts,event_id)
        values($1,$2,'payment',$3,$4,$5)`,
        ["charge-" + id, id, s.amount_minor, at, "legacy-" + id],
      );
      if (s.kind === "snack")
        await createJob(sql, s, Math.max(at, Number(s.due_ms)), at, [order]);
    }
    return { id, amount_minor: order.amount_minor as number };
  });
}
