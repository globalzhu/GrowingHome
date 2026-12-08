import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { garden } from "./companion-fixture";
import { database } from "../services/api/db";
import { initializeEquipment } from "../services/api/equipment-seed";
import { equipment } from "../services/api/equipment";
import { uuid, day, DAY, type Context } from "../services/api/base";
import type { EquipmentSnapshot } from "../packages/contracts/equipment";
test("43 plans initialize once without manufacturing assets or replacing stock, deferrals or history on restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-equipment-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "db");
  for (let i = 0; i < 2; i++) {
    const db = await database(path);
    try {
      await db.tx(async (sql) => {
        await initializeEquipment(sql);
        assert.deepEqual(
          (await sql("select count(*)::int n from equipment_plans"))[0],
          { n: 43 },
        );
        assert.deepEqual(await sql("select * from equipment_assets"), []);
        if (!i)
          await equipment("equipmentChange", {
            sql,
            staff: { actor: "admin" },
            now: 1770000000000,
            body: {
              request_id: uuid(),
              plan_id: "GH-007",
              revision: 0,
              kind: "plan",
              reason: "现场核对",
              planned: 0,
              on_hand: 2,
              zone: "龟缸",
              deferred: "safety",
              notes: "保留暂缓，已在库两件",
            },
          } as unknown as Context);
        const [p] = await sql(
          "select * from equipment_plans where id='GH-007'",
        );
        assert.equal(p.data.notes, "保留暂缓，已在库两件");
        assert.equal(p.data.on_hand, 2);
        assert.equal(p.revision, 1);
        assert.equal((await sql("select * from equipment_history")).length, 1);
      });
    } finally {
      await db.close();
    }
  }
});
test("equipment desk independently enforces staff scope, counts, partial receipts, lifecycle, revocation, expiry and refunds", async (t) => {
  const g = await garden(t);
  const { api, staff, rows } = g;
  for (const r of ["admin", "finance", "keeper"]) await staff(r);
  const read = async (who = "admin") =>
    (await api(who, "equipmentDesk")) as EquipmentSnapshot;
  const plan = async (id: string) =>
    (await read()).plans.find((p) => p.id === id)!;
  const data = await read();
  assert.equal(data.plans.length, 43);
  assert.deepEqual(data.summary, {
    pending: 20,
    deferred: 18,
    gap: 0,
    in_transit: 0,
    paid_minor: 0,
    maintenance_due: 0,
    registered: 0,
  });
  for (const [kind, n] of [
    ["fish", 9],
    ["safety", 7],
    ["later", 2],
  ] as const)
    assert.equal(data.plans.filter((p) => p.deferred === kind).length, n);
  assert.equal(data.plans.filter((p) => p.on_hand === 1).length, 5);
  assert.equal(data.assets.length, 0);
  assert.equal(data.habitats?.find((h) => h.id === "pond")?.pet_id, "moss");
  assert.ok(
    (await read("finance")).habitats?.every(
      (h) => h.pet === null && h.pet_id === null,
    ),
  );
  assert.equal((await read("finance")).plans.length, 43);
  await api("keeper", "equipmentDesk", "", {}, 403);
  await api("a", "equipmentDesk", "", {}, 401);
  const draft = (kind: string, extra: object, id = "GH-006", revision = 0) => ({
    kind,
    ...extra,
    request_id: uuid(),
    plan_id: id,
    revision,
    reason: "核对单据",
  });
  const send = (b: object, status = 200, role = "admin") =>
    api(role, "equipmentChange", "", b, status);
  const dated = {
    quantity: 2,
    reference: "receipt-1",
    estimated_minor: 1300,
    ordered_day: day(g.now),
  };
  await send(draft("order", dated), 409);
  await send(draft("order", dated, "GH-007"), 409);
  await send(draft("order", dated, "GH-031"), 409);
  const edit = draft("plan", {
    on_hand: 0,
    planned: 3,
    deferred: null,
    notes: "盘点完成",
    zone: "共用",
  });
  await send(edit, 403, "finance");
  await send(edit, 401, "a");
  await send(edit);
  await send({ ...edit, request_id: uuid() }, 409);
  assert.equal((await plan("GH-006")).gap, 3);
  const order = draft("order", { ...dated, quantity: 3 }, "GH-006", 1);
  const [a, b] = await Promise.all([send(order), send(order)]);
  assert.deepEqual(a, b);
  assert.equal((await plan("GH-006")).in_transit, 3);
  assert.equal((await read()).summary.paid_minor, 0);
  await send({ ...order, quantity: 2 }, 409);
  const arrive = {
    order_id: a.id,
    received_day: day(g.now),
    paid_minor: 1201,
    items: [
      { model: "A", serial: "u1" },
      { model: "B", warranty_until: day(g.now + DAY) },
    ],
  };
  await send(
    draft(
      "receive",
      {
        ...arrive,
        items: [
          { model: "A", serial: "X" },
          { model: "B", serial: "x" },
        ],
      },
      "GH-006",
      2,
    ),
    409,
  );
  assert.equal((await read()).assets.length, 0);
  const receive = draft("receive", arrive, "GH-006", 2);
  const {
    asset_ids: [x, y],
  } = await send(receive);
  assert.notEqual(x, y);
  assert.deepEqual((await send(receive)).asset_ids, [x, y]);
  let snap = await read();
  assert.equal(snap.assets[0].paid_minor, 601);
  assert.equal(snap.assets[1].paid_minor, 600);
  assert.equal(snap.summary.paid_minor, 1201);
  assert.equal(snap.summary.in_transit, 1);
  assert.equal(snap.assets[1].online, null);
  const write = async (kind: string, extra: object = {}, status = 200) =>
    send(draft(kind, extra, "GH-006", (await plan("GH-006")).revision), status);
  await write("cancel", { order_id: a.id });
  assert.equal((await plan("GH-006")).gap, 1);
  await write("register", { model: "不能重复入账" }, 409);
  await send(draft("register", { model: "已有机器" }, "GH-001"));
  assert.equal((await plan("GH-001")).on_hand, 1);
  await send(draft("register", { model: "重复" }, "GH-001", 1), 409);
  const next = day(g.now + DAY);
  await write("calibrate", { asset_id: x, due_day: next, reference: "c" }, 409);
  const device = "pond-sensor",
    gw = "gw-pond";
  await rows(
    "update devices set online=true,readings=$1,last_seen_ms=$2 where id=$3",
    [
      JSON.stringify({
        temperature_c: 25,
        secret: "must-remain-private",
        secret_number: 876123,
      }),
      g.now,
      device,
    ],
  );
  const version = async () =>
    Number(
      (await rows("select version from gateways where id=$1", [gw]))[0].version,
    );
  await write(
    "install",
    {
      asset_id: x,
      location: "龟缸",
      device_id: device,
      gateway_id: "gw-orchard",
    },
    409,
  );
  const before = await version();
  await write("install", { asset_id: x, location: "龟缸", device_id: device });
  assert.ok((await version()) > before);
  const lookup = async (id: string) =>
    (await read()).assets.find((a) => a.id === id)!;
  const fleet = async (who = "admin") =>
    (await api(who, "fleetDesk")).items as Array<Record<string, unknown>>;
  const sensor = async (who = "admin") =>
    (await fleet(who)).find((d) => d.entity === "device" && d.id === device)!;
  assert.equal((await sensor()).asset_id, x);
  assert.equal(
    (await fleet()).find((h) => h.entity === "habitat" && h.id === "pond")
      ?.asset_count,
    1,
  );
  assert.equal((await sensor("keeper")).asset_id, undefined);
  const linked = await lookup(x);
  assert.equal(linked.online, true);
  assert.deepEqual(linked.readings, { temperature_c: 25 });
  assert.doesNotMatch(
    JSON.stringify(await read()),
    /must-remain-private|secret_number|876123/,
  );
  await write("calibrate", {
    asset_id: x,
    due_day: next,
    reference: "instrument-1",
  });
  assert.equal((await lookup(x)).state, "accepted");
  assert.equal((await rows("select * from aquatic_authorizations")).length, 0);
  g.advance(DAY);
  await staff("admin");
  assert.equal((await lookup(x)).maintenance_due_now, true);
  await write("maintain", { asset_id: x, fault: true });
  assert.equal((await lookup(x)).state, "maintenance");
  assert.equal((await sensor()).asset_due, true);
  assert.equal((await lookup(x)).calibration_due, null);
  const v = await version();
  await write("install", { asset_id: x, location: "工作台" });
  assert.ok((await version()) > v);
  assert.equal((await lookup(x)).online, null);
  assert.equal((await sensor()).asset_id, undefined);
  await write("disable", { asset_id: x });
  await write("retire", { asset_id: x });
  await write("install", { asset_id: x, location: "架子" }, 409);
  await write("return", { asset_id: y, refund_minor: 601 }, 409);
  await write("return", { asset_id: y, refund_minor: 600 });
  snap = await read();
  assert.equal(snap.summary.paid_minor, 601);
  assert.equal((await plan("GH-006")).on_hand, 0);
  assert.equal((await plan("GH-006")).registered, 0);
  assert.ok(
    snap.history.every((h) => h.actor === "admin" && h.reason && h.at_ms),
  );
  await assert.rejects(rows("delete from equipment_history"), /append-only/);
});

import { inventoryValue } from "../packages/contracts/equipment-value";
test("inventory uses cumulative fen rounding, next-month start and a single consumption charge", () => {
  const asset = {
    paid_minor: 1405,
    inventory: {
      condition: "unchecked",
      treatment: "linear36",
      start_day: "2026-12-08",
    },
  } as const;
  assert.equal(inventoryValue(asset, "2026-12-31").expense, 0);
  assert.equal(inventoryValue(asset, "2027-01-01").expense, 39);
  assert.deepEqual(inventoryValue(asset, "2030-01-01"), {
    expense: 1405,
    net: 0,
    months: 36,
  });
  assert.equal(
    inventoryValue(
      { ...asset, inventory: { ...asset.inventory, start_day: null } },
      "2030-01-01",
    ).expense,
    0,
  );
  const pack = {
    ...asset,
    inventory: { ...asset.inventory, treatment: "consume" as const },
  };
  assert.equal(inventoryValue(pack, "2026-12-07").expense, 0);
  assert.equal(inventoryValue(pack, "2026-12-08").expense, 1405);
  assert.equal(inventoryValue(pack, "2030-01-01").net, 0);
  assert.equal(
    inventoryValue({ ...asset, paid_minor: null }, "2027-01-01").net,
    null,
  );
});
