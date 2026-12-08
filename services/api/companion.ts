import { fishPlans, joinFish } from "./aquatic-companion";
import type { Op } from "../../packages/contracts/registry";
import { type Context, DAY, deny, one } from "./base";
import type { Row } from "./db";
import { safety } from "./welfare";
const planned = `select s.id,s.due_ms,s.pet,s.retired,a.can_dispatch,p.health,p.maintenance,p.fault,p.stream_paused,p.policy,
 exists(select 1 from environment_locks where habitat_id=p.habitat and (leak or low_water or interlock)) environment_locked,
 j.state job_state,j.cause,(j.state='served' and j.served_ms<=$3 and exists(
   select 1 from ledger l where l.job=j.id and l.units=1 and l.kind='served' and l.ts<=$3)) verified,r.id receipt,ob.outcome,
 (select count(*)::int from meal_witnesses w where w.slot=s.id and w.joined_ms<=least($3,j.served_ms)) participants,
 exists(select 1 from meal_witnesses w where w.slot=s.id and w.user_id=$1 and w.joined_ms<=least($3,j.served_ms)) joined
 from slots s join feeding_slot_access a on a.id=s.id join pets p on p.id=s.pet
 left join jobs j on j.slot=s.id and j.pet=s.pet left join receipts r on r.job=j.id
 left join meal_observations ob on ob.job=j.id and ob.observed_ms between j.served_ms and $3 and btrim(ob.evidence)<>''
 where s.kind='meal' and (not exists(select from aquatic_public_rooms ar where ar.pet=s.pet and ar.kind='fish_group')
 or exists(select from meal_witnesses hw where hw.slot=s.id and hw.user_id=$1)) `;
function project(r: Row, now: number) {
  const due = Number(r.due_ms),
    a = r.policy.quiet_start,
    b = r.policy.quiet_end;
  const quiet = [now, due].some((ms) => {
    const h = new Date(ms).getUTCHours();
    return a !== b && (a < b ? h >= a && h < b : h >= a || h < b);
  });
  const blocked =
    r.environment_locked ||
    !!safety(r) ||
    r.fault !== "none" ||
    r.policy.allow_meal === false ||
    !r.can_dispatch ||
    quiet;
  const state =
    r.job_state === "served"
      ? r.verified
        ? (r.outcome ?? "executed")
        : "unknown"
      : r.cause === "unconfirmed"
        ? "unknown"
        : r.job_state === "refunded" || r.retired || r.health === "departed"
          ? "cancelled"
          : r.job_state === "manual" && !String(r.cause).startsWith("planned-")
            ? "unknown"
            : blocked
              ? "paused"
              : due > now
                ? "planned"
                : due < now - 1800000 && !r.job_state
                  ? "unknown"
                  : "executing";
  return {
    id: r.id,
    due_ms: due,
    participants: r.participants,
    joined: r.joined,
    can_join: state === "planned" && !r.joined && due <= now + 7 * DAY,
    state,
    receipt_id: r.joined && r.verified ? r.receipt : null,
  };
}
export async function companion(op: Op, c: Context) {
  if (op !== "watchMeals" && op !== "joinMeal") return;
  const {
    sql,
    user,
    now,
    params: { id },
  } = c;
  const who = user!.id;
  if (op === "watchMeals") {
    await one(sql, "select health from pets where id=$1", [id]);
    const rows = await sql(
      planned +
        ` and s.pet=$2 and ((s.due_ms between $4 and $5 and not s.retired and p.health<>'departed') or exists(select 1 from meal_witnesses w where w.slot=s.id and w.user_id=$1)) order by s.due_ms desc,s.id limit 100`,
      [who, id, now, now - DAY, now + 7 * DAY],
    );
    return {
      pet: id,
      simulation: c.env.local,
      items: [
        ...rows.map((x) => project(x, now)),
        ...(await fishPlans(c, id, null)),
      ].sort((a, b) => a.due_ms - b.due_ms),
    };
  }
  if (id.startsWith("fg-")) return joinFish(c, id);
  const row = await one(sql, planned + " and s.id=$2", [who, id, now]);
  const result = project(row, now);
  if (result.joined) return result;
  if (!result.can_join) deny(409, "MEAL_OBSERVE_ONLY");
  await sql(
    "insert into meal_witnesses(slot,user_id,joined_ms) values($1,$2,$3) on conflict do nothing",
    [id, who, now],
  );
  return project(await one(sql, planned + " and s.id=$2", [who, id, now]), now);
}
