import type { Op } from "../../packages/contracts/registry";
import type {
  AquaticInput as Input,
  AquaticSnapshot as View,
} from "../../packages/contracts/aquatic";
import { type Context, deny, one, uuid, sha } from "./base";
import { assertAquaticChange } from "./aquatic-care";
import { syncAquaticFollows } from "./aquatic-companion";
import { Stock, report } from "./aquatic-stock";
import { farmRule } from "./farming-report";
type Entry = View["events"][number];
async function events(c: Context, mode: string, at = c.now): Promise<Entry[]> {
  return (await c.sql(
    `select id,actor,data,recorded_ms::float8,allocated_minor::float8,lot_ids,turtle_effect
 from aquatic_events where mode=$1 and recorded_ms<=$2 order by revision`,
    [mode, at],
  )) as Entry[];
}
function replay(log: Entry[]) {
  const s = new Stock(),
    reversed = new Set(
      log.flatMap((r) => (r.data.kind === "reverse" ? [r.data.event_id] : [])),
    );
  for (const [i, e] of log.entries()) {
    if (reversed.has(e.id) || e.data.kind === "reverse") continue;
    s.apply(e);
    for (const id of s.touched) s.tank(id).revision = i + 1;
  }
  s.touched.clear();
  return s;
}
async function desk(c: Context) {
  const { query: q, sql } = c,
    mode = q.mode;
  if (mode !== "simulation" && mode !== "real") deny(422, "FARM_MODE");
  const at = q.as_of_ms === undefined ? c.now : Number(q.as_of_ms);
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    at > c.now ||
    (q.as_of_ms !== undefined &&
      (typeof q.as_of_ms !== "string" || !/^\d+$/.test(q.as_of_ms)))
  )
    deny(422, "FARM_AS_OF");
  const rows = await events(c, mode, at),
    s = replay(rows);
  // Revision numbers never fall on reversals. The safety controller reads
  // the same installed revision as the staff page, even after a correction.
  if (q.as_of_ms === undefined)
    for (const t of await sql(
      "select id,revision from aquatic_tanks where mode=$1",
      [mode],
    ))
      s.tank(t.id).revision = t.revision;
  const turtles = await sql(
    `select a.id,a.tag,b.species,coalesce((select e.stage from farm_events e where e.animal_id=a.id
 and e.kind in ('adult','stage') and e.recorded_ms<=$2 order by e.at_ms desc,e.sequence_no desc limit 1),'hatchling') stage
 from farm_animals a join farm_batches b on b.id=a.batch_id left join pets p on p.id=a.pet
 where b.mode=$1 and a.recorded_ms<=$2 and (a.departed_ms is null or a.departed_ms>$2)
 and (p.species='turtle' or (a.pet is null and (b.species like '%龟%' or lower(b.species) like '%turtle%' or lower(b.species) like '%tortoise%'))) order by a.tag`,
    [mode, at],
  );
  const habitats =
    q.as_of_ms === undefined && (mode === "simulation") === c.env.local
      ? await sql(
          `select h.id,h.name,p.species kind from habitats h join pets p on p.habitat=h.id
 left join farm_verified_residents v on v.pet=p.id where p.species in ('fish','turtle') and p.health<>'departed'
 and not exists(select 1 from aquatic_tanks t where t.habitat_id=h.id)
 and (($1='simulation' and v.pet is null) or ($1='real' and v.habitat_id=h.id and v.verified_ms<=$2)) order by h.name`,
          [mode, at],
        )
      : [];
  return {
    mode,
    as_of_ms: at,
    revision: rows.length,
    events: rows.reverse(),
    tanks: [...s.tanks.values()],
    habitats,
    turtles: turtles.map((a) => ({
      ...a,
      tank_id: s.turtle.get(a.id) ?? null,
    })),
    ...report(s),
  };
}
async function validate(c: Context, s: Stock, b: Input) {
  if (b.kind === "tank" && b.habitat_id) {
    if (
      c.env.local !== (b.mode === "simulation") ||
      !(
        await c.sql(
          `select p.id from pets p left join farm_verified_residents v on v.pet=p.id
 where p.habitat=$1 and p.species=$2 and p.health<>'departed' and (($3='simulation' and v.pet is null)
 or ($3='real' and v.habitat_id=p.habitat and v.verified_ms<=$4)) and not exists(select 1 from aquatic_tanks t where t.habitat_id=p.habitat)`,
          [b.habitat_id, b.animal_kind, b.mode, c.now],
        )
      ).length
    )
      deny(409, "AQUATIC_TANK");
  }
  if (b.kind === "turtle") {
    const t = s.tank(b.tank_id);
    const [a] = await c.sql(
      `select a.stage,a.started_ms,a.pet,p.species,p.habitat from farm_animals a join farm_batches b on a.batch_id=b.id left join pets p on p.id=a.pet
   where a.id=$1 and a.state='active' and b.mode=$2 and b.species=$3 for update of a`,
      [b.animal_id, b.mode, t.species],
    );
    if (
      !a ||
      a.stage !== t.stage ||
      Number(a.started_ms) > b.at_ms ||
      (a.pet
        ? a.species !== "turtle" || a.habitat !== t.habitat_id
        : !!t.habitat_id || !/(龟|turtle|tortoise)/i.test(t.species))
    )
      deny(409, "AQUATIC_SPECIES");
  }
  if (
    b.kind === "sale" ||
    (b.kind === "direction" && b.disposition === "for_sale")
  ) {
    const g = s.group(b.group_id),
      r = await farmRule(c.sql, b.mode, g.species, c.now);
    if (!r.sale_stages.includes(g.stage)) deny(409, "AQUATIC_STAGE");
  }
  if (b.kind === "stage" || b.kind === "tank") {
    const rule = await farmRule(
      c.sql,
      b.mode,
      b.kind === "tank" ? b.species : s.tank(b.tank_id).species,
      c.now,
    );
    if (!rule.stages.includes(b.stage)) deny(409, "AQUATIC_STAGE");
  }
  if (
    b.kind === "cost" ||
    b.kind === "shared" ||
    b.kind === "intake" ||
    b.kind === "brood"
  ) {
    if (
      (
        await c.sql(
          `select 1 from farm_costs c join farm_batches f on f.id=c.batch_id where f.mode=$1 and c.basis=$2 and lower(btrim(c.source))=lower(btrim($3)) limit 1`,
          [b.mode, "basis" in b ? b.basis : "actual", b.source],
        )
      ).length
    )
      deny(409, "AQUATIC_DUPLICATE");
  }
}
async function write(c: Context, b: Input, effect?: Entry["turtle_effect"]) {
  const { sql, now } = c,
    actor = c.staff!.actor;
  const fingerprint = sha(JSON.stringify([b, actor, effect]));
  const [old] = await sql(
    "select id,fingerprint from aquatic_events where request_id=$1",
    [b.request_id],
  );
  if (old) {
    if (old.fingerprint !== fingerprint) deny(409, "IDEMPOTENCY_CONFLICT");
    return { id: old.id };
  }
  if (b.at_ms > now) deny(422, "AQUATIC_TIME");
  const log = await events(c, b.mode);
  if (log.length !== b.revision) deny(409, "AQUATIC_STALE");
  const prior = replay(log);
  const next: Entry = {
    id: uuid(),
    actor,
    data: b,
    recorded_ms: now,
    lot_ids: [],
    allocated_minor: null,
    turtle_effect: effect ?? null,
  };
  if (!effect) await validate(c, prior, b);
  let s: Stock;
  if (b.kind === "reverse") {
    const reversed = new Set(
      log.flatMap((e) => (e.data.kind === "reverse" ? [e.data.event_id] : [])),
    );
    const target = [...log].reverse().find(
      (e) => e.data.kind !== "reverse" && !reversed.has(e.id),
    );
    if (
      !target ||
      target.id !== b.event_id ||
      ["tank", "turtle"].includes(target.data.kind) ||
      b.at_ms < target.data.at_ms
    )
      deny(409, "AQUATIC_REVERSE");
    next.lot_ids = target.lot_ids;
    next.allocated_minor = target.allocated_minor;
    s = replay([...log, next]);
    for (const t of prior.tanks.values())
      if (t.revision === log.indexOf(target) + 1) s.touched.add(t.id);
  } else {
    s = replay(log);
    s.apply(next);
  }
  const snap = report(s);
  if (
    snap.summary.initial !==
    [...s.lots.values()].reduce((a, l) => a + l.initial, 0)
  )
    deny(409, "AQUATIC_QUANTITY");
  const rev = log.length + 1;
  const changed = [...s.touched].sort().map((id) => s.tank(id));
  await assertAquaticChange(
    sql,
    changed.map((t) => t.habitat_id),
    now,
  );
  for (const t of changed) {
    if (t.quantity < 0 || t.quantity > 1_000_000) deny(409, "AQUATIC_QUANTITY");
    if (
      t.kind === "fish" &&
      t.quantity !==
        snap.groups
          .filter((g) => g.tank_id === t.id)
          .reduce((n, g) => n + g.quantity, 0)
    )
      deny(409, "AQUATIC_QUANTITY");
    if (b.kind === "tank")
      await sql(
        "insert into aquatic_tanks(id,name,mode,kind,species,stage,quantity,revision,habitat_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          t.id,
          t.name,
          t.mode,
          t.kind,
          t.species,
          t.stage,
          t.quantity,
          rev,
          t.habitat_id,
        ],
      );
    else
      await sql(
        "update aquatic_tanks set stage=$2,quantity=$3,revision=$4 where id=$1",
        [t.id, t.stage, t.quantity, rev],
      );
  }
  if (b.kind === "turtle") {
    if (effect === "exit")
      await sql("delete from aquatic_turtles where animal_id=$1", [
        b.animal_id,
      ]);
    else
      await sql(
        "insert into aquatic_turtles values($1,$2) on conflict(animal_id) do update set tank_id=excluded.tank_id",
        [b.animal_id, b.tank_id],
      );
  }
  if (changed.length) {
    for (const g of [...s.groups.values(), ...s.retired.values()]) {
      const old = prior.groups.get(g.id) ?? prior.retired.get(g.id);
      if (
        old &&
        g.tank_id === old.tank_id &&
        g.status === old.status &&
        g.quantity === old.quantity
      )
        continue;
      await sql(
        `insert into aquatic_groups(id,tank_id,quantity,tag,parent_id,state) values($1,$2,$3,$4,$5,$6)
    on conflict(id) do update set tank_id=excluded.tank_id,quantity=excluded.quantity,state=excluded.state`,
        [g.id, g.tank_id, g.quantity, g.tag, g.parent, g.status],
      );
    }
    if (b.kind === "reverse")
      for (const g of prior.groups.values())
        if (!s.groups.has(g.id) && !s.retired.has(g.id)) {
          await sql(
            "update aquatic_groups set quantity=0,state='moved' where id=$1",
            [g.id],
          );
          await sql("delete from aquatic_group_links where child_id=$1", [
            g.id,
          ]);
        }
    for (const [parent, child] of s.links.slice(prior.links.length))
      await sql(
        "insert into aquatic_group_links values($1,$2) on conflict do nothing",
        [parent, child],
      );
  }
  await sql(
    `insert into aquatic_events(id,request_id,mode,revision,actor,recorded_ms,data,allocated_minor,lot_ids,fingerprint,turtle_effect)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      next.id,
      b.request_id,
      b.mode,
      rev,
      actor,
      now,
      JSON.stringify(b),
      next.allocated_minor,
      JSON.stringify(next.lot_ids),
      fingerprint,
      effect ?? null,
    ],
  );
  if (changed.length) await syncAquaticFollows(sql, now);
  return { id: next.id };
}
export async function syncTurtle(
  c: Context,
  animal_id: string,
  effect: NonNullable<Entry["turtle_effect"]>,
) {
  const [binding] = await c.sql(
    `select t.id,t.mode,(select count(*)::int from aquatic_events e where e.mode=t.mode) revision from aquatic_turtles a join aquatic_tanks t on a.tank_id=t.id where a.animal_id=$1`,
    [animal_id],
  );
  if (!binding) return;
  await write(
    c,
    {
      kind: "turtle",
      request_id: uuid(),
      revision: binding.revision,
      mode: binding.mode,
      tank_id: binding.id,
      animal_id,
      at_ms: c.body.at_ms,
      source: c.body.request_id,
    },
    effect,
  );
}
export async function aquatic(op: Op, c: Context) {
  if (op === "aquaticDesk") return desk(c);
  if (op === "recordAquaticEvent") return write(c, c.body);
}
