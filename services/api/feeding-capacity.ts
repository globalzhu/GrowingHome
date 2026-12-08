import { log } from "./base";
import type { SQL, Row } from "./db";
import { postRefund } from "./payment-ledger";

// Each snack offer draws from one resident-day budget. A five-minute hold
// consumes a place only until expiry, even before the cleanup worker runs.
export async function remaining(
  sql: SQL,
  slot: Row,
  now: number,
  snackBudget: number,
) {
  if (slot.kind === "snack" && Number(slot.due_ms) <= now) {
    const [queue] = await sql(
      `select count(*)::int n from jobs where pet=$1 and
       (state in ('queued','waiting_pet','retrying','dispatching') or (state='scheduled' and due_ms<=$2))`,
      [slot.pet, now],
    );
    if (queue.n >= 10) return 0;
  }
  const [counts] = await sql(
    `select count(*) filter(where s.id=$1)::int own,count(*)::int total
       from orders o join slots s on s.id=o.slot
      where s.pet=$2 and s.day=$3 and s.kind=$4
        and (o.state in ('paid','served') or (o.state='pending' and o.hold_until>$5))`,
    [slot.id, slot.pet, slot.day, slot.kind, now],
  );
  const free = slot.capacity - counts.own;
  return Math.max(
    0,
    slot.kind === "snack" ? Math.min(free, snackBudget - counts.total) : free,
  );
}

// Withdrawal is a welfare veto, including platform-sponsored servings. It
// differs from unlisting, which only blocks new sales. Executed portions are
// immutable, and the payment ledger refunds only the outstanding balance.
export async function revokeFood(
  sql: SQL,
  pet: string,
  product: string,
  now: number,
) {
  const rows = await sql(
    `select o.id,o.state from orders o join slots s on s.id=o.slot
      where s.pet=$1 and s.product_id=$2 and o.state in ('pending','paid') order by o.id for update of o`,
    [pet, product],
  );
  for (const row of rows) {
    if (row.state === "pending") {
      await sql(
        "update orders set state='cancelled',cancel_reason='food-revoked' where id=$1",
        [row.id],
      );
    } else await postRefund(sql, row.id, now, "food-revoked");
  }
  await sql(
    `update jobs j set state='refunded',cause='PRODUCT_RESTRICTED'
     from slots s where j.slot=s.id and s.pet=$1 and s.product_id=$2
       and j.state in ('scheduled','queued','manual','retrying','waiting_pet')`,
    [pet, product],
  );
  await log(
    sql,
    "welfare",
    "welfare.adjust",
    pet,
    { reason: "PRODUCT_RESTRICTED", orders: rows.length, product },
    now,
  );
}
