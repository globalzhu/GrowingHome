import { wishTasks } from "./care-wishes";
import type { Op } from "../../packages/contracts/registry";
import { type Context, day } from "./base";
import { inspectionItems } from "./inspection";
import { hopperTasks } from "./hopper";
import { scheduleTasks } from "./care-schedule";
import { manualTasks } from "./care-meals";
import type { Row } from "./db";
export async function todayCare(op: Op, c: Context) {
  if (op !== "todayCare") return;
  const { sql, now } = c;
  const items: Row[] = await inspectionItems(c);
  items.push(
    ...(await manualTasks(sql, now)),
    ...(await scheduleTasks(sql, now)),
  );
  if (c.staff!.actor !== "vet")
    items.push(
      ...(await hopperTasks(sql, now)),
      ...(await wishTasks(sql, now)),
    );
  // Retain completed work in the same UTC-day view without including media
  // bytes, storage names, private notes or the sponsors' account IDs.
  const start = Date.parse(day(now) + "T00:00:00Z");
  const history = await sql(
    `select a.id,a.pet,p.name,a.activity,a.ts::float8 as completed_ms,a.grams,a.photo_id from (
    select t.id,t.pet,t.kind as activity,t.finished_ms as ts,t.grams,null::text as photo_id
      from care_schedule t where t.state='completed' and t.finished_ms between $1 and $2
    union all select j.id,j.pet,'manual',m.ts,null,null
      from manual_proofs m join jobs j on j.id=m.job where m.ts between $1 and $2
    union all select r.id,r.pet,'refill',r.completed_ms,r.grams,r.photo_id
      from hopper_refills r where $3 and r.completed_ms between $1 and $2
    union all select w.good,g.pet,'unbox',w.opened_ms,null,null
      from wish_deliveries w join goods g on g.id=w.good join wish_video_reviews v on w.evidence=v.evidence
      where $3 and w.opened_ms between $1 and $2 and v.state in ('pending','approved')
  ) a join pets p on p.id=a.pet`,
    [start, now, c.staff!.actor !== "vet"],
  );
  for (const r of history)
    items.push({
      ...r,
      id: "done:" + r.activity + ":" + r.id,
      state: "done",
      type: "history",
      due_ms: r.completed_ms,
    });
  const rank = (r: Row) =>
    r.type === "vet_case" && r.state !== "closed"
      ? 0
      : r.type === "manual"
        ? 1
        : r.state === "in_progress"
          ? 2
          : r.type === "refill"
            ? 3
            : 4;
  items.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Number(a.due_ms) - Number(b.due_ms) ||
      a.id.localeCompare(b.id),
  );
  return {
    items: items.map((r) => ({ ...r, today: day(now), as_of_ms: now })),
  };
}
