import React, { useState } from "react";
import type { EquipmentSnapshot as Data } from "../../../packages/contracts/equipment";
import { inventoryValue } from "../../../packages/contracts/equipment-value";
import { yuan } from "./FarmData";
type Asset = Data["assets"][number];
const condition = { unchecked: "待检测", normal: "正常", fault: "异常" };
export function InventoryFields({ asset }: { asset: Asset }) {
  const [method, set] = useState(asset.inventory?.treatment ?? "linear36");
  return (
    <>
      <label>
        入库状态
        <select
          name="in_stock"
          defaultValue={
            asset.inventory?.in_stock === false ? "pending" : "stored"
          }
        >
          <option value="stored">已入库</option>
          <option value="pending">待入库</option>
        </select>
      </label>
      <label>
        检测结果
        <select
          name="condition"
          defaultValue={asset.inventory?.condition ?? "unchecked"}
        >
          {Object.entries(condition).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <label>
        成本处理
        <select
          name="treatment"
          value={method}
          onChange={(e) => set(e.target.value as typeof method)}
        >
          <option value="linear36">耐用品 · 36 个月直线折旧</option>
          <option value="consume">耗材 · 领用时一次计入</option>
        </select>
      </label>
      <label>
        {method === "consume" ? "领用日" : "启用日"}（可留空）
        <input
          key={method}
          type="date"
          name="start_day"
          min={asset.received_day ?? asset.purchased_day ?? undefined}
          max={new Date().toISOString().slice(0, 10)}
          defaultValue={
            asset.inventory?.treatment === method
              ? (asset.inventory.start_day ?? "")
              : ""
          }
        />
      </label>
      <small>
        日期留空时不计费用。耐用品从启用次月起计提，残值为零。检测正常不会自动验收或开启控制。
      </small>
    </>
  );
}
export function Inventory({
  data,
  edit,
}: {
  data: Data;
  edit?: (a: Asset) => void;
}) {
  const [query, search] = useState(""),
    [status, filter] = useState("");
  const now = new Date().toISOString().slice(0, 10);
  const assets = data.assets
    .filter((a) => !["retired", "returned"].includes(a.state))
    .map((a) => ({
      a,
      ...inventoryValue(a, now),
      health:
        a.inventory?.in_stock === false
          ? "待入库"
          : a.state === "disabled"
            ? "停用"
            : a.state === "maintenance"
              ? "检修中"
              : condition[a.inventory?.condition ?? "unchecked"],
    }));
  const pending = data.orders.filter((o) => o.in_transit > 0);
  const matches = (s: string) =>
    s.toLowerCase().includes(query.trim().toLowerCase());
  const rows = assets.filter(
    ({ a, health }) =>
      (!status || status === health) &&
      matches(a.model + " " + a.id + " " + (a.serial ?? "")),
  );
  const rest = pending.filter(
    (o) =>
      (!status || status === "待入库") &&
      matches(o.reference + " " + o.plan_id),
  );
  const stored = assets.filter((x) => x.a.inventory?.in_stock !== false);
  const costPending = assets
    .filter((x) => x.a.inventory?.in_stock === false)
    .reduce((sum, x) => sum + (x.a.paid_minor ?? 0), 0);
  const knownStored = stored.some((x) => x.a.paid_minor != null);
  const total = (key: "expense" | "net") =>
    stored.reduce((v, x) => v + (x[key] ?? 0), 0);
  return (
    <section className="stack gh-inventory" aria-label="入库与折旧">
      <div className="eq-bar">
        <div>
          <small>在库原值 · 已知金额</small>
          <h2>
            {knownStored ? yuan(total("net") + total("expense")) : "原值待补"}
          </h2>
          {costPending > 0 && <small>待入库已知实付 {yuan(costPending)}</small>}
        </div>
        <dl>
          {[
            ["在库明细", stored.length],
            [
              "待入库",
              assets.length -
                stored.length +
                pending.reduce((v, o) => v + o.in_transit, 0),
            ],
            ["待检测", assets.filter((x) => x.health === "待检测").length],
            ["累计折旧及领用", yuan(total("expense"))],
            ["在库净值", knownStored ? yuan(total("net")) : "待补"],
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="eq-duo">
        <label>
          搜索硬件
          <input
            type="search"
            placeholder="品名、型号或资产号"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <label>
          筛选状态
          <select value={status} onChange={(e) => filter(e.target.value)}>
            <option value="">全部</option>
            {["待入库", ...Object.values(condition), "检修中", "停用"].map(
              (x) => (
                <option key={x}>{x}</option>
              ),
            )}
          </select>
        </label>
      </div>
      <div className="gh-inventory-list">
        <table>
          <thead>
            <tr>
              {[
                "硬件与编号",
                "入库",
                "状态",
                "原值",
                "折旧或领用",
                "已计费用",
                "净值",
                "",
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ a, health, expense, net, months }) => (
              <tr key={a.id}>
                <td>
                  <b>{a.model}</b>
                  <small>{a.id}</small>
                </td>
                <td>{a.inventory?.in_stock === false ? "待入库" : "已入库"}</td>
                <td>{health === "待入库" ? "—" : health}</td>
                <td>{yuan(a.paid_minor)}</td>
                <td>
                  {!a.inventory
                    ? "待设置"
                    : a.inventory.treatment === "consume"
                      ? a.inventory.start_day
                        ? "已领用"
                        : "待领用"
                      : a.inventory.start_day
                        ? months + " / 36 个月"
                        : "未启用 · 36 个月"}
                  <small>{a.inventory?.start_day}</small>
                </td>
                <td>{yuan(expense)}</td>
                <td>{a.inventory?.in_stock === false ? "—" : yuan(net)}</td>
                <td>
                  {edit && (
                    <button onClick={() => edit(a)} aria-label={"更新 " + a.id}>
                      更新
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {rest.map((o) => (
              <tr key={o.id}>
                <td>
                  {o.reference} × {o.in_transit}
                  <small>{o.plan_id}</small>
                </td>
                <td>待入库</td>
                <td colSpan={6}>入库后可登记检测结果和启用日期</td>
              </tr>
            ))}
            {!rows.length && !rest.length && (
              <tr>
                <td colSpan={8}>没有符合条件的硬件</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <small>
        仅统计已编号且未退役、未退货的实物，未录金额不计入合计。启用次月起按 36
        个月直线折旧，耗材按登记单位领用时一次计入。仅供经营管理，不自动写入财务账。
      </small>
    </section>
  );
}
