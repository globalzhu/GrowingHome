import { seedPlannedSlots, slotAllowed } from "./feeding-plans";
import { remaining } from "./feeding-capacity";
import { openStock } from "./retail";
import { seedFleet } from "./fleet-data";
import { environmentLocked } from "./environment-lock";
import { DAY, day, log, one, uuid } from "./base";
import type { SQL, Row } from "./db";
export const demoPolicy = {
  snacks: 3,
  cooldown_seconds: 2,
  quiet_start: 0,
  quiet_end: 0,
};
export function snackLimit(p: Row) {
  if (p.policy.allow_snack === false || p.policy.onboarding_hold) return 0;
  const cap = Math.max(0, Math.min(5, p.policy.snacks ?? 0));
  return p.policy.weight_limited ? Math.floor(cap / 2) : cap;
}
export function canBuy(p: Row, kind: string) {
  return (
    !p.policy.onboarding_hold &&
    (kind === "meal" ? p.policy.allow_meal !== false : snackLimit(p) > 0)
  );
}
export function afterReturn(p: Row, s: Row, now: number) {
  return (
    p.health === "away" &&
    p.return_ms != null &&
    Number(s.due_ms) >= Number(p.return_ms) &&
    Number(s.due_ms) > now
  );
}
export function canReserve(p: Row, s: Row, now: number) {
  return (
    canBuy(p, s.kind) &&
    !safety(afterReturn(p, s, now) ? { ...p, health: "active" } : p)
  );
}
export async function seed(sql: SQL, now: number) {
  for (const [id, habitat, name, species, zone] of [
    ["moss", "pond", "Moss", "turtle", "wetland"],
    ["clover", "meadow", "Clover", "rabbit", "garden"],
    ["pip", "orchard", "Pip", "dog", "garden"],
  ]) {
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values($1,$2,$3,$4,$5,$6) on conflict(id) do nothing",
      [id, habitat, name, species, zone, JSON.stringify(demoPolicy)],
    );
  }
  await sql(
    "INSERT INTO goods VALUES ('pond-hide','wish','moss','A new basking hide',100,6,600,0,'open'),('meadow-tunnel','wish','clover','A woven tunnel',100,8,800,0,'open'),('park-postcards','physical',null,'Resident postcard set',400,15,0,0,'open') ON CONFLICT DO NOTHING;",
  );
  await openStock(sql, now);
  await seedFleet(sql);
  await seedSlots(sql, now);
}
export async function seedSlots(
  sql: SQL,
  now: number,
  id: string | null = null,
) {
  await seedPlannedSlots(sql, now, id);
  const pets = await sql(
    `select p.id,p.policy,(select min(effective_day) from meal_bindings b where b.pet=p.id) bound_from
     from pets p join demo_feeding_residents demo on demo.id=p.id
     where p.health<>'departed' and coalesce(p.policy->>'onboarding_hold','false')<>'true'
       and ($1::text is null or p.id=$1)`,
    [id],
  );
  const midnight = Date.parse(day(now) + "T00:00:00Z");
  for (const p of pets) {
    for (let d = 0; d < 8; d++) {
      const t = midnight + d * DAY,
        s = day(t);
      if (p.bound_from && s >= p.bound_from) continue;
      for (const [kind, due, capacity, price] of [
        ["snack", t, Math.max(1, p.policy.snacks ?? 0), null],
        ["meal", t + 18 * 3600000, 3, null],
      ] as const)
        await sql(
          "insert into slots(id,pet,kind,due_ms,day,capacity,amount_minor) values($1,$2,$3,$4,$5,$6,$7) on conflict(id) do nothing",
          [p.id + "-" + s + "-" + kind, p.id, kind, due, s, capacity, price],
        );
    }
  }
}
export const publicPet = (p: Row) => ({
  id: p.id,
  habitat: p.habitat,
  name: p.name,
  species: p.species,
  zone: p.zone,
  health: p.maintenance && p.health === "active" ? "maintenance" : p.health,
  available:
    !p.maintenance &&
    !p.stream_paused &&
    p.health === "active" &&
    p.fault === "none",
});
export async function used(sql: SQL, slot: string, now: number) {
  return (
    await sql(
      "select count(*)::int n from orders where slot=$1 and ((state='pending' and hold_until>$2) or state in ('paid','served'))",
      [slot, now],
    )
  )[0].n as number;
}
export function safety(p: Row) {
  if (p.environment_locked || p.fault === "offline" || p.fault === "leak")
    return "ENVIRONMENT_UNSAFE";
  if (p.health !== "active" || p.policy?.onboarding_hold)
    return "PET_UNAVAILABLE";
  if (p.maintenance) return "HABITAT_MAINTENANCE";
  if (p.stream_paused || p.fault === "stream_down") return "STREAM_OFFLINE";
  return null;
}
export async function decision(
  sql: SQL,
  p: Row,
  s: Row,
  now: number,
  source: string,
  phase: "reserve" | "dispatch",
) {
  let reason = safety(
    phase === "reserve" && afterReturn(p, s, now)
      ? { ...p, health: "active" }
      : p,
  );
  if (!reason && (await environmentLocked(sql, p.habitat)))
    reason = "ENVIRONMENT_UNSAFE";
  if (!reason && phase === "reserve" && !canBuy(p, s.kind))
    reason = "PRODUCT_RESTRICTED";
  if (!reason && (s.pet !== p.id || !(await slotAllowed(sql, s, phase))))
    reason = "PRODUCT_RESTRICTED";
  if (
    !reason &&
    phase === "reserve" &&
    !(await remaining(sql, s, now, snackLimit(p)))
  )
    reason = "MEAL_SLOT_FULL";
  if (!reason && phase === "dispatch") {
    const uses = (
      await sql(
        "select count(*) filter(where j.served_ms>=$2)::int n, count(*) filter(where j.slot=$4)::int at_slot,max(j.served_ms) as last from jobs j join slots s on s.id=j.slot where j.pet=$1 and s.kind=$3 and j.state='served'",
        [p.id, Date.parse(day(now) + "T00:00:00Z"), s.kind, s.id],
      )
    )[0];
    if (
      s.kind === "meal"
        ? uses.at_slot > 0 || uses.n >= (s.plan_id ? 6 : 1)
        : uses.n >= snackLimit(p)
    )
      reason = "MEAL_SLOT_FULL";
    const h = new Date(now).getUTCHours(),
      a = p.policy.quiet_start,
      b = p.policy.quiet_end;
    if (!reason && a !== b && (a < b ? h >= a && h < b : h >= a || h < b))
      reason = "QUIET_HOURS";
    if (
      !reason &&
      uses.last != null &&
      Number(uses.last) + p.policy.cooldown_seconds * 1000 > now
    )
      reason = "COOLDOWN";
    if (!reason && p.fault === "absent") reason = "WAITING_PET";
  }
  await log(
    sql,
    source,
    "welfare." + phase,
    p.id,
    { reason: reason ?? "ALLOW", slot: s.id },
    now,
  );
  return reason;
}
