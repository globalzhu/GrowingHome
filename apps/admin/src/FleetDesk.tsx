import React, { useEffect, useRef, useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
import "./fleet.css";

type Row = Record<string, any>;
type Props = {
  rows: Row[];
  locationFocus?: {
    habitatId?: string;
    deviceId?: string;
    petId?: string;
    view?: string;
  };
  navigate?: (tab: string, id?: string, fromRoom?: string) => void;
  role: string;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const nouns = {
  site: "场地",
  zone: "园区",
  habitat: "小屋",
  gateway: "网关",
  device: "设备",
  stream: "机位",
};
type Kind = keyof typeof nouns;
type Editor = { mode: "create" | "edit" | "remove" | "rules"; row: Row };
const parents: Partial<Record<Kind, Kind>> = {
  zone: "site",
  habitat: "zone",
  gateway: "habitat",
  device: "gateway",
  stream: "device",
};
const devices: Record<string, string> = {
  feeder: "喂食器",
  sensor: "环境传感器",
  camera: "摄像头",
  toy: "互动玩具",
  speaker: "扬声器",
};
const caps: Record<string, string[]> = {
  feeder: ["feed.dispense", "treat.toss", "hopper.level"],
  sensor: ["env.read"],
  camera: ["camera.preset"],
  toy: ["toy.play"],
  speaker: ["speaker.play"],
};
const capability: Record<string, string> = {
  "feed.dispense": "主粮投放",
  "treat.toss": "零食投放",
  "hopper.level": "料仓读数",
  "env.read": "环境读数",
  "camera.preset": "机位预设",
  "toy.play": "逗玩",
  "speaker.play": "语音播放",
};
const alarms: Record<string, string> = {
  gateway_offline: "网关离线",
  protection_stop: "隔离待复核",
  device_offline: "设备离线",
  stream_down: "直播中断",
  low_hopper: "料仓不足",
  fulfillment_failed: "履约失败",
  fulfillment_backlog: "履约积压",
  environment_fault: "环境异常",
};
const kinds: Record<string, string> = {
  turtle: "龟类",
  fish: "观赏鱼",
  cat: "猫类",
  bird: "鸟类",
  dog: "犬类",
  rabbit: "兔类",
};
const states: Record<string, string> = {
  active: "在园",
  resting: "休养中",
  away: "外出中",
  departed: "已离园",
  paused: "暂停服务",
};
const outcomes: Record<string, string> = {
  ok: "成功",
  success: "成功",
  completed: "已完成",
  acked: "已确认",
  served: "已投放",
  sent: "已发送",
  accepted: "已接收",
  pending: "等待回执",
  queued: "等待执行",
  rejected: "已拒绝",
  failed: "失败",
  offline: "设备离线",
  expired: "已过期",
  timeout: "超时",
  uncertain: "待现场核实",
  retry: "待重试",
};
const sections = ["小屋", "设备与机位", "告警", "场地"] as const;
type Tab = (typeof sections)[number];
const percent = (n: unknown) =>
  typeof n === "number" ? Math.round(n) + "%" : "暂无数据";
const time = (ms: unknown) =>
  ms == null
    ? "暂无记录"
    : new Date(Number(ms)).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        timeZone: "UTC",
      }) + " UTC";
function explanation(e: unknown) {
  const code = e instanceof Error ? e.message : "";
  // The shared client already translates validation and fleet-specific conflicts.
  if (/\p{Script=Han}/u.test(code)) return code;
  const labels: Record<string, string> = {
    FORBIDDEN: "当前角色没有操作权限。",
    NOT_FOUND: "记录已不存在，请刷新后再试。",
    RESIDENT_DEPARTED: "住户已离园，无法切换维护。",
    ALERT_CLOSED: "告警已恢复，无需再次确认。",
  };
  return labels[code] ?? "操作未完成，请刷新核对最新状态后重试。";
}
function values(data: Row = {}) {
  const fields: string[] = [];
  if (data.temperature_c != null)
    fields.push("温度 " + data.temperature_c + " ℃");
  if (data.humidity_percent != null)
    fields.push("湿度 " + data.humidity_percent + "%");
  if (data.level_percent != null)
    fields.push("料仓余量 " + data.level_percent + "%");
  if (data.remaining_g != null) fields.push("余量 " + data.remaining_g + " 克");
  if (data.capacity_g != null) fields.push("容量 " + data.capacity_g + " 克");
  if (data.leak != null) fields.push(data.leak ? "检测到漏水" : "无漏水");
  if (data.low_water != null)
    fields.push(data.low_water ? "水位偏低" : "水位正常");
  if (data.interlock != null)
    fields.push(data.interlock ? "联锁已触发" : "联锁正常");
  if (data.stream_online != null)
    fields.push(data.stream_online ? "画面在线" : "画面中断");
  return fields.join(" · ");
}
function Status({
  online,
  disconnected = false,
}: {
  online: boolean;
  disconnected?: boolean;
}) {
  return (
    <span
      className={
        "tag network-state " + (disconnected ? "quiet" : online ? "" : "bad")
      }
    >
      {disconnected ? "未接入" : online ? "在线" : "离线"}
    </span>
  );
}
function Score({ row }: { row: Row }) {
  return (
    <details className="historical">
      <summary>近 24 小时历史指标</summary>
      <p className="caption">
        仅反映已采集样本。请根据当前连接和现场巡检判断可用性。
      </p>
      <div className="scores">
        <div className="dial">
          <span>健康分</span>
          <strong>
            {row.score == null ? "暂无数据" : Math.round(row.score)}
          </strong>
        </div>
        <div>
          <span>设备在线率</span>
          <strong>{percent(row.uptime)}</strong>
        </div>
        <div>
          <span>直播稳定性</span>
          <strong>{percent(row.stability)}</strong>
        </div>
        <div>
          <span>任务成功率</span>
          <strong>{percent(row.success)}</strong>
        </div>
      </div>
    </details>
  );
}
const paths: Record<string, string> = {
  feeder: "M4 3h16l-3 10H7L4 3Zm4 10v4h8v-4M3 17h18v4H3z",
  sensor: "M9 14V5a3 3 0 0 1 6 0v9a5 5 0 1 1-6 0Zm3-6v10m6-12h3m-3 4h2",
  camera: "M3 6h12v12H3zM15 10l6-3v10l-6-3z",
  toy: "M8 7h8a4 4 0 0 1 4 3l2 8a2 2 0 0 1-3 2l-4-4H9l-4 4a2 2 0 0 1-3-2l2-8a4 4 0 0 1 4-3Zm-2 5h5m-2.5-2.5v5M15 11h.5m2 2h.5",
  speaker: "M3 9h4l6-5v16l-6-5H3zM16 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14",
  gateway:
    "M3 15h18v6H3zM7 18h.1m3 0h.1M5 6a11 11 0 0 1 14 0m-11 4a6 6 0 0 1 8 0m-4 2v3",
  house: "M3 10 12 3l9 7M5 9v12h14V9M10 21v-7h4v7",
};
function FleetIcon({ type }: { type: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      width="19"
      height="19"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[type] ?? paths.house} />
    </svg>
  );
}
function connection(r: Row) {
  return r.transport === "simulation"
    ? "模拟网关"
    : r.transport === "field"
      ? "现场网关"
      : "未接入网关";
}
const detached = (r: Row) =>
  r.transport !== "field" && r.transport !== "simulation";
function Readings({ row }: { row: Row }) {
  const data = row.readings ?? {};
  const fill =
    data.capacity_g > 0 && data.remaining_g != null
      ? Math.min(100, Math.max(0, (100 * data.remaining_g) / data.capacity_g))
      : null;
  return (
    <>
      {fill != null && (
        <div className="group">
          <div className="line between">
            <span>料仓余量</span>
            <strong>{percent(fill)}</strong>
          </div>
          <div className={fill < 20 ? "meter low" : "meter"}>
            <div style={{ width: fill + "%" }} />
          </div>
        </div>
      )}
      {values(data) && <p className="caption">{values(data)}</p>}
    </>
  );
}

function Commands({ row }: { row: Row }) {
  if (!row.commands?.length) return <small>暂无指令记录</small>;
  return (
    <details>
      <summary>最近指令 · {row.commands.length} 条</summary>
      <div className="commands">
        {row.commands.map((cmd: Row) => (
          <div className="divider" key={cmd.id}>
            <div className="line between">
              <strong>{capability[cmd.capability] ?? "设备指令"}</strong>
              <span>{outcomes[cmd.status] ?? "待核实"}</span>
            </div>
            <p className="caption">{time(cmd.created_ms)}</p>
            {cmd.result && values(cmd.result) && <p>{values(cmd.result)}</p>}
            <small>编号 {cmd.id}</small>
          </div>
        ))}
      </div>
    </details>
  );
}
function Empty({ title, note }: { title: string; note?: string }) {
  return (
    <div className="blank panel">
      <strong>{title}</strong>
      {note && <p>{note}</p>}
    </div>
  );
}
export function FleetDesk({
  rows,
  role,
  api,
  run,
  refresh,
  busy,
  locationFocus,
  navigate,
}: Props) {
  const [tab, select] = useState<Tab>("小屋");
  const [scope, focus] = useState("");
  const [siteId, setSite] = useState("");
  const [zone, filter] = useState("");
  const [deviceId, setDevice] = useState("");
  const [alertRoom, setAlertRoom] = useState("");
  const [missing, setMissing] = useState("");
  const [jump, setJump] = useState(0);
  const applied = useRef("");
  const [editor, edit] = useState<Editor | null>(null);
  const [message, notify] = useState("");
  const [problem, fail] = useState("");
  const [history, archive] = useState(false);
  const [reply, report] = useState<Row>();
  const tabs = useRef<HTMLDivElement>(null);
  const requestIDs = useRef(new Map<string, string>());
  const list = (kind: Kind) => rows.filter((r) => r.entity === kind);
  const sites = list("site"),
    zones = list("zone"),
    rooms = list("habitat"),
    gateways = list("gateway"),
    equipment = list("device"),
    streams = list("stream");
  const byID = (entity: Kind, id: string) =>
    rows.find((r) => r.entity === entity && r.id === id);
  const zoneList = zones.filter((z) => !siteId || z.site_id === siteId);
  const visibleRooms = rooms.filter(
    (r) =>
      (!siteId || byID("zone", r.zone_id)?.site_id === siteId) &&
      (!zone || r.zone_id === zone),
  );
  const preferredRoom =
    visibleRooms.find((r) =>
      ["fish", "turtle"].includes(r.pet_species ?? r.kind),
    ) ?? visibleRooms[0];
  const room = scope ? byID("habitat", scope) : preferredRoom;
  const canCare = ["admin", "keeper", "vet"].includes(role);
  const canProfile = ["admin", "operations", "vet"].includes(role);
  const canMaintain = ["admin", "finance"].includes(role);
  const assets = (r: Row) => equipment.filter((d) => d.habitat_id === r.id);
  const hubsFor = (r: Row) => gateways.filter((g) => g.habitat_id === r.id);
  const locationKey = JSON.stringify([
    locationFocus?.view,
    locationFocus?.habitatId,
    locationFocus?.deviceId,
    locationFocus?.petId,
  ]);
  function chooseRoom(id: string, device = "") {
    focus(id);
    setDevice(device);
    setMissing("");
    report(undefined);
    if (id) {
      const next = byID("habitat", id);
      if (next && zone && next.zone_id !== zone) filter("");
      if (next && siteId && byID("zone", next.zone_id)?.site_id !== siteId)
        setSite("");
    }
  }
  useEffect(() => {
    if (!locationFocus) {
      applied.current = "";
      return;
    }
    if (applied.current === locationKey || (!rows.length && busy)) return;
    const { habitatId, petId, deviceId: target, view } = locationFocus;
    const d = target ? byID("device", target) : undefined;
    const r = rooms.find(
      (x) =>
        x.id === (d?.habitat_id ?? habitatId) ||
        (!target && !habitatId && petId && x.pet_id === petId),
    );
    const invalid =
      (target && !d) ||
      ((target || petId || habitatId) && !r) ||
      (petId && r?.pet_id !== petId) ||
      (habitatId && r?.id !== habitatId);
    if (rows.length) applied.current = locationKey;
    select(
      sections.find((t) => t === view) ?? (target ? "设备与机位" : "小屋"),
    );
    setSite("");
    filter("");
    archive(false);
    notify("");
    fail("");
    setAlertRoom("");
    if (invalid) {
      focus("");
      setDevice("");
      setMissing(
        target
          ? "没有找到对应的联网设备，或设备已移至其他小屋。"
          : petId
            ? "未找到该住户当前所属的小屋。"
            : "没有找到指定的小屋。",
      );
      return;
    }
    setMissing("");
    focus(r?.id ?? "");
    setDevice(target ?? "");
    if (view === "告警") setAlertRoom(r?.id ?? "");
    if (target || r) setJump((n) => n + 1);
  }, [locationKey, rows, busy]);
  useEffect(() => {
    if (!jump) return;
    const target = tabs.current?.parentElement?.querySelector<HTMLElement>(
      "[data-fleet-target]",
    );
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }
  }, [jump]);
  const path = (r: Row) => {
    const z = byID("zone", r.zone_id);
    return [z && byID("site", z.site_id)?.name, z?.name]
      .filter(Boolean)
      .join(" / ");
  };
  const admin = role === "admin",
    operate = admin || role === "operations";
  const alarmsList: Row[] = rooms.flatMap((r) =>
    (r.alerts ?? []).map((a: Row) => ({ ...a, room: r })),
  );
  const unanswered = alarmsList.filter(
    (a) => a.closed_ms == null && a.ack_ms == null,
  );
  const selected = alarmsList
    .filter(
      (a) =>
        (a.closed_ms != null) === history &&
        (!alertRoom || a.room.id === alertRoom),
    )
    .sort(
      (a, b) =>
        Number(a.ack_ms != null) - Number(b.ack_ms != null) ||
        Number(b.level === "critical") - Number(a.level === "critical") ||
        b.opened_ms - a.opened_ms,
    );
  const go = (next: Tab, id?: string, target?: string) => {
    select(next);
    setMissing("");
    if (id) chooseRoom(id, target);
    else if (next !== "设备与机位") setDevice("");
    if (next === "告警") setAlertRoom(id ?? "");
    if (target || (next === "场地" && id)) setJump((n) => n + 1);
    else tabs.current?.scrollIntoView({ block: "nearest" });
    notify("");
    fail("");
    archive(false);
  };
  const open = (value: Editor) => {
    fail("");
    notify("");
    edit(value);
  };
  const add = (kind: Kind, parent?: string) => {
    const key = parents[kind];
    open({
      mode: "create",
      row: {
        entity: kind,
        revision: 0,
        ...(key && parent ? { [key + "_id"]: parent } : {}),
      },
    });
  };
  const controls = (row: Row) =>
    admin && (
      <div className="edit-actions">
        <button
          aria-label={"编辑" + row.name}
          disabled={busy}
          onClick={() => open({ mode: "edit", row })}
        >
          编辑
        </button>
        <button
          aria-label={"删除" + row.name}
          disabled={busy}
          onClick={() => open({ mode: "remove", row })}
        >
          删除
        </button>
      </div>
    );
  function change(
    op: keyof typeof operations,
    payload: Row,
    id?: string,
    success?: string,
    onResult?: (r: Row) => void,
  ) {
    if (busy) return;
    void run(async () => {
      fail("");
      notify("");
      try {
        const result = await api(op, payload, id);
        if (op === "removeFleet") {
          if (payload.entity === "habitat" && payload.id === scope)
            chooseRoom("");
          if (payload.entity === "device" && payload.id === deviceId)
            setDevice("");
          if (payload.entity === "zone" && payload.id === zone) filter("");
          if (payload.entity === "site" && payload.id === siteId) setSite("");
        }
        onResult?.(result);
        edit(null);
        notify(success ?? "已保存");
        await refresh();
      } catch (e) {
        fail(explanation(e));
        await refresh();
      }
    });
  }
  function probe(d: Row, c: string) {
    const requestKey = d.id + "|" + d.revision + "|" + c;
    const token = requestIDs.current.get(requestKey) ?? crypto.randomUUID();
    requestIDs.current.set(requestKey, token);
    report(undefined);
    change(
      "fleetProbe",
      { capability: c, request_id: token },
      d.id,
      "已收到测试结果",
      (r) => {
        requestIDs.current.delete(requestKey);
        report({ ...r, device: d.id });
      },
    );
  }
  function maintenance(r: Row) {
    change(
      "fleetMaintenance",
      { revision: r.revision, enabled: !r.manual },
      r.id,
      r.name + (r.manual ? "已解除手动暂停" : "已暂停小屋服务"),
    );
  }
  function sync(g: Row) {
    return (
      <span className={g.version === g.ack_version ? "tag quiet" : "tag warn"}>
        {g.version === g.ack_version ? "配置已同步" : "等待网关同步"}
      </span>
    );
  }

  const gear = room ? assets(room) : [];
  const hubs = room ? hubsFor(room) : [];
  const notConnected = room ? detached(room) : true;
  const liveCount = notConnected ? 0 : gear.filter((d) => d.online).length;
  const roomAlerts = alarmsList.filter(
    (a) => a.room.id === room?.id && a.closed_ms == null,
  );
  const roomPending = roomAlerts.filter((a) => a.ack_ms == null);
  const liveGear = equipment.filter((d) => {
    const r = byID("habitat", d.habitat_id);
    return r && !detached(r);
  });
  const invalidScope =
    missing ||
    (scope && !room
      ? "这间小屋已移除，请重新选择。"
      : deviceId && !gear.some((d) => d.id === deviceId)
        ? "所选设备已移除或变更了归属，请重新选择。"
        : "");
  const toLedger = (r: Row, d?: Row) =>
    navigate &&
    canMaintain && (
      <button
        className="ledger-link"
        onClick={() =>
          navigate("设备台账", d ? "device:" + d.id : "habitat:" + r.id, r.id)
        }
      >
        {d?.asset_due
          ? "实物维护到期"
          : d && !d.asset_id
            ? "关联实物"
            : "实物维护"}
      </button>
    );
  function residentActions(r: Row) {
    if (!navigate || !r.pet_id) return null;
    return (
      <div className="actions resident-actions">
        {canCare && r.health !== "departed" && (
          <button
            className="primary"
            onClick={() => navigate("今日照护", r.pet_id, r.id)}
          >
            小屋巡检
          </button>
        )}
        {canProfile && (
          <button onClick={() => navigate("住户档案", r.pet_id, r.id)}>
            住户档案
          </button>
        )}
      </div>
    );
  }
  const statusLine = (r: Row) => (
    <div className="line service-status">
      {r.manual && <span className="tag warn">已手动暂停</span>}
      {r.cleaning && <span className="tag warn">清洁中</span>}
      {!r.manual && !r.cleaning && (
        <span className="tag quiet">未手动暂停</span>
      )}
    </div>
  );
  const hit = (active: boolean) =>
    active ? { "data-fleet-target": "", tabIndex: -1 } : {};
  function preview(d: Row) {
    const label = values(d.readings);
    if (notConnected || !d.online)
      return (
        <small>
          {d.last_seen_ms ? "上次上报 " + time(d.last_seen_ms) : "暂无上报记录"}
        </small>
      );
    if (d.type === "camera") {
      const views = streams.filter((v) => v.device_id === d.id && v.enabled);
      return (
        <small>
          {views.length
            ? views.filter((v) => v.online).length +
              " / " +
              views.length +
              " 个机位在线"
            : "暂无启用的机位"}
        </small>
      );
    }
    return <small>{label || "最近上报 " + time(d.last_seen_ms)}</small>;
  }
  return (
    <div className="fleet">
      <div className="fleet-heading">
        <div
          ref={tabs}
          className="tabs"
          role="group"
          aria-label="小屋与设备分区"
        >
          {sections.map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => go(t)}>
              {t}
            </button>
          ))}
        </div>
        <div className="fleet-totals" aria-label="全场汇总">
          <span>
            小屋 <b>{rooms.length}</b>
          </span>
          <span>
            {liveGear.length ? "在线设备" : "登记设备"}{" "}
            <b>
              {liveGear.length
                ? liveGear.filter((r) => r.online).length +
                  " / " +
                  liveGear.length
                : equipment.length}
            </b>
          </span>
          <button
            className={unanswered.length ? "pending" : ""}
            onClick={() => go("告警")}
          >
            待确认 <b>{unanswered.length}</b>
          </button>
        </div>
      </div>
      {invalidScope && (
        <div role="alert" className="line between message warn notice">
          <span>{invalidScope}</span>
          <button
            onClick={() => {
              setSite("");
              filter("");
              chooseRoom("");
              go("小屋");
            }}
          >
            显示全部小屋
          </button>
        </div>
      )}
      {!editor && problem && (
        <p role="alert" className="message bad notice">
          {problem}
        </p>
      )}
      {!editor && message && (
        <p role="status" className="message notice">
          {message}
        </p>
      )}
      {tab === "小屋" && !invalidScope && (
        <div className="fleet-workspace">
          <aside className="room-picker">
            <div className="line between picker-title">
              <h2>选择小屋</h2>
              <button className="subtle" onClick={() => go("场地", room?.id)}>
                {admin ? "管理场地" : "查看场地"}
              </button>
            </div>
            <div className="area-filters">
              <label>
                场地
                <select
                  aria-label="筛选场地"
                  value={siteId}
                  onChange={(e) => {
                    setSite(e.target.value);
                    filter("");
                    chooseRoom("");
                  }}
                >
                  <option value="">全部场地</option>
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                分区
                <select
                  aria-label="筛选园区"
                  value={zone}
                  onChange={(e) => {
                    filter(e.target.value);
                    chooseRoom("");
                  }}
                >
                  <option value="">全部分区</option>
                  {zoneList.map((z) => (
                    <option key={z.id} value={z.id}>
                      {!siteId && sites.length > 1
                        ? byID("site", z.site_id)?.name + " / "
                        : ""}
                      {z.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="room-choices" aria-label="小屋与缸">
              {visibleRooms.map((r) => {
                const count = unanswered.filter(
                  (a) => a.room.id === r.id,
                ).length;
                return (
                  <button
                    key={r.id}
                    className="room-choice"
                    aria-pressed={r.id === room?.id}
                    onClick={() => chooseRoom(r.id)}
                  >
                    <span className="line">
                      <FleetIcon type="house" />
                      <strong>{r.name}</strong>
                    </span>
                    <span className="choice-meta">
                      <span>{r.pet || "暂无住户"}</span>
                      {count > 0 ? (
                        <span className="room-warning">{count} 待确认</span>
                      ) : r.manual || r.cleaning ? (
                        <span>已暂停</span>
                      ) : (
                        <span>{assets(r).length} 台设备</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
            {visibleRooms.length > 0 && (
              <label className="narrow-picker">
                小屋 / 缸
                <select
                  aria-label="选择小屋或缸"
                  value={room?.id ?? ""}
                  onChange={(e) => chooseRoom(e.target.value)}
                >
                  {visibleRooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} · {r.pet || "暂无住户"}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </aside>
          {!room ? (
            <Empty
              title="这里还没有小屋"
              note={
                admin
                  ? "在场地中创建分区，再为分区添加小屋或缸。"
                  : "请切换场地或分区。"
              }
            />
          ) : (
            <section
              key={room.id}
              className="room-overview"
              {...hit(!!scope && !deviceId)}
            >
              <div className="room-top">
                <div>
                  <p className="caption">{path(room)}</p>
                  <h2>{room.name}</h2>
                </div>
                <button disabled={busy} onClick={() => void refresh()}>
                  更新状态
                </button>
              </div>
              <div className="resident-bar">
                <div className="resident-data">
                  <small>住户</small>
                  <div className="line">
                    <strong>{room.pet ?? "暂无住户"}</strong>
                    <span>
                      {kinds[room.pet_species ?? room.kind] ?? room.kind}
                    </span>
                    {room.pet && (
                      <span
                        className={
                          room.health === "active" ? "tag" : "tag quiet"
                        }
                      >
                        {states[room.health] ?? "状态待核对"}
                      </span>
                    )}
                  </div>
                </div>
                {residentActions(room)}
              </div>
              <div className="room-net">
                <div className="line between">
                  <div className="line">
                    <h3>联网设备</h3>
                    <span className="caption">
                      {notConnected
                        ? gear.length + " 台已登记"
                        : liveCount + " / " + gear.length + " 台在线"}
                    </span>
                  </div>
                  <button
                    className="subtle"
                    onClick={() => go("设备与机位", room.id)}
                  >
                    查看设备
                  </button>
                </div>
                <div className="room-gate">
                  <div className="line">
                    <FleetIcon type="gateway" />
                    <strong>{hubs[0]?.name ?? "尚未配置网关"}</strong>
                    {hubs.length > 0 && (
                      <span className="caption">{connection(room)}</span>
                    )}
                    {!notConnected &&
                      hubs.map((g) => (
                        <React.Fragment key={g.id}>
                          <Status online={g.online} />
                          {sync(g)}
                        </React.Fragment>
                      ))}
                  </div>
                  {notConnected && (
                    <p className="caption">
                      仅登记设备与机位，未连接现场。历史上报不代表当前状态。
                    </p>
                  )}
                </div>
                {!!roomAlerts.length && (
                  <div className="notice-strip">
                    <span>
                      {[
                        ...new Set(
                          roomAlerts.map((a) => alarms[a.kind] ?? "设备异常"),
                        ),
                      ].join("、")}
                    </span>
                    <button
                      className="subtle"
                      onClick={() => go("告警", room.id)}
                    >
                      {roomPending.length
                        ? roomPending.length + " 条待确认"
                        : "查看未恢复告警"}
                    </button>
                  </div>
                )}
                <div className="equipment-list">
                  {gear.map((d) => (
                    <div
                      className={
                        "equipment-line" +
                        (deviceId === d.id ? " is-target" : "")
                      }
                      key={d.id}
                      {...hit(d.id === deviceId)}
                    >
                      <div className="device-name">
                        <span className="device-icon">
                          <FleetIcon type={d.type} />
                        </span>
                        <div>
                          <button
                            className="device-link"
                            onClick={() => go("设备与机位", room.id, d.id)}
                          >
                            {d.name}
                          </button>
                          <small>{d.id}</small>
                        </div>
                      </div>
                      <Status online={d.online} disconnected={notConnected} />
                      <div className="device-detail">
                        {preview(d)}
                        {admin && d.asset_id && (
                          <small className={d.asset_due ? "due" : ""}>
                            {d.asset_due ? "实物维护已到期" : "已关联实物"}
                          </small>
                        )}
                      </div>
                      <div className="device-action">
                        {toLedger(room, d) || (
                          <button
                            className="subtle"
                            onClick={() => go("设备与机位", room.id, d.id)}
                          >
                            详情
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {!gear.length && (
                    <p className="empty-gear">
                      这间小屋还没有联网设备。
                      {admin ? "可从「查看设备」登记网关和设备。" : ""}
                    </p>
                  )}
                </div>
                <div className="line between footnote">
                  <button
                    className="subtle"
                    onClick={() => {
                      go("告警", room.id);
                      archive(!roomAlerts.length);
                    }}
                  >
                    {roomAlerts.length ? "全部告警记录" : "查看告警历史"}
                  </button>
                  {admin && (
                    <button
                      className="subtle"
                      disabled={busy}
                      onClick={() => open({ row: room, mode: "rules" })}
                    >
                      设置告警规则
                    </button>
                  )}
                </div>
              </div>
              <div className="service-row">
                <div>
                  <div className="line">
                    <h3>小屋服务</h3>
                    {statusLine(room)}
                  </div>
                  <p className="caption">
                    {room.cleaning
                      ? "清洁期间小屋保持暂停，解除手动暂停后仍须完成清洁。"
                      : "暂停后，本小屋的直播、投喂和互动都会停止。"}
                    {notConnected ? "这里只更新平台状态。" : ""}
                  </p>
                </div>
                {operate && (
                  <button
                    className="warning"
                    disabled={busy}
                    onClick={() => maintenance(room)}
                  >
                    {room.manual ? "解除手动暂停" : "暂停小屋服务"}
                  </button>
                )}
              </div>
              {canMaintain && navigate && (
                <div className="service-row">
                  <div>
                    <h3>实物维修与保养</h3>
                    <p className="caption">
                      {room.asset_count != null
                        ? "已关联 " + room.asset_count + " 件实物。"
                        : ""}
                      在设备台账登记维修、校准及保养记录。
                    </p>
                  </div>
                  {toLedger(room)}
                </div>
              )}
              <Score row={room} />
            </section>
          )}
        </div>
      )}
      {tab === "设备与机位" &&
        !invalidScope &&
        (room ? (
          <div className="stack">
            <div className="filters">
              <select
                aria-label="查看小屋"
                value={room.id}
                onChange={(e) => chooseRoom(e.target.value)}
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {path(r)} / {r.name}
                  </option>
                ))}
              </select>
              {admin && !gateways.some((g) => g.habitat_id === room.id) && (
                <button onClick={() => add("gateway", room.id)}>
                  新增网关
                </button>
              )}
            </div>
            <div className="line between device-context">
              <div>
                <b>{room.name}</b> · {room.pet ?? "暂无住户"}{" "}
                <span className="tag quiet">{connection(room)}</span>
                {notConnected && (
                  <p className="caption">
                    此处仅作登记。未连接现场，无法探测或同步配置。
                  </p>
                )}
              </div>
              <button onClick={() => go("小屋", room.id)}>返回小屋</button>
            </div>
            {gateways
              .filter((g) => g.habitat_id === room.id)
              .map((g) => (
                <section key={g.id} className="stack">
                  <div className="line between">
                    <div>
                      <small>网关 · {g.id}</small>
                      <h2>{g.name}</h2>
                    </div>
                    {controls(g)}
                  </div>
                  <div className="line">
                    <Status online={g.online} disconnected={notConnected} />
                    {!notConnected && sync(g)}
                    <small>最近连接 {time(g.last_seen_ms)}</small>
                  </div>
                  <div className="line between divider">
                    <h3>关联设备</h3>
                    {admin &&
                      Object.keys(capability).some(
                        (c) =>
                          !equipment.some(
                            (d) =>
                              d.gateway_id === g.id &&
                              d.capabilities.includes(c),
                          ),
                      ) && (
                        <button
                          className="primary"
                          onClick={() => add("device", g.id)}
                        >
                          注册设备
                        </button>
                      )}
                  </div>
                  <div className="device-rows">
                    {equipment
                      .filter(
                        (d) =>
                          d.gateway_id === g.id && d.habitat_id === room.id,
                      )
                      .map((d) => (
                        <div
                          className={
                            "stack panel device-panel" +
                            (deviceId === d.id ? " is-target" : "")
                          }
                          key={d.id}
                          {...hit(d.id === deviceId)}
                        >
                          <div className="line between device-head">
                            <div className="device-name">
                              <span className="device-icon">
                                <FleetIcon type={d.type} />
                              </span>
                              <div>
                                <h3>{d.name}</h3>
                                <small>
                                  {devices[d.type]} · {d.id}
                                </small>
                              </div>
                            </div>
                            <Status
                              online={d.online}
                              disconnected={notConnected}
                            />
                          </div>
                          <div className="line">
                            {d.capabilities.map((cap: string) => (
                              <span key={cap} className="tag quiet">
                                {capability[cap]}
                              </span>
                            ))}
                          </div>
                          <small>最近上报 {time(d.last_seen_ms)}</small>
                          {notConnected || !d.online ? (
                            <details>
                              <summary>历史上报</summary>
                              {values(d.readings) ? (
                                <Readings row={d} />
                              ) : (
                                <small>暂无历史读数</small>
                              )}
                            </details>
                          ) : (
                            <Readings row={d} />
                          )}
                          {canMaintain && navigate && (
                            <div className="line between">
                              <small className={d.asset_due ? "due" : ""}>
                                {d.asset_id
                                  ? "实物编号 " + d.asset_id
                                  : "尚未关联实物"}
                              </small>
                              {toLedger(room, d)}
                            </div>
                          )}
                          {operate &&
                            d.capabilities
                              .filter(
                                (c: string) =>
                                  c === "env.read" || c === "hopper.level",
                              )
                              .map((c: string) => (
                                <button
                                  key={c}
                                  className="primary"
                                  disabled={busy || notConnected}
                                  onClick={() => probe(d, c)}
                                >
                                  只读测试 · {capability[c]}
                                </button>
                              ))}
                          {!notConnected && reply?.device === d.id && (
                            <p className="message" role="status">
                              测试结果 · {outcomes[reply?.status] ?? "待确认"}
                              {reply?.result && values(reply.result)
                                ? " · " + values(reply.result)
                                : ""}
                            </p>
                          )}
                          <Commands row={d} />
                          {controls(d)}
                          {d.type === "camera" && (
                            <div className="stack divider">
                              <div className="line between">
                                <strong>直播机位</strong>
                                {admin &&
                                  streams.filter(
                                    (s) => s.habitat_id === room.id,
                                  ).length < 2 && (
                                    <button onClick={() => add("stream", d.id)}>
                                      新增机位
                                    </button>
                                  )}
                              </div>
                              {streams
                                .filter((s) => s.device_id === d.id)
                                .map((s) => (
                                  <div key={s.id} className="group divider">
                                    <div className="line">
                                      <strong>{s.name}</strong>
                                      {s.is_default && (
                                        <span className="tag">默认</span>
                                      )}
                                    </div>
                                    <div className="line">
                                      <span>
                                        {s.source === "wide"
                                          ? "全景"
                                          : "喂食器特写"}
                                      </span>
                                      {s.enabled ? (
                                        <Status
                                          online={s.online}
                                          disconnected={notConnected}
                                        />
                                      ) : (
                                        <span className="tag quiet">
                                          已停用
                                        </span>
                                      )}
                                    </div>
                                    {controls(s)}
                                  </div>
                                ))}
                              {!streams.some((s) => s.device_id === d.id) && (
                                <small>暂无机位</small>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                  </div>
                  {!equipment.some((d) => d.gateway_id === g.id) && (
                    <small>此网关还没有设备。</small>
                  )}
                </section>
              ))}
            {!gateways.some((g) => g.habitat_id === room.id) && (
              <Empty
                title="尚未配置网关"
                note={admin ? "先为这间小屋创建网关，再注册设备。" : undefined}
              />
            )}
          </div>
        ) : (
          <Empty title="暂无小屋" />
        ))}
      {tab === "告警" && !invalidScope && (
        <>
          <div className="filters">
            <select
              value={alertRoom}
              aria-label="筛选告警小屋"
              onChange={(e) => setAlertRoom(e.target.value)}
            >
              <option value="">全部小屋与缸</option>
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {path(r)} / {r.name}
                </option>
              ))}
            </select>
            {alertRoom && (
              <button onClick={() => go("小屋", alertRoom)}>返回小屋</button>
            )}
          </div>
          <div className="line between toolbar">
            <div className="actions">
              <button aria-pressed={!history} onClick={() => archive(false)}>
                当前告警
              </button>
              <button aria-pressed={history} onClick={() => archive(true)}>
                已恢复
              </button>
            </div>
            <button onClick={() => void refresh()} disabled={busy}>
              更新状态
            </button>
          </div>
          {!selected.length && (
            <Empty title={history ? "还没有恢复记录" : "暂无进行中的告警"} />
          )}
          <div className="cards-grid">
            {selected.map((a) => (
              <section key={a.id} className="stack">
                <div className="line between">
                  <span
                    className={a.level === "critical" ? "tag bad" : "tag warn"}
                  >
                    {a.level === "critical" ? "紧急" : "提醒"}
                  </span>
                  <span className="caption">
                    {a.closed_ms != null
                      ? "已恢复"
                      : a.ack_ms != null
                        ? "已确认，待恢复"
                        : "待确认"}
                  </span>
                </div>
                <div>
                  <h2>{alarms[a.kind] ?? "设备异常"}</h2>
                  <p>
                    {a.room.name}
                    {a.room.pet ? " · " + a.room.pet : ""}
                  </p>
                </div>
                <div>
                  <p className="caption">触发 {time(a.opened_ms)}</p>
                  {a.reminder_ms != null && (
                    <p className="caption">已模拟发送值班提醒</p>
                  )}
                  {a.ack_ms != null && (
                    <p className="caption">确认 {time(a.ack_ms)}</p>
                  )}
                  {a.closed_ms != null && (
                    <p className="caption">恢复 {time(a.closed_ms)}</p>
                  )}
                </div>
                <div className="actions">
                  {a.closed_ms == null && a.ack_ms == null && (
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        change(
                          "ackFleetAlert",
                          {},
                          a.id,
                          "已确认告警，恢复前仍会显示在列表中。",
                        )
                      }
                    >
                      确认告警
                    </button>
                  )}
                  <button onClick={() => go("设备与机位", a.room.id)}>
                    查看设备
                  </button>
                </div>
              </section>
            ))}
          </div>
        </>
      )}
      {tab === "场地" && !invalidScope && (
        <div className="stack">
          <div className="line between">
            <h2>场地与园区</h2>
            {admin && (
              <button className="primary" onClick={() => add("site")}>
                新增场地
              </button>
            )}
          </div>
          {!sites.length && <Empty title="暂无场地" />}
          {sites.map((site) => (
            <section key={site.id} className="stack">
              <div className="line between">
                <div>
                  <h2>{site.name}</h2>
                  <small>
                    {site.region} · {site.timezone}
                  </small>
                </div>
                {controls(site)}
              </div>
              {admin && (
                <div>
                  <button onClick={() => add("zone", site.id)}>新增园区</button>
                </div>
              )}
              {zones
                .filter((z) => z.site_id === site.id)
                .map((z) => (
                  <div key={z.id} className="panel">
                    <div className="line between">
                      <div>
                        <h3>{z.name}</h3>
                        <small>{z.species_group}</small>
                      </div>
                      {controls(z)}
                    </div>
                    {admin && (
                      <button
                        className="subtle"
                        onClick={() => add("habitat", z.id)}
                      >
                        ＋ 新增小屋
                      </button>
                    )}
                    {rooms
                      .filter((r) => r.zone_id === z.id)
                      .map((r) => (
                        <div
                          className={
                            "row" + (scope === r.id ? " is-target" : "")
                          }
                          key={r.id}
                          {...hit(scope === r.id)}
                        >
                          <div>
                            <strong>{r.name}</strong>
                            <p className="caption">
                              {kinds[r.kind] ?? r.kind} · {r.pet ?? "暂无住户"}
                            </p>
                          </div>
                          <div className="actions">
                            <button onClick={() => go("小屋", r.id)}>
                              进入小屋
                            </button>
                            <button onClick={() => go("设备与机位", r.id)}>
                              查看设备
                            </button>
                            {controls(r)}
                          </div>
                        </div>
                      ))}
                  </div>
                ))}
            </section>
          ))}
        </div>
      )}
      {editor && (
        <FleetEditor
          editor={editor}
          rows={rows}
          busy={busy}
          error={problem}
          close={() => {
            edit(null);
            fail("");
          }}
          save={change}
        />
      )}
    </div>
  );
}

type EditorProps = {
  editor: Editor;
  rows: Row[];
  busy: boolean;
  error: string;
  close: () => void;
  save: (
    op: keyof typeof operations,
    payload: Row,
    id?: string,
    success?: string,
  ) => void;
};
function FleetEditor({
  editor: { mode, row },
  rows,
  busy,
  error,
  close,
  save,
}: EditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const entity: Kind = row.entity;
  const parent = parents[entity];
  const owner =
    parent &&
    rows.find((r) => r.entity === parent && r.id === row[parent + "_id"]);
  const creating = mode === "create";
  const used = (k: string) =>
    rows.some(
      (d) =>
        d.entity === "device" &&
        d.gateway_id === row.gateway_id &&
        d.id !== row.id &&
        d.capabilities.includes(k),
    );
  const available = (type: string) => caps[type].filter((c) => !used(c));
  const deviceType =
    row.type ?? Object.keys(caps).find((t) => available(t).length) ?? "sensor";
  const occupied = (source: string) =>
    rows.some(
      (s) =>
        s.entity === "stream" &&
        s.habitat_id === owner?.habitat_id &&
        s.id !== row.id &&
        s.source === source,
    );
  const [type, setType] = useState<string>(deviceType);
  const [skills, choose] = useState<string[]>(
    row.capabilities ?? available(deviceType),
  );
  const [source, setSource] = useState(
    row.source ?? (occupied("wide") ? "feeder" : "wide"),
  );
  const [enabled, enable] = useState(row.enabled ?? true);
  const [primary, prefer] = useState(
    row.is_default ??
      !rows.some(
        (s) =>
          s.entity === "stream" &&
          s.habitat_id === owner?.habitat_id &&
          s.is_default,
      ),
  );
  const noCapability =
    mode !== "remove" && entity === "device" && !skills.length;
  const label = nouns[entity];
  const title =
    mode === "rules"
      ? "设置告警规则"
      : (creating ? "新增" : mode === "edit" ? "编辑" : "删除") + label;
  useEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  const text = (
    key: string,
    name: string,
    example?: string,
    initial?: string,
  ) => (
    <label>
      {name}
      <input
        name={key}
        placeholder={example}
        maxLength={key === "timezone" ? 64 : 48}
        required
        defaultValue={row[key] ?? initial ?? ""}
      />
    </label>
  );
  return (
    <dialog
      ref={dialog}
      aria-labelledby="fleet-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="line between">
        <h2 id="fleet-title">{title}</h2>
        <button
          className="subtle"
          aria-label="关闭"
          disabled={busy}
          onClick={close}
        >
          ✕
        </button>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || noCapability) return;
          const form = new FormData(e.currentTarget);
          const field = (k: string) => String(form.get(k) ?? "").trim();
          const core = {
            entity,
            id: creating ? field("id") : row.id,
            revision: row.revision,
          };
          if (mode === "remove")
            return save("removeFleet", core, undefined, "已删除" + row.name);
          if (mode === "rules")
            return save(
              "fleetRules",
              {
                offline_seconds: Number(field("offline")),
                low_percent: Number(field("low")),
              },
              row.id,
              "已更新" + row.name + "的告警规则",
            );
          const body: Row = { ...core, name: field("name") };
          if (parent) body[parent + "_id"] = row[parent + "_id"];
          switch (entity) {
            case "site":
              body.region = field("region");
              body.timezone = field("timezone");
              break;
            case "zone":
              body.species_group = field("species_group");
              break;
            case "habitat":
              body.kind = field("kind");
              break;
            case "device":
              body.type = type;
              body.capabilities = skills;
              break;
            case "stream":
              body.source = source;
              body.enabled = enabled;
              body.is_default = primary;
              break;
          }
          save(
            "saveFleet",
            body,
            undefined,
            (creating ? "已新增" : "已更新") + body.name,
          );
        }}
      >
        {mode === "remove" ? (
          <div className="stack">
            <p>确认删除「{row.name}」？</p>
            <p className="message warn">
              此操作无法撤销，编号也不能再次使用。有关联记录时，请先处理关联项。
            </p>
          </div>
        ) : mode === "rules" ? (
          <>
            <p>{row.name}</p>
            <label>
              离线判定时间（秒）
              <input
                name="offline"
                type="number"
                inputMode="numeric"
                required
                min={20}
                max={55}
                defaultValue={row.rules.offline_seconds}
              />
            </label>
            <small>连续 20–55 秒没有收到上报时触发。</small>
            <label>
              料仓低余量阈值（%）
              <input
                name="low"
                type="number"
                inputMode="numeric"
                required
                min={10}
                max={50}
                defaultValue={row.rules.low_percent}
              />
            </label>
            <small>可设置为 10%–50%。补料任务仍以低于 20% 为准。</small>
          </>
        ) : (
          <>
            {parent && (
              <p className="caption">
                所属{nouns[parent]} · {owner?.name}
              </p>
            )}
            {creating ? (
              <>
                <label>
                  编号
                  <input
                    name="id"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    minLength={2}
                    maxLength={48}
                    pattern="[a-z][a-z0-9\-]{1,47}"
                    title="首位为小写字母，仅使用小写字母、数字和短横线。"
                  />
                </label>
                <small>
                  首位为小写字母，共 2–48 位。可用数字和短横线，保存后不能更改。
                </small>
              </>
            ) : (
              <small>编号 · {row.id}</small>
            )}
            {text("name", "名称")}
            {entity === "site" && (
              <>
                {text("region", "所在地区", "只填大致地区")}
                {text("timezone", "时区", "例如 Asia/Shanghai", "UTC")}
              </>
            )}
            {entity === "zone" &&
              text("species_group", "物种分组", "例如 水栖")}
            {entity === "habitat" && text("kind", "小屋类型", "例如 水陆缸")}
            {entity === "device" && (
              <>
                <label>
                  设备类型
                  <select
                    value={type}
                    disabled={!creating}
                    onChange={(e) => {
                      setType(e.target.value);
                      choose(available(e.target.value));
                    }}
                  >
                    {Object.entries(devices).map(([key, name]) => (
                      <option
                        key={key}
                        value={key}
                        disabled={!available(key).length}
                      >
                        {name}
                        {!available(key).length ? "（能力已分配）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <fieldset>
                  <legend>设备能力</legend>
                  {caps[type].map((c) => (
                    <label key={c} className="check">
                      <input
                        type="checkbox"
                        checked={skills.includes(c)}
                        disabled={used(c)}
                        onChange={(e) =>
                          choose(
                            e.target.checked
                              ? [...skills, c]
                              : skills.filter((s) => s !== c),
                          )
                        }
                      />
                      {capability[c]}
                      {used(c) ? "（已分配）" : ""}
                    </label>
                  ))}
                </fieldset>
                {noCapability ? (
                  <p className="message warn">至少选择一项可用能力。</p>
                ) : (
                  <small>
                    每项能力只能分配给同一小屋的一台设备。测试只会读取数据。
                  </small>
                )}
              </>
            )}
            {entity === "stream" && (
              <>
                <label>
                  模拟画面来源
                  <select
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                  >
                    <option value="wide" disabled={occupied("wide")}>
                      全景
                    </option>
                    <option value="feeder" disabled={occupied("feeder")}>
                      喂食器特写
                    </option>
                  </select>
                </label>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => {
                      enable(e.target.checked);
                      if (!e.target.checked) prefer(false);
                    }}
                  />
                  启用机位
                </label>
                <label className="check">
                  <input
                    type="checkbox"
                    disabled={!enabled}
                    checked={primary}
                    onChange={(e) => prefer(e.target.checked)}
                  />
                  设为默认机位
                </label>
                <small>设为默认后，将替换这间小屋原来的默认机位。</small>
              </>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="message bad">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            type="submit"
            className={mode === "remove" ? "danger" : "primary"}
            disabled={
              busy ||
              noCapability ||
              (entity === "stream" && mode !== "remove" && occupied(source))
            }
          >
            {mode === "remove" ? "确认删除" : "保存"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
