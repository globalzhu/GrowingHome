import type { Op } from "../../packages/contracts/registry";
import type {
  EquipmentSnapshot as View,
  EquipmentChange as Change,
} from "../../packages/contracts/equipment";
import { day, deny, one, sha, uuid, type Context } from "./base";
import type { Row, SQL } from "./db";
import { assertAquaticChange } from "./aquatic-care";
type Asset = View["assets"][number];
type Order = View["orders"][number];
function check(test: unknown, code: string): asserts test {
  if (!test) deny(409, "EQUIPMENT_" + code);
}
const active = (a: Asset) => !["retired", "returned"].includes(a.state);
const sum = (rows: number[]) => rows.reduce((a, b) => a + b, 0);
const norm = (v: string) => v.trim().toLowerCase();
const safeReadings = new Set([
  "temperature_c",
  "humidity_percent",
  "leak",
  "low_water",
  "interlock",
  "grams",
  "battery_percent",
  "water_level",
  "flow",
  "temperature",
  "humidity",
  "online",
  "stock_g",
  "voltage",
  "water_a_c",
  "water_b_c",
  "uv",
  "basking_c",
]);
function hydrateAsset(
  a: Asset,
  device: Row | undefined,
  now: number,
  today: string,
): Asset {
  const d = device && device.gateway_id === a.gateway_id ? device : undefined;
  const linked = d && active(a) && a.state !== "disabled";
  const last = linked ? d.last_seen_ms : null;
  const readings =
    linked && last != null
      ? Object.fromEntries(
          Object.entries(d.readings ?? {}).filter(
            (entry): entry is [string, number | boolean] =>
              safeReadings.has(entry[0]) &&
              (typeof entry[1] === "number" || typeof entry[1] === "boolean"),
          ),
        )
      : null;
  return {
    ...a,
    maintenance_due_now:
      active(a) &&
      (a.state === "maintenance" ||
        [a.maintenance_due, a.calibration_due].some((v) => v && v <= today)),
    online: linked
      ? !!d.online && last != null && last >= now - 30000 && last <= now + 2000
      : null,
    last_seen_ms: last,
    readings,
  };
}

export async function kitInventory(
  c: Context,
  assetIDs: string[],
  orderIDs: string[],
) {
  const rows = await c.sql(
    `select a.data,d.id,d.gateway_id,d.online,d.last_seen_ms::float8,d.readings
     from equipment_assets a left join devices d on d.id=a.data->>'device_id' and d.gateway_id=a.data->>'gateway_id'
     where a.id=any($1::text[]) or (a.data->>'order_id')=any($2::text[]) order by a.id`,
    [assetIDs, orderIDs],
  );
  const today = day(c.now);
  const assets = rows.map((r) =>
    hydrateAsset(r.data, r.id ? r : undefined, c.now, today),
  );
  const orders: Order[] = orderIDs.length
    ? (
        await c.sql(
          "select data from equipment_orders where id=any($1::text[]) order by id",
          [orderIDs],
        )
      ).map((r) => r.data)
    : [];
  return { assets, orders };
}
async function read(c: Context) {
  const { sql, now } = c,
    today = day(now);
  const habitats = await sql(
    `select h.id,h.name,s.name site,z.name zone,p.id pet_id,p.name pet
    from habitats h join zones z on z.id=h.zone_id join sites s on s.id=z.site_id
    left join pets p on p.habitat=h.id and p.health<>'departed' and $1::boolean
    order by s.name,z.name,h.name,h.id`,
    [c.staff?.actor === "admin"],
  );
  const tanks = await sql(
    "select id,name,habitat_id,mode from aquatic_tanks order by mode,name",
  );
  const gateways = await sql(
    "select id,name,habitat_id from gateways order by name",
  );
  const devices = await sql(
    "select id,name,gateway_id,habitat_id,online,last_seen_ms::float8,readings from devices order by name",
  );
  const byId = new Map(devices.map((d) => [d.id, d]));
  const assets: Asset[] = (
    await sql("select data from equipment_assets order by id")
  ).map(({ data: a }) => hydrateAsset(a, byId.get(a.device_id), now, today));
  const orders: Order[] = (
    await sql(
      "select data from equipment_orders order by data->>'ordered_day' desc,id",
    )
  ).map((r) => r.data);
  const plans = (
    await sql("select revision,data from equipment_plans order by id")
  ).map(({ revision, data: p }) => {
    const a = assets.filter((x) => x.plan_id === p.id);
    const in_transit =
      a.filter((x) => active(x) && x.inventory?.in_stock === false).length +
      sum(orders.filter((o) => o.plan_id === p.id).map((o) => o.in_transit));
    return {
      ...p,
      revision,
      registered: a.filter((x) => active(x) && x.inventory?.in_stock !== false)
        .length,
      in_transit,
      paid_minor: sum(a.map((x) => (x.paid_minor ?? 0) - x.refund_minor)),
      maintenance_due: a.filter((x) => x.maintenance_due_now).length,
      gap: p.deferred
        ? 0
        : p.on_hand == null
          ? null
          : Math.max(0, p.planned - p.on_hand - in_transit),
    };
  });
  const history =
    c.query.view === "kit-management"
      ? []
      : await sql(
          "select id,plan_id,actor,at_ms::float8,kind,reason,revision,data,asset_ids from equipment_history order by at_ms desc,revision desc,id",
        );
  return {
    plans,
    history,
    orders,
    assets,
    habitats,
    tanks,
    gateways,
    devices: devices.map(({ id, name, gateway_id, habitat_id }) => ({
      id,
      name,
      gateway_id,
      habitat_id,
    })),
    summary: {
      pending: plans.filter((p) => !p.deferred && p.on_hand == null).length,
      deferred: plans.filter((p) => p.deferred).length,
      ...Object.fromEntries(
        [
          "paid_minor",
          "gap",
          "in_transit",
          "maintenance_due",
          "registered",
        ].map((k) => [k, sum(plans.map((p) => p[k] ?? 0))]),
      ),
    },
  };
}
// The physical inventory never grants an execution right. A changed binding
// must invalidate both locations, including a formerly offline authorization.
async function invalidate(sql: SQL, assets: Asset[], now: number) {
  const ids = [
    ...new Set(
      assets
        .flatMap((a) => [a.tank_id, a.gateway_id, a.device_id])
        .filter(Boolean),
    ),
  ];
  if (!ids.length) return;
  const rows = await sql(
    `select habitat_id from aquatic_tanks where id=any($1::text[]) union select habitat_id from gateways where id=any($1::text[]) union select habitat_id from devices where id=any($1::text[])`,
    [ids],
  );
  const rooms = rows
    .map((r) => r.habitat_id)
    .filter(Boolean)
    .sort();
  await assertAquaticChange(sql, rooms, now);
  for (const room of rooms)
    await sql("select gh_invalidate_aquatic($1,'equipment-changed',$2)", [
      room,
      now,
    ]);
}
async function change(c: Context, b: Change) {
  const { sql, now } = c,
    today = day(now),
    actor = c.staff!.actor;
  const fingerprint = sha(JSON.stringify([actor, b]));
  const [previous] = await sql(
    "select fingerprint,id,asset_ids from equipment_history where request_id=$1",
    [b.request_id],
  );
  if (previous) {
    if (previous.fingerprint !== fingerprint) deny(409, "IDEMPOTENCY_CONFLICT");
    return { id: previous.id, asset_ids: previous.asset_ids };
  }
  const { data: p, revision } = await one(
    sql,
    "select data,revision from equipment_plans where id=$1 for update",
    [b.plan_id],
  );
  check(revision === b.revision, "STALE");
  const orders: Order[] = (
    await sql("select data from equipment_orders where plan_id=$1 for update", [
      b.plan_id,
    ])
  ).map((r) => r.data);
  const inbound = sum(orders.map((o) => o.in_transit));
  const owned: Asset[] = (
    await sql("select data from equipment_assets where plan_id=$1 for update", [
      b.plan_id,
    ])
  ).map((r) => r.data);
  const waiting = owned.filter(
    (x) => active(x) && x.inventory?.in_stock === false,
  ).length;
  const quantity = owned.filter(active).length - waiting;
  const id = uuid(),
    asset_ids: string[] = [];
  const add = async (
    v: { model: string; serial?: string; warranty_until?: string },
    order: Order | null,
    paid: number | null,
    purchased: string | null,
    received: string | null,
  ) => {
    check(
      !v.warranty_until || !purchased || v.warranty_until >= purchased,
      "DATE",
    );
    if (v.serial)
      check(
        !(
          await sql(
            "select 1 from equipment_assets where lower(data->>'serial')=lower($1)",
            [v.serial],
          )
        ).length,
        "DUPLICATE",
      );
    const asset =
      p.id + "-" + String(owned.length + asset_ids.length + 1).padStart(4, "0");
    const data = {
      id: asset,
      plan_id: p.id,
      order_id: order?.id ?? null,
      model: v.model,
      serial: v.serial ?? null,
      warranty_until: v.warranty_until ?? null,
      purchased_day: purchased,
      received_day: received,
      paid_minor: paid,
      refund_minor: 0,
      state: "received",
      location: null,
      tank_id: null,
      gateway_id: null,
      device_id: null,
      calibration_due: null,
      maintenance_due: null,
      reference: null,
    };
    await sql("insert into equipment_assets values($1,$2,$3)", [
      asset,
      p.id,
      JSON.stringify(data),
    ]);
    asset_ids.push(asset);
  };
  if (b.kind === "plan") {
    check(!b.deferred || (!inbound && !waiting), "ORDER");
    check(b.deferred ? b.planned === 0 : !p.deferred || b.planned > 0, "COUNT");
    check(
      b.on_hand == null
        ? quantity === 0 && !inbound && !waiting
        : b.on_hand >= quantity,
      "COUNT",
    );
    Object.assign(p, {
      planned: b.planned,
      on_hand: b.on_hand,
      deferred: b.deferred,
      zone: b.zone,
      notes: b.notes,
    });
  } else if (b.kind === "order") {
    check(!p.deferred, "DEFERRED");
    check(p.on_hand !== null, "UNKNOWN");
    check(b.quantity <= p.planned - p.on_hand - inbound - waiting, "COUNT");
    check(b.ordered_day <= today, "DATE");
    check(
      !orders.some((o) => norm(o.reference) === norm(b.reference)),
      "DUPLICATE",
    );
    const order: Order = {
      id,
      plan_id: p.id,
      quantity: b.quantity,
      ordered_day: b.ordered_day,
      estimated_minor: b.estimated_minor,
      reference: b.reference,
      received: 0,
      cancelled: 0,
      in_transit: b.quantity,
      paid_minor: 0,
    };
    await sql("insert into equipment_orders values($1,$2,$3)", [
      id,
      p.id,
      JSON.stringify(order),
    ]);
  } else if (b.kind === "receive" || b.kind === "cancel") {
    const o = orders.find((x) => x.id === b.order_id);
    check(o && o.in_transit, "ORDER");
    if (b.kind === "cancel") {
      o.cancelled += o.in_transit;
      o.in_transit = 0;
    } else {
      if (b.corrected_reference) {
        check(
          !orders.some(
            (x) =>
              x.id !== o.id &&
              norm(x.reference) === norm(b.corrected_reference!),
          ),
          "DUPLICATE",
        );
        o.reference = b.corrected_reference;
      }
      const n = b.items.length;
      check(!p.deferred && p.on_hand != null, "DEFERRED");
      check(n <= o.in_transit, "COUNT");
      check(b.received_day <= today && b.received_day >= o.ordered_day, "DATE");
      for (const [i, v] of b.items.entries())
        await add(
          v,
          o,
          Math.floor(b.paid_minor / n) + (i < b.paid_minor % n ? 1 : 0),
          o.ordered_day,
          b.received_day,
        );
      p.on_hand += n;
      o.received += n;
      o.in_transit -= n;
      o.paid_minor += b.paid_minor;
    }
    await sql("update equipment_orders set data=$2 where id=$1", [
      o.id,
      JSON.stringify(o),
    ]);
  } else if (b.kind === "register") {
    check(p.on_hand != null, "UNKNOWN");
    check(p.on_hand > quantity, "COUNT");
    check(!b.purchased_day || b.purchased_day <= today, "DATE");
    check(!p.deferred || !b.paid_minor, "DEFERRED");
    await add(b, null, b.paid_minor ?? null, b.purchased_day ?? null, null);
  } else {
    const a = owned.find((x) => x.id === b.asset_id);
    check(a && active(a), "STATE");
    asset_ids.push(a.id);
    const initial = { ...a };
    const stocked = a.inventory?.in_stock !== false;
    check(stocked || b.kind === "inventory", "STATE");
    if (b.kind === "inventory") {
      const next = b.inventory.in_stock ?? stocked;
      if (!next)
        check(
          a.state === "received" &&
            !a.inventory?.start_day &&
            !b.inventory.start_day &&
            b.inventory.condition === "unchecked" &&
            !p.deferred,
          "STATE",
        );
      if (next !== stocked) {
        check(p.on_hand != null && (next || p.on_hand > 0), "COUNT");
        p.on_hand += next ? 1 : -1;
        a.received_day = next ? today : null;
      }
      const start = b.inventory.start_day;
      check(
        !start ||
          (start <= today &&
            (!a.received_day || start >= a.received_day) &&
            (!a.purchased_day || start >= a.purchased_day)),
        "DATE",
      );
      // A condition check cannot grant or restore control permissions.
      if (
        b.inventory.condition === "fault" &&
        ["installed", "accepted"].includes(a.state)
      ) {
        a.state = "maintenance";
        a.reference = null;
        a.calibration_due = null;
      }
      a.inventory = { ...b.inventory, in_stock: next };
    } else if (b.kind === "install") {
      check(a.inventory?.condition !== "fault", "STATE");
      const t = b.tank_id
        ? (await sql("select * from aquatic_tanks where id=$1", [b.tank_id]))[0]
        : null;
      const d = b.device_id
        ? (
            await sql("select gateway_id,habitat_id from devices where id=$1", [
              b.device_id,
            ])
          )[0]
        : null;
      const gateway = b.gateway_id ?? d?.gateway_id;
      const g = gateway
        ? (
            await sql("select habitat_id from gateways where id=$1", [gateway])
          )[0]
        : null;
      check(
        (!b.tank_id || t) &&
          (!b.device_id || d) &&
          (!gateway || g) &&
          (!d || gateway === d.gateway_id) &&
          (!t || !g || t.habitat_id === g.habitat_id) &&
          (!d || d.habitat_id === g?.habitat_id),
        "BINDING",
      );
      if (d)
        check(
          !(
            await sql(
              "select 1 from equipment_assets where id<>$1 and data->>'device_id'=$2 and data->>'state' not in ('retired','returned','disabled')",
              [a.id, b.device_id],
            )
          ).length,
          "DUPLICATE",
        );
      Object.assign(a, {
        state: "installed",
        location: b.location,
        tank_id: b.tank_id ?? null,
        device_id: b.device_id ?? null,
        gateway_id: gateway ?? null,
        reference: null,
        calibration_due: null,
        maintenance_due: null,
      });
    } else if (b.kind === "calibrate") {
      check(a.inventory?.condition !== "fault", "STATE");
      check(
        ["installed", "maintenance", "accepted"].includes(a.state),
        "STATE",
      );
      check(b.due_day > today, "DATE");
      a.state = "accepted";
      a.reference = b.reference;
      a.calibration_due = b.due_day;
      a.maintenance_due = null;
    } else if (b.kind === "maintain") {
      check(
        ["installed", "maintenance", "accepted"].includes(a.state),
        "STATE",
      );
      a.state = b.fault ? "maintenance" : "installed";
      if (a.inventory) a.inventory.condition = b.fault ? "fault" : "unchecked";
      a.maintenance_due = b.due_day ?? null;
      a.reference = null;
      a.calibration_due = null;
    } else if (b.kind === "disable") {
      check(a.state !== "disabled", "STATE");
      a.state = "disabled";
    } else {
      check(p.on_hand > 0, "COUNT");
      if (b.kind === "return") {
        check(a.paid_minor != null && b.refund_minor <= a.paid_minor, "AMOUNT");
        a.refund_minor = b.refund_minor;
        a.state = "returned";
      } else a.state = "retired";
      p.on_hand--;
    }
    if (
      (b.kind !== "inventory" || b.inventory.condition === "fault") &&
      (b.kind !== "calibrate" || initial.state === "accepted")
    )
      await invalidate(
        sql,
        initial.state === "disabled" ? [a] : [initial, a],
        now,
      );
    await sql("update equipment_assets set data=$2 where id=$1", [
      a.id,
      JSON.stringify(a),
    ]);
  }
  await sql(
    "update equipment_plans set data=$2,revision=revision+1 where id=$1",
    [p.id, JSON.stringify(p)],
  );
  await sql(
    "insert into equipment_history values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [
      id,
      p.id,
      revision + 1,
      actor,
      now,
      b.kind,
      b.reason,
      b.request_id,
      fingerprint,
      JSON.stringify(b),
      JSON.stringify(asset_ids),
    ],
  );
  return { id, asset_ids };
}
export async function equipment(op: Op, c: Context) {
  if (op === "equipmentDesk") return read(c);
  if (op === "equipmentChange") return change(c, c.body);
}
