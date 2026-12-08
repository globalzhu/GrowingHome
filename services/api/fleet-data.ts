import type { SQL, Row } from "./db";
import { one } from "./base";
import { endPlay } from "./play";
import { environmentLocked } from "./environment-lock";

export const capabilities: Record<string, string[]> = {
  feeder: ["feed.dispense", "treat.toss", "hopper.level"],
  camera: ["camera.preset"],
  sensor: ["env.read"],
  toy: ["toy.play"],
  speaker: ["speaker.play"],
};

// Run once per pre-existing room, including when upgrading a populated preview.
// A subsequent process restart must never resurrect removed assets or reset a name.
export async function seedFleet(sql: SQL) {
  const rooms =
    await sql(`select p.habitat,p.name,p.zone,p.id,p.species from pets p
    where not exists(select 1 from fleet_initialized i where i.id=p.habitat) order by p.id`);
  if (!rooms.length) return;
  await sql(
    "insert into sites(id,name,region,timezone) values('demo','成长之家','本地演示','UTC') on conflict do nothing",
  );
  for (const p of rooms) {
    const h = p.habitat,
      gw = "gw-" + h;
    await sql(
      "insert into zones(id,site_id,name,species_group) values($1,'demo',$2,$3) on conflict do nothing",
      [
        p.zone,
        p.zone === "wetland"
          ? "水岸区"
          : p.zone === "garden"
            ? "花园区"
            : p.zone,
        p.zone === "wetland" ? "水栖" : "陆栖",
      ],
    );
    const [created] = await sql(
      "insert into habitats(id,zone_id,name,kind) values($1,$2,$3,$4) on conflict do nothing returning id",
      [h, p.zone, p.name + " 的小屋", p.species],
    );
    await sql(
      "insert into fleet_initialized values($1) on conflict do nothing",
      [h],
    );
    if (!created) continue;
    await sql(
      "insert into gateways(id,name,habitat_id,site_id) values($1,$2,$3,'demo')",
      [gw, p.name + " 网关", h],
    );
    for (const [type, label] of Object.entries({
      feeder: "喂食器",
      camera: "双机位摄像头",
      sensor: "环境传感器",
      ...(p.id === "pip" ? { toy: "互动玩具", speaker: "小屋音箱" } : {}),
    })) {
      await sql(
        "insert into devices(id,name,habitat_id,gateway_id,type,capabilities) values($1,$2,$3,$4,$5,$6)",
        [
          h + "-" + type,
          label,
          h,
          gw,
          type,
          JSON.stringify(capabilities[type]),
        ],
      );
    }
    for (const source of ["wide", "feeder"])
      await sql(
        "insert into streams(id,name,habitat_id,device_id,source,enabled,is_default) values($1,$2,$3,$4,$5,true,$6)",
        [
          h + "-" + source + "-view",
          source === "wide" ? "全景" : "进食特写",
          h,
          h + "-camera",
          source,
          source === "wide",
        ],
      );
  }
}

export async function reconcileMaintenance(
  sql: SQL,
  habitat: string,
  now: number,
) {
  const [p] = await sql(
    `select p.*, coalesce(h.manual,false) or exists(select 1 from fleet_blocked b where b.habitat_id=p.habitat) or exists(select 1 from care_schedule t where t.pet=p.id and t.state='in_progress' and t.kind='cleaning') as held
    from pets p left join habitats h on h.id=p.habitat where p.habitat=$1 for update of p`,
    [habitat],
  );
  if (!p || p.maintenance === p.held) return false;
  await sql("update pets set maintenance=$1 where id=$2", [p.held, p.id]);
  if (p.held) {
    await sql("delete from watch_tickets where pet=$1", [p.id]);
    await endPlay(sql, p, "PET_UNAVAILABLE", now);
  }
  return true;
}

export async function bumpGateway(sql: SQL, habitat: string) {
  await sql("update gateways set version=version+1 where habitat_id=$1", [
    habitat,
  ]);
}

export async function fleetSnapshot(sql: SQL, gateway: string, now: number) {
  const g = await one(
    sql,
    `select g.id,g.version,g.offline_hours,g.site_id,g.habitat_id,p.species,h.manual,exists(select 1 from fleet_blocked fb where fb.gateway_id=g.id) as stopped,p.id pet,p.health,p.maintenance,p.stream_paused,p.fault,p.policy,
     coalesce(b.remaining_g,1000) remaining_g,coalesce(b.capacity_g,1000) capacity_g,
     coalesce((select max(r.completed_ms) from hopper_refills r where r.pet=p.id),0)::float8 refill_ms
     from gateways g join habitats h on h.id=g.habitat_id left join pets p on p.habitat=h.id left join hoppers b on b.pet=p.id where g.id=$1`,
    [gateway],
  );
  const devices = await sql(
    "select id,type,capabilities from devices where gateway_id=$1 order by id",
    [gateway],
  );
  const streams = await sql(
    "select id,device_id,source,enabled,is_default from streams where habitat_id=$1 order by id",
    [g.habitat_id],
  );
  const feeder = devices.find((d) => d.capabilities.includes("feed.dispense"));
  // A protected gateway never goes back to the legacy protocol when its
  // tank becomes empty or is detached. No live calibration means observe only.
  const [guard] = await sql(
    `select a.id,a.kind,a.device_id,a.device_revision,a.tank,a.revision,
    a.species,a.stage,a.quantity,a.binding_id,a.zone_id,a.menu,a.approved_ms::float8,a.valid_until_ms::float8
    from aquatic_guarded ar left join aquatic_current a on a.habitat_id=ar.habitat_id
    where ar.habitat_id=$1`,
    [g.habitat_id],
  );
  const aquatic = !guard
    ? g.pet && !["turtle", "rabbit", "dog"].includes(g.species)
      ? { kind: "observe" }
      : undefined
    : guard.kind === "turtle" && guard.id
      ? {
          ...guard,
          menu: guard.menu.map((m: Row) => ({ time: m.time, grams: m.grams })),
        }
      : { kind: guard.kind === "fish" ? "fish" : "observe" };
  const locked = g.stopped || (await environmentLocked(sql, g.habitat_id));
  const base = {
    site_id: g.site_id,
    gateway_id: gateway,
    version: g.version,
    issued_ms: now,
    expires_ms: now + g.offline_hours * 3600000,
  };
  // allow_meal controls public witnessing only. Daily care remains independent.
  const meals =
    feeder &&
    (!aquatic || aquatic.kind === "turtle") &&
    g.pet &&
    !locked &&
    !g.stream_paused &&
    g.health === "active" &&
    !g.policy?.onboarding_hold &&
    !g.maintenance &&
    !g.manual
      ? await sql(
          `select s.id,s.day,s.pet,s.grams,s.due_ms::float8 as due_ms,$4::text as device_id,coalesce(m.preparation,'automatic') preparation
    from slots s join feeding_slot_access a on a.id=s.id and a.can_dispatch
    left join meal_preparations m on m.slot=s.id where s.pet=$1 and s.kind='meal' and not s.retired and s.due_ms>=$6 and s.due_ms<$3
    and not exists(select 1 from jobs j where j.slot=s.id and j.state in ('served','manual','refunded'))
    and not exists(select 1 from fleet_incident_targets t join fleet_incidents i on i.id=t.incident
      where t.gateway_id=$5 and s.due_ms between i.opened_ms and coalesce(t.released_ms,i.closed_ms,$2))
    order by s.due_ms`,
          [
            g.pet,
            now,
            base.expires_ms,
            feeder.id,
            gateway,
            aquatic ? now - 1800000 + 1 : now,
          ],
        )
      : [];
  const { quiet_start: a = 0, quiet_end: b = 0 } = g.policy ?? {};
  const eligible: Row[] = meals
    .filter((meal) => {
      const hour = new Date(meal.due_ms).getUTCHours();
      return (
        meal.preparation !== "automatic" ||
        a === b ||
        !(a < b ? hour >= a && hour < b : hour >= a || hour < b)
      );
    })
    .map(({ grams, ...meal }) => (grams == null ? meal : { ...meal, grams }));
  const prefix = "gh/" + g.site_id + "/" + g.id;
  return {
    config: {
      ...base,
      topic: prefix + "/config",
      ...(aquatic ? { aquatic } : {}),
      habitat_id: g.habitat_id,
      pet: g.pet,
      maintenance: !!(
        locked ||
        g.manual ||
        g.maintenance ||
        (g.pet && g.health !== "active")
      ),
      devices,
      streams,
    },
    plan: { ...base, topic: prefix + "/schedule", meals: eligible },
    fault: g.fault ?? "none",
    remaining_g: g.remaining_g,
    capacity_g: g.capacity_g,
    refill_ms: g.refill_ms,
  };
}
export type FleetSnapshot = Awaited<ReturnType<typeof fleetSnapshot>>;
export type FleetTransport = (
  snapshot: FleetSnapshot,
  command?: Row,
) => Promise<Row[]>;
