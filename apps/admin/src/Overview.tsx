import React, { useEffect, useState } from "react";
import { useRead, type Row } from "./SupportCommon";
import { type FarmProps } from "./FarmData";
import type { EquipmentSnapshot } from "../../../packages/contracts/equipment";
import { Icon } from "./WorkspaceNav";
import { species } from "./ResidentCommon";
import "./overview.css";

export function Overview(desk: FarmProps) {
  const { go } = desk;
  const [tick, next] = useState(0);
  useEffect(() => {
    const update = () => {
      if (!document.hidden) next((n) => n + 1);
    };
    const timer = window.setInterval(update, 60000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const live = { ...desk, reload: desk.reload + tick };
  const fleet = useRead(live, "fleetDesk");
  const care = useRead(live, "todayCare");
  const equipment = useRead(live, "equipmentDesk");
  const [query, set] = useState("");
  const [zone, choose] = useState("");
  const rows: Row[] = fleet.data?.items ?? [];
  const rooms = rows.filter((r) => r.entity === "habitat");
  const zones = rows.filter((r) => r.entity === "zone");
  const devices = rows.filter((r) => r.entity === "device");
  const tasks: Row[] = care.data?.items ?? [];
  const due = tasks.filter(
    (r) => r.type === "inspection" && r.state === "open",
  );
  const eq = equipment.data as EquipmentSnapshot | undefined;
  const warnings = rooms.flatMap(
    (r) => r.alerts?.filter((a: Row) => !a.closed_ms && !a.ack_ms) ?? [],
  );
  const lookup = (kind: string, id: string) =>
    rows.find((r) => r.entity === kind && r.id === id);
  const scope = (r: Row) => {
    const z = lookup("zone", r.zone_id);
    return [lookup("site", z?.site_id)?.name, z?.name]
      .filter(Boolean)
      .join(" / ");
  };
  const byRoom = (r: Row) => devices.filter((d) => d.habitat_id === r.id);
  const search = query.trim().toLowerCase();
  const visible = rooms.filter(
    (r) =>
      (!zone || zone === r.zone_id) &&
      [
        scope(r),
        r.pet,
        r.pet_id,
        r.name,
        r.id,
        ...byRoom(r).flatMap((d) => [d.name, d.id, d.asset_id]),
      ].some((t) => t?.toLowerCase().includes(search)),
  );
  const deviceMatch = (r: Row) =>
    search
      ? byRoom(r).find((d) =>
          [d.name, d.id, d.asset_id].some((t) =>
            t?.toLowerCase().includes(search),
          ),
        )
      : undefined;
  const stats: [string, string, number | undefined, string, string, string?][] =
    [
      [
        "check",
        "本班待巡检",
        care.data ? due.length : undefined,
        "位住户",
        "今日照护",
      ],
      [
        "alert",
        "待确认告警",
        fleet.data ? warnings.length : undefined,
        "条",
        "小屋与设备",
        "view:告警",
      ],
      [
        "tools",
        "待维护实物",
        eq?.summary.maintenance_due,
        "件",
        "设备台账",
        "filter:待维护",
      ],
      [
        "box",
        "待盘点计划",
        eq?.summary.pending,
        "项",
        "设备台账",
        "filter:待盘点",
      ],
    ];
  const actions: [string, string, string, string, string?][] = [
    [
      "pin",
      "设置场地与小屋",
      "登记场地、分区和小屋",
      "小屋与设备",
      "view:场地",
    ],
    [
      "site",
      "接入设备",
      "登记网关、设备和机位",
      "小屋与设备",
      "view:设备与机位",
    ],
    ["box", "实物入账与维护", "采购、编号、绑定及检修", "设备台账"],
    ["heart", "管理住户", "建档、入园及迁居", "住户档案"],
    ["clock", "安排照护", "制定清洁与体检计划", "照护排期"],
  ];
  const now = tasks[0]?.as_of_ms;
  return (
    <div className="gh-overview">
      {(
        [
          [fleet, "场地"],
          [care, "巡检"],
          [equipment, "台账"],
        ] as const
      ).map(
        ([src, name]) =>
          src.failure && (
            <p role="alert" key={name}>
              {name}读取失败。<button onClick={src.again}>重新读取</button>
            </p>
          ),
      )}
      <div className="ov-stats">
        {stats.map(([icon, title, n, unit, t, id]) => (
          <button key={title} onClick={() => go(t, id)}>
            <span>
              <i className={"ov-icon " + icon}>
                <Icon name={icon} size={18} />
              </i>
              {title}
              <Icon name="next" size={15} />
            </span>
            <b>{n ?? "—"}</b>
            <small>{unit}</small>
          </button>
        ))}
      </div>
      <div className="ov-main">
        <div className="ov-panel ov-scenes">
          <div className="ov-heading">
            <h2>现场一览</h2>
            <small>
              {fleet.data &&
                rooms.length + " 间小屋 · " + devices.length + " 台登记设备"}
            </small>
          </div>
          <div className="ov-filters">
            <label>
              <Icon name="search" size={17} />
              <input
                type="search"
                aria-label="查找现场"
                placeholder="查找住户、小屋、设备或资产号"
                value={query}
                onChange={(e) => set(e.target.value)}
              />
            </label>
            <select
              aria-label="按分区筛选"
              value={zone}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="">全部分区</option>
              {zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </select>
          </div>
          <div className="ov-table" role="table" aria-label="小屋、住户与设备">
            <div role="row" className="ov-columns">
              {["场地 / 小屋", "当前住户", "设备", "本班巡检"].map((t) => (
                <span role="columnheader" key={t}>
                  {t}
                </span>
              ))}
            </div>
            {visible.map((r) => {
              const match = deviceMatch(r);
              const task = tasks.find(
                (t) =>
                  t.type === "inspection" &&
                  t.pet === r.pet_id &&
                  t.starts_ms <= t.as_of_ms &&
                  t.due_ms > t.as_of_ms,
              );
              const active = r.pet_id && r.health !== "departed";
              const n = byRoom(r).length;
              return (
                <div role="row" className="ov-row" key={r.id}>
                  <div role="cell">
                    <button onClick={() => go("小屋与设备", "habitat:" + r.id)}>
                      {r.name}
                      <Icon name="next" size={14} />
                    </button>
                    <small>{scope(r)}</small>
                  </div>
                  <div role="cell">
                    {active ? (
                      <>
                        <button onClick={() => go("住户档案", r.pet_id)}>
                          {r.pet}
                        </button>
                        <small>
                          {r.health === "away"
                            ? "外出"
                            : species(r.pet_species ?? r.kind)}
                        </small>
                      </>
                    ) : (
                      <small>暂无住户</small>
                    )}
                  </div>
                  <div role="cell">
                    <button
                      onClick={() =>
                        go(
                          "小屋与设备",
                          match ? "device:" + match.id : "habitat:" + r.id,
                        )
                      }
                    >
                      {match?.name ?? n + " 台"}
                    </button>
                    <small>
                      {r.transport === "disconnected"
                        ? "未接入现场"
                        : r.transport === "simulation"
                          ? "模拟设备"
                          : byRoom(r).filter((d) => d.online).length +
                            " 台在线"}
                    </small>
                  </div>
                  <div role="cell">
                    {task && active ? (
                      <button
                        className={task.state === "open" ? "start" : ""}
                        aria-label={
                          (task.state === "open" ? "开始巡检" : "查看巡检") +
                          " · " +
                          r.pet
                        }
                        onClick={() => go("今日照护", r.pet_id)}
                      >
                        {task.state === "open" ? "开始巡检" : "查看记录"}
                      </button>
                    ) : (
                      <small>{care.data ? "无本班任务" : "—"}</small>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {!visible.length && (
            <p className="ov-empty">
              {!fleet.data
                ? "尚未读取场地信息"
                : rooms.length
                  ? "没有匹配的小屋或设备"
                  : "尚未登记小屋。请先设置场地。"}
            </p>
          )}
          <div className="ov-foot">
            <span>
              {now
                ? "班次按 UTC 划分 · " +
                  new Date(now).toISOString().slice(11, 16) +
                  " UTC"
                : "班次按 UTC 划分"}
            </span>
            <button onClick={() => go("小屋与设备")}>
              管理全部小屋
              <Icon name="next" size={14} />
            </button>
          </div>
        </div>
        <div className="ov-panel ov-quick">
          <div className="ov-heading">
            <h2>常用操作</h2>
          </div>
          {actions.map(([icon, title, desc, t, id]) => (
            <button key={title} onClick={() => go(t, id)}>
              <Icon name={icon} />
              <span>
                {title}
                <small>{desc}</small>
              </span>
              <Icon name="next" size={15} />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
