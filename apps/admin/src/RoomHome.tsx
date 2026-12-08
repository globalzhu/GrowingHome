import React from "react";
import { useRead, type Desk } from "./SupportCommon";
import type { Kit } from "../../../packages/contracts/kits";
import type { EquipmentSnapshot } from "../../../packages/contracts/equipment";
import { Icon } from "./WorkspaceNav";
import "./room-home.css";

export function RoomHome({
  desk,
  go,
}: {
  desk: Desk;
  go: (tab: string, id?: string) => void;
}) {
  const units = useRead(desk, "kitList"),
    ledger = useRead(desk, "equipmentDesk");
  const kits = units.data?.items as Kit[] | undefined;
  const stock = ledger.data as EquipmentSnapshot | undefined;
  if (units.failure || ledger.failure)
    return (
      <p role="alert">
        暂时无法读取房间信息。<button onClick={desk.refresh}>重试</button>
      </p>
    );
  if (!stock || !kits) return <p role="status">正在读取饲养单元…</p>;
  const open = () => go("设备台账", "kits");
  const stored = stock.assets.filter(
    (a) =>
      a.inventory?.in_stock !== false &&
      !["retired", "returned"].includes(a.state),
  );
  const housed = kits.filter((k) => k.unit.purpose === "occupied");
  return (
    <div className="room-home">
      <section className="room-summary">
        <div>
          <small>当前空间</small>
          <h2>养殖房</h2>
          <div className="room-supply">
            <Icon name="water" size={16} /> 有水 <Icon name="check" size={16} />{" "}
            有电
          </div>
        </div>
        <div>
          <strong>{kits.length}</strong>饲养单元
        </div>
        <div>
          <strong>{housed.reduce((n, k) => n + k.unit.count, 0)}</strong>
          在养个体
        </div>
        <div>
          <strong>{stored.length}</strong>在库实物
        </div>
        <div>
          <strong>{stock.summary.in_transit}</strong>待入库
        </div>
      </section>
      <section className="room-groups">
        <div className="flow between">
          <h2>饲养单元</h2>
          <button onClick={open}>
            管理单元与套装 <Icon name="next" size={15} />
          </button>
        </div>
        {!kits.length && <p>从一只已有容器开始，登记物种、年龄和数量。</p>}
        {kits.map((k) => {
          const container = stock.assets.find((a) => a.id === k.unit.container);
          const pending =
            k.parts.filter(
              (p) =>
                stock.assets.find((a) => a.id === p.asset)?.inventory
                  ?.in_stock === false,
            ).length +
            stock.orders
              .filter((o) => [...k.pending, ...k.issued].includes(o.id))
              .reduce((n, o) => n + o.in_transit, 0);
          return (
            <article key={k.id}>
              <div className="room-head">
                <small>{k.unit.name}</small>
                <span>
                  {k.unit.purpose === "occupied"
                    ? "当前饲养中"
                    : k.unit.purpose === "bench"
                      ? "空缸联调"
                      : "规划中"}
                </span>
              </div>
              <h3>
                {k.unit.species} · {k.unit.age} · {k.unit.count} 只
              </h3>
              <p>{container?.model ?? k.unit.container}</p>
              <div className="room-notes">
                <span>
                  套装
                  {
                    {
                      draft: "待确认",
                      issued: "已下发",
                      paused: "已暂停",
                      active: "已启用",
                    }[k.phase]
                  }
                </span>
                <span>{pending} 件待入库</span>
              </div>
              {k.blocks.some((x) => x.includes("空间不足")) && (
                <div className="room-warning">
                  这只缸的空间不足。请尽快扩大饲养空间或分缸，再核对过滤、晒台和灯具。
                </div>
              )}
            </article>
          );
        })}
      </section>
      <section className="room-groups">
        <div className="flow between">
          <h2>容器和设备</h2>
          <button onClick={() => go("设备台账")}>
            查看实物台账 <Icon name="next" size={15} />
          </button>
        </div>
        <p>
          已入库的实物中，
          {
            stored.filter(
              (a) => !a.inventory || a.inventory.condition === "unchecked",
            ).length
          }{" "}
          件待检测。入库后再核对状态和启用日期。
        </p>
        {stored.map((a) => (
          <div className="room-asset" key={a.id}>
            <span>{a.model}</span>
            <small>{a.id}</small>
          </div>
        ))}
      </section>
    </div>
  );
}
