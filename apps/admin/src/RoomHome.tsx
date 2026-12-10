import React from "react";
import { type Desk } from "./SupportCommon";
import { CatalogPager, useCatalogPage } from "./CatalogPager";
import type { Kit } from "../../../packages/contracts/kits";
import { Icon } from "./WorkspaceNav";
import "./room-home.css";

export function RoomHome({
  desk,
  go,
}: {
  desk: Desk;
  go: (tab: string, id?: string) => void;
}) {
  const page = useCatalogPage(desk, "kitList", "units", { room: "1" }),
    units = page.read,
    assetsPage = useCatalogPage(desk, "kitList", "room-assets"),
    ledger = assetsPage.read;
  const kits = units.data?.items as Kit[] | undefined;
  const stock = ledger.data?.inventory as
    | {
        stored: number;
        unchecked: number;
        in_transit: number;
        items: { id: string; model: string }[];
      }
    | undefined;
  if (units.failure || ledger.failure)
    return (
      <p role="alert">
        暂时无法读取房间信息。<button onClick={desk.refresh}>重试</button>
      </p>
    );
  if (!stock || !kits) return <p role="status">正在读取饲养单元…</p>;
  const open = () => go("设备台账", "kits");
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
          <strong>{units.data!.totals.units}</strong>饲养单元
        </div>
        <div>
          <strong>{units.data!.totals.housed}</strong>
          在养个体
        </div>
        <div>
          <strong>{stock.stored}</strong>在库实物
        </div>
        <div>
          <strong>{stock.in_transit}</strong>待入库
        </div>
      </section>
      <section className="room-groups">
        <div className="flow between">
          <h2>饲养单元</h2>
          <button onClick={open}>
            管理单元与套装 <Icon name="next" size={15} />
          </button>
        </div>
        <CatalogPager page={page} label="饲养单元" />
        {!kits.length && (
          <p>
            {page.filter
              ? "没有匹配的饲养单元。"
              : "从一只已有容器开始，登记物种、年龄和数量。"}
          </p>
        )}
        {kits.map((k) => {
          const { container, pending } = units.data!.details[k.id];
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
              <p>{container}</p>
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
          {stock.unchecked} 件待检测。入库后再核对状态和启用日期。
        </p>
        <CatalogPager page={assetsPage} label="在库实物" />
        {assetsPage.filter && !stock.items.length && <p>没有匹配的实物。</p>}
        {stock.items.map((a) => (
          <div className="room-asset" key={a.id}>
            <span>{a.model}</span>
            <small>{a.id}</small>
          </div>
        ))}
      </section>
    </div>
  );
}
