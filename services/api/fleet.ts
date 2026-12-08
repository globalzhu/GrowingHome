import { checkAquaticAsset } from "./aquatic-care";
import { endPlay } from "./play";
import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, ok, one } from "./base";
import type { Row, SQL } from "./db";
import { bumpGateway, capabilities, reconcileMaintenance } from "./fleet-data";
import { fleetHealth } from "./fleet-alerts";
import { probe } from "../worker/fleet";

const entities = {
  site: {
    table: "sites",
    fields: ["region", "timezone"],
    parent: "",
    children: "select id from zones where site_id=$1",
  },
  zone: {
    table: "zones",
    fields: ["site_id", "species_group"],
    parent: "site_id",
    children: "select id from habitats where zone_id=$1",
  },
  habitat: {
    table: "habitats",
    fields: ["zone_id", "kind"],
    parent: "zone_id",
    children:
      "select id from pets where habitat=$1 union all select id from gateways where habitat_id=$1",
  },
  gateway: {
    table: "gateways",
    fields: ["habitat_id", "site_id"],
    parent: "habitat_id",
    children: "select id from devices where gateway_id=$1",
  },
  device: {
    table: "devices",
    fields: ["gateway_id", "habitat_id", "type", "capabilities"],
    parent: "gateway_id",
    children: "select id from streams where device_id=$1",
  },
  stream: {
    table: "streams",
    fields: ["device_id", "habitat_id", "source", "enabled", "is_default"],
    parent: "device_id",
    children: "",
  },
} as const;

async function desk({ sql, now, staff, env }: Context) {
  const transport = !env.fleet
    ? "disconnected"
    : env.local
      ? "simulation"
      : "field";
  // Only expose the active link. A retired or replaced unit belongs to its
  // historical record, never to the new occupant's maintenance list.
  const links =
    staff?.actor === "admin"
      ? await sql(
          `
    select a.id, d.id device_id, coalesce(d.habitat_id,g.habitat_id,t.habitat_id) habitat_id,
      (a.data->>'state'='maintenance' or a.data->>'maintenance_due'<=$1 or a.data->>'calibration_due'<=$1) is_due
    from equipment_assets a
    left join gateways g on g.id=a.data->>'gateway_id'
    left join devices d on d.id=a.data->>'device_id' and d.gateway_id=g.id
    left join aquatic_tanks t on t.id=a.data->>'tank_id'
    where a.data->>'state' in ('installed','accepted','maintenance')
      and (a.data->>'device_id' is null or d.id is not null)
      and (a.data->>'gateway_id' is null or g.id is not null)
      and (a.data->>'tank_id' is null or t.id is not null and (g.id is null or t.habitat_id=g.habitat_id))
  `,
          [new Date(now).toISOString().slice(0, 10)],
        )
      : [];

  const health = await fleetHealth(sql, now);
  const homes =
    await sql(`select h.*,p.name pet,p.id pet_id,p.species pet_species,p.health,exists(select 1 from care_schedule t where t.pet=p.id and t.kind='cleaning' and t.state='in_progress') cleaning
    from habitats h left join pets p on p.habitat=h.id order by h.id`);
  const commands =
    await sql(`select * from (select id,device_id,capability,status,created_ms::float8,ack_ms::float8,result,source,
    row_number() over(partition by device_id order by created_ms desc,id) pos from device_commands) t where pos<=5 order by device_id,pos`);
  const gateways = await sql(
    "select id,name,revision,site_id,habitat_id,version,ack_version,last_seen_ms::float8,online from gateways order by id",
  );
  const devices = await sql(
    "select id,name,revision,gateway_id,habitat_id,type,capabilities,last_seen_ms::float8,online,readings from devices order by id",
  );
  const streams = await sql("select * from streams order by id");
  const live = (row: Row) =>
    !!row.online &&
    row.last_seen_ms != null &&
    now - row.last_seen_ms <
      health[row.habitat_id].rules.offline_seconds * 1000;
  for (const g of gateways) g.online = live(g);
  for (const d of devices) {
    d.online = live(d) && !!gateways.find((g) => g.id === d.gateway_id)?.online;
    const asset = links.find((a) => a.device_id === d.id);
    if (asset)
      Object.assign(d, { asset_id: asset.id, asset_due: !!asset.is_due });
    d.commands = commands
      .filter((c) => c.device_id === d.id)
      .map(({ pos, device_id, ...cmd }) => cmd);
  }
  for (const s of streams)
    s.online =
      s.enabled &&
      s.online &&
      !!devices.find((d) => d.id === s.device_id)?.online;
  const rows = (entity: string, data: Row[]) =>
    data.map((r) => ({ entity, ...r }));
  return {
    items: [
      ...rows("site", await sql("select * from sites order by id")),
      ...rows("zone", await sql("select * from zones order by id")),
      ...rows(
        "habitat",
        homes.map((h) => ({
          ...h,
          ...health[h.id],
          transport,
          ...(staff?.actor === "admin"
            ? { asset_count: links.filter((a) => a.habitat_id === h.id).length }
            : {}),
        })),
      ),
      ...rows("gateway", gateways),
      ...rows("device", devices),
      ...rows("stream", streams),
    ],
  };
}

async function change(c: Context, remove: boolean) {
  const { sql, body, now } = c;
  const b = { ...body };
  const { table, fields, parent, children } =
    entities[b.entity as keyof typeof entities];
  const [old] = await sql(
    "select * from " + table + " where id=$1 for update",
    [b.id],
  );
  if ((old?.revision ?? 0) !== b.revision || (remove && !old))
    deny(409, "FLEET_CHANGED");
  if (old && (b.entity === "device" || b.entity === "gateway"))
    await checkAquaticAsset(sql, old.habitat_id, now);
  if (
    !old &&
    (
      await sql("select 1 from retired_fleet_ids where entity=$1 and id=$2", [
        b.entity,
        b.id,
      ])
    ).length
  )
    deny(409, "FLEET_RETIRED");
  if (
    old &&
    b.entity === "device" &&
    (remove || !b.capabilities.includes("env.read")) &&
    (
      await sql(
        "select 1 from environment_locks where device_id=$1 and (leak or low_water or interlock)",
        [b.id],
      )
    ).length
  )
    deny(409, "FLEET_IN_USE");
  if (b.entity === "gateway" && (remove || !old)) {
    const room = old?.habitat_id ?? b.habitat_id;
    if (
      (
        await sql(
          `select 1 from habitats h where h.id=$1 and (
      exists(select 1 from fleet_blocked fb where fb.habitat_id=h.id) or
      exists(select 1 from fleet_incidents i where i.closed_ms is null and i.scope='zone' and i.target=h.zone_id) or
      exists(select 1 from fleet_rollout_targets t join fleet_rollouts r on r.id=t.rollout where r.state in ('observing','ready') and t.zone_id=h.zone_id))`,
          [room],
        )
      ).length
    )
      deny(409, "FLEET_PROTECTED");
  }
  if (remove) {
    if (children && (await sql(children, [b.id])).length)
      deny(409, "FLEET_IN_USE");
    if (b.entity === "habitat" && old.manual) deny(409, "FLEET_IN_USE");
    if (
      b.entity === "device" &&
      old.type === "feeder" &&
      (
        await sql(
          "select 1 from pets where habitat=$1 and health<>'departed'",
          [old.habitat_id],
        )
      ).length
    )
      deny(409, "FLEET_IN_USE");
    await sql("delete from " + table + " where id=$1", [b.id]);
    await sql(
      "insert into retired_fleet_ids(entity,id,retired_ms) values($1,$2,$3)",
      [b.entity, b.id, now],
    );
  } else {
    if (parent && old && old[parent] !== b[parent]) deny(409, "FLEET_PARENT");
    if (parent) {
      const relation = {
        site_id: "sites",
        zone_id: "zones",
        habitat_id: "habitats",
        gateway_id: "gateways",
        device_id: "devices",
      }[parent];
      const [owner] = await sql("select * from " + relation + " where id=$1", [
        b[parent],
      ]);
      if (!owner) deny(409, "FLEET_PARENT");
      if (b.entity === "gateway") {
        b.site_id = (
          await one(sql, "select site_id from zones where id=$1", [
            owner.zone_id,
          ])
        ).site_id;
        if (
          (
            await sql("select 1 from gateways where habitat_id=$1 and id<>$2", [
              b.habitat_id,
              b.id,
            ])
          ).length
        )
          deny(409, "FLEET_CONFLICT");
      } else if (b.entity === "device" || b.entity === "stream") {
        b.habitat_id = owner.habitat_id;
        if (!old && b.entity === "device")
          await checkAquaticAsset(sql, b.habitat_id, now);
        if (b.entity === "stream" && owner.type !== "camera")
          deny(409, "FLEET_PARENT");
      }
    }
    // Renaming a room must not silently reclassify an assigned resident.
    // Preserve legacy labels on ordinary edits and allow correcting a label
    // only when it agrees with the resident already in the room.
    if (
      b.entity === "habitat" &&
      old &&
      old.kind !== b.kind &&
      (
        await sql("select 1 from pets where habitat=$1 and species<>$2", [
          b.id,
          b.kind,
        ])
      ).length
    )
      deny(409, "FLEET_IN_USE");
    if (b.entity === "site") {
      try {
        new Intl.DateTimeFormat("en", { timeZone: b.timezone });
      } catch {
        deny(422, "FLEET_ZONE");
      }
    }
    if (b.entity === "device") {
      if (
        (old && old.type !== b.type) ||
        new Set(b.capabilities).size !== b.capabilities.length ||
        !b.capabilities.every((k: string) => capabilities[b.type].includes(k))
      )
        deny(422, "FLEET_CAPABILITY");
      const others = await sql(
        "select capabilities from devices where gateway_id=$1 and id<>$2",
        [b.gateway_id, b.id],
      );
      if (
        others.some((d) =>
          d.capabilities.some((k: string) => b.capabilities.includes(k)),
        )
      )
        deny(409, "FLEET_CAPABILITY");
      if (
        old &&
        old.type === "feeder" &&
        old.capabilities.some((k: string) => !b.capabilities.includes(k)) &&
        (
          await sql(
            "select 1 from pets where habitat=$1 and health<>'departed'",
            [old.habitat_id],
          )
        ).length
      )
        deny(409, "FLEET_IN_USE");
      b.capabilities = JSON.stringify(b.capabilities.sort());
    }
    if (b.entity === "stream") {
      if (
        (b.is_default && !b.enabled) ||
        (
          await sql(
            "select id from streams where habitat_id=$1 and source=$2 and id<>$3",
            [b.habitat_id, b.source, b.id],
          )
        ).length
      )
        deny(409, "FLEET_STREAM");
      if (b.is_default)
        await sql(
          "update streams set is_default=false,revision=revision+1 where habitat_id=$1 and is_default and id<>$2",
          [b.habitat_id, b.id],
        );
    }
    // Column and table identifiers only come from the static schema above.
    const names = ["name", ...fields],
      args = [b.id, ...names.map((k) => b[k])];
    if (old)
      await sql(
        "update " +
          table +
          " set revision=revision+1," +
          names.map((col, i) => col + "=$" + (i + 2)).join(",") +
          " where id=$1",
        args,
      );
    else
      await sql(
        "insert into " +
          table +
          "(id," +
          names.join(",") +
          ") values(" +
          args.map((_, i) => "$" + (i + 1)).join(",") +
          ")",
        args,
      );
  }
  const habitat = old?.habitat_id ?? b.habitat_id;
  if (habitat && b.entity !== "gateway") await bumpGateway(sql, habitat);
  if (b.entity === "stream") {
    // If the current default was disabled or deleted, use a remaining enabled camera.
    await sql(
      `update streams set is_default=true,revision=revision+1 where id=(select id from streams where habitat_id=$1 and enabled order by id limit 1)
      and not exists(select 1 from streams where habitat_id=$1 and is_default)`,
      [habitat],
    );
    const [resident] = await sql(
      `update pets set stream_paused=not exists(select 1 from streams where habitat_id=$1 and enabled)
      where habitat=$1 returning *`,
      [habitat],
    );
    if (resident?.stream_paused) {
      await sql("delete from watch_tickets where pet=$1", [resident.id]);
      await endPlay(sql, resident, "STREAM_OFFLINE", now);
    }
  }
  return ok;
}

export async function fleet(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    body: b,
  } = c;
  switch (op) {
    case "fleetDesk":
      return desk(c);
    case "saveFleet":
    case "removeFleet":
      return change(c, op === "removeFleet");
    case "fleetProbe":
      return probe(c);
    case "fleetMaintenance": {
      const room = await one(
        sql,
        "select * from habitats where id=$1 for update",
        [id],
      );
      if (room.revision !== b.revision) deny(409, "FLEET_CHANGED");
      if (room.manual !== b.enabled) {
        await sql(
          "update habitats set manual=$1,revision=revision+1 where id=$2",
          [b.enabled, id],
        );
        const changed = await reconcileMaintenance(sql, id, now);
        // Empty homes and homes already held by cleaning need a new revision too.
        if (!changed) await bumpGateway(sql, id);
      }
      return ok;
    }
  }
}
