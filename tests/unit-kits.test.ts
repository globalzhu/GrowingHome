import test from "node:test";
import assert from "node:assert/strict";
import { garden } from "./companion-fixture";
import { uuid } from "../services/api/base";
import { classify, spaceWarning } from "../services/api/kit-planner";
import type { Unit, Kit } from "../packages/contracts/kits";
import type { EquipmentSnapshot as Stock } from "../packages/contracts/equipment";
const unit: Unit = {
  name: "测试组",
  species: "东部锦龟",
  age: "成年",
  count: 3,
  container: "GH-002-0001",
  length: 40,
  width: 30,
  height: 30,
  purpose: "occupied",
  habitat: "auto",
};
test("local profile classifier and physical capacity check", () => {
  assert.equal(classify(unit.species), "water");
  assert.equal(classify("豹纹守宫"), "dry");
  assert.equal(classify("孔雀鱼"), "fish");
  assert.equal(classify("未知物种"), "unknown");
  assert.ok(spaceWarning(unit));
});
test("kit workflow, pending stock, sharing limits, atomic order, partial receipt, activation and pause", async (t) => {
  const { api, staff } = await garden(t);
  await staff("admin");
  await staff("finance");
  await api("finance", "kitList", "", {}, 403);
  const stock = async (): Promise<Stock> => api("admin", "equipmentDesk");
  const event = async (plan_id: string, fields: object, status = 200) =>
    api(
      "admin",
      "equipmentChange",
      "",
      {
        request_id: uuid(),
        plan_id,
        revision: (await stock()).plans.find((p) => p.id === plan_id)!.revision,
        reason: "测试依据",
        ...fields,
      },
      status,
    );
  const inspect = async (asset_id: string, in_stock = true) =>
    event(asset_id.slice(0, 6), {
      kind: "inventory",
      asset_id,
      inventory: {
        condition: in_stock ? "normal" : "unchecked",
        in_stock,
        start_day: null,
        treatment: "linear36",
      },
    });
  await event("GH-002", { kind: "register", model: "玻璃缸" });
  await inspect(unit.container);
  await event("GH-003", { kind: "register", model: "ESP32", paid_minor: 2000 });
  await inspect("GH-003-0001", false);
  let s = await stock();
  assert.equal(s.plans[2].on_hand, 0);
  assert.equal(s.plans[2].gap, 0);
  await event(
    "GH-003",
    { kind: "install", asset_id: "GH-003-0001", location: "测试" },
    409,
  );
  const id = uuid();
  const list = async (): Promise<Kit> =>
    (await api("admin", "kitList")).items[0];
  const call = (
    kind: string,
    revision: number,
    body: object = {},
    status = 200,
  ) =>
    api(
      "admin",
      "kitChange",
      "",
      { kind, id, request_id: uuid(), revision, ...body },
      status,
    );
  await call("generate", 0, { unit });
  const draft = await list();
  assert.equal(draft.profile, "water");
  assert.ok(draft.blocks.some((v) => v.includes("空间")));
  assert.ok(draft.parts.some((x) => x.asset === "GH-003-0001"));
  assert.ok(!draft.needs.some((n) => n.plan === "GH-003"));
  await call(
    "generate",
    0,
    { id: uuid(), unit: { ...unit, name: "重复容器" } },
    409,
  );
  await call("revise", 1, { parts: draft.parts, pending: [], needs: [] });
  await call("issue", 2);
  await call("activate", 3, { confirmed: true }, 409);
  await call("pause", 3);
  await call("generate", 4, { unit: { ...unit, purpose: "bench" } });
  await call("revise", 5, {
    parts: draft.parts,
    pending: [],
    needs: [{ plan: "GH-015", qty: 2, why: "双探头" }],
  });
  const request_id = uuid();
  await call("issue", 6, { request_id });
  await call("issue", 6, { request_id });
  await call("issue", 6, {}, 409);
  const o = (await list()).issued[0];
  assert.equal((await stock()).orders.length, 1);
  await call("receive", 7, {
    order: o,
    model: "DS18B20",
    qty: 1,
    paid_minor: 1405,
  });
  await call("activate", 8, { confirmed: true }, 409);
  await call("receive", 8, {
    order: o,
    model: "DS18B20",
    qty: 1,
    paid_minor: 1405,
  });
  await call("activate", 9, { confirmed: true }, 409);
  for (const a of (await stock()).assets) await inspect(a.id);
  assert.deepEqual((await list()).blocks, []);
  await call("activate", 9, { confirmed: true });
  assert.equal((await list()).phase, "active");
  s = await stock();
  assert.equal(s.summary.paid_minor, 4810);
  assert.equal(s.summary.in_transit, 0);
  assert.ok(s.assets.every((a) => a.inventory?.start_day));
  await call("pause", 10);
  assert.equal((await list()).phase, "paused");
});
