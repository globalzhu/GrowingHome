import { manualEligible, mealAnchor, mealWindow } from "./care-meals";
import {
  Context,
  DAY,
  day,
  one,
  log,
  ok,
  deny,
  uuid,
  Failure,
  notice,
} from "./base";
import { decision, safety } from "./welfare";
import type { SQL, Row } from "./db";
import type { Op } from "../../packages/contracts/registry";
import { play } from "./play";
export { advance } from "./play";
export async function interactions(op: Op, c: Context) {
  const {
    sql,
    params: { id },
    body: b,
    now,
    user: u,
  } = c;
  if (op === "manualFeed") {
    const j = await one(
      sql,
      `select j.* from jobs j join slots s on s.id=j.slot where j.id=$2 and j.state='manual' and ${manualEligible} for update of j`,
      [day(now), id],
    );

    const p = await one(sql, "select * from pets where id=$1", [j.pet]),
      slot = await one(sql, "select * from slots where id=$1", [j.slot]);
    const at = mealAnchor(j, slot);
    if (now >= at + DAY) deny(409, "TASK_EXPIRED");
    if (Math.abs(now - at) > mealWindow) deny(409, "MANUAL_WINDOW_CLOSED");
    // On-site staff verify the environment and measured portion. A leak still vetoes service.
    const reason = await decision(
      sql,
      {
        ...p,
        fault: p.fault === "offline" || p.fault === "jam" ? "none" : p.fault,
      },
      slot,
      now,
      c.staff!.actor,
      "dispatch",
    );
    if (reason) throw new Failure(409, reason, {}, true);
    if (!c.env.evidence) deny(503, "MEDIA_UNAVAILABLE");
    let path;
    try {
      path = await c.env.evidence(id, b.video_base64);
    } catch {
      deny(422, "INVALID_VIDEO");
    }
    await sql("insert into manual_proofs values($1,$2,$3)", [id, path, now]);
    await sql(
      "update jobs set state='served',served_ms=$1,cause='manual-evidence' where id=$2",
      [now, id],
    );
    await sql("insert into ledger values($1,$2,'served',1,$3)", [
      uuid(),
      id,
      now,
    ]);
    await sql(
      "update orders set state='served' where state='paid' and id in(select order_id from job_orders where job=$1)",
      [id],
    );
    return ok;
  }
  return play(op, c);
}
