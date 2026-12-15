import React, { useEffect, useRef, useState } from "react";
import type {
  WaterDesk,
  WaterRun,
  WaterSettings,
  WaterState,
} from "../../../packages/contracts/water-change";
import type { Desk } from "./SupportCommon";
import "./unit-water.css";

type Bound = NonNullable<WaterDesk["unit"]>;
type Props = { desk: Desk; unit: string; name: string };
const phases: Record<WaterState["phase"], string> = {
  locked: "已锁定",
  idle: "待机",
  drain: "排水中",
  settle: "等待水面稳定",
  fill: "补水中",
  done: "换水完成",
  fault: "故障锁定",
};
const outcomes: Record<WaterRun["status"], string> = {
  queued: "等待下发",
  sent: "等待控制器确认",
  running: "执行中",
  done: "换水完成",
  stopped: "已停止",
  fault: "故障中止",
  unknown: "结果待核实",
  skipped: "已跳过",
  cancelled: "已取消",
};
const reasons: Record<string, string> = {
  leak_1: "漏水探头 1 检测到积水",
  leak_2: "漏水探头 2 检测到积水",
  tank_high: "缸内防溢浮球触发",
  fresh_low: "新水桶缺水",
  waste_high: "废水桶已满",
  level_conflict: "高低水位读数矛盾",
  level_unstable: "水位读数不稳定",
  drain_timeout: "排水超时",
  fill_timeout: "补水超时",
  heartbeat_timeout: "控制器通信超时",
  stopped: "已触发紧急停泵",
  offline: "控制器离线",
  not_ready: "启动条件未满足",
  busy: "已有任务在执行",
  expired: "指令已过期",
  repaired: "控制器已重新绑定",
  unpaired: "控制器已解绑",
  interrupted: "换水中断",
  unconfirmed: "未收到执行确认",
  stopping: "正在等待停泵",
};
const issues: Record<string, string> = {
  WATER_INSTALLATION:
    "请核对套装启用状态和控制器的选用、入库、检测及安装记录。",
  WATER_STALE: "设备或设置已变化，请核对最新状态。",
  WATER_BUSY: "换水任务尚未结束，请先核对执行记录。",
  WATER_NOT_READY: "控制器暂不允许启动，请核对现场状态和两次换水的间隔。",
  WATER_CONFLICT: "控制器绑定或任务状态已变化，请核对最新记录。",
  WATER_UNVERIFIED: "请先完成现场联调和安全核验。",
};
const clock = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: "Asia/Shanghai",
});
const reason = (code: string) => reasons[code] ?? "请现场核对（" + code + "）";
const running = (s: WaterState | null) =>
  !!s && (s.drain || s.fill || ["drain", "settle", "fill"].includes(s.phase));

function Sensors({ state }: { state: WaterState | null }) {
  const signals: [string, boolean | undefined, string, string, boolean?][] = [
    ["低水位探头", state?.lowWet, "有水", "无水", false],
    ["高水位探头", state?.highWet, "有水", "无水", false],
    ["防溢浮球", state?.tankHigh, "超高水位", "未触发"],
    ["新水桶", state?.freshLow, "缺水", "高于下限"],
    ["废水桶", state?.wasteHigh, "已满", "未满"],
    ["漏水探头 1", state?.leak1, "检测到水", "干燥"],
    ["漏水探头 2", state?.leak2, "检测到水", "干燥"],
  ];
  return (
    <dl className="water-sensors" aria-label="换水传感器">
      {signals.map(([label, value, yes, no, alarm = true]) => (
        <div
          key={label}
          data-alarm={alarm && value}
          data-missing={value === undefined}
        >
          <dt>{label}</dt>
          <dd>{value === undefined ? "无读数" : value ? yes : no}</dd>
        </div>
      ))}
    </dl>
  );
}

function History({ rows }: { rows: WaterRun[] }) {
  return (
    <div className="water-history">
      <h4>
        换水记录 <small>北京时间</small>
      </h4>
      {!rows.length ? (
        <small>暂无换水记录</small>
      ) : (
        <ol>
          {rows.map((r) => (
            <li key={r.id}>
              <time dateTime={new Date(r.at).toISOString()}>
                {clock.format(r.at)}
              </time>
              <span>{r.source === "schedule" ? "定时" : "手动"}</span>
              <strong
                data-alarm={r.status === "fault" || r.status === "unknown"}
              >
                {outcomes[r.status]}
              </strong>
              <span>
                {r.elapsedMs ? (r.elapsedMs / 1000).toFixed(1) + " 秒" : "—"}
              </span>
              <span>{r.reason && reason(r.reason)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function UnitWater(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="kit-card unit-water"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>自动换水</summary>
      {open && <WaterPanel {...props} />}
    </details>
  );
}

function WaterPanel({ desk, unit, name }: Props) {
  const [data, show] = useState<WaterDesk>();
  const [stale, setStale] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [cycle, setCycle] = useState(0);
  const [busy, setBusy] = useState("");
  const [notice, notify] = useState<{ text: string; error?: boolean }>();
  const [asset, select] = useState("");
  const [config, setConfig] = useState<{ revision: number; json: string }>();
  const [draft, edit] = useState<{
    revision: number;
    settings: WaterSettings;
  }>();
  const [confirm, ask] = useState<{ revision: number; boot: string }>();
  const action = useRef(0);
  const refresh = () => setCycle((v) => v + 1);
  function refreshManually() {
    if (!notice?.error) notify(undefined);
    refresh();
  }

  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => notify(undefined), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    let active = true;
    let poll: ReturnType<typeof setTimeout>;
    let timeout: ReturnType<typeof setTimeout>;
    async function read() {
      timeout = setTimeout(() => {
        if (active) setStale(true);
      }, 6000);
      try {
        const result: WaterDesk = await desk.api(
          "unitWaterRead",
          undefined,
          unit,
        );
        if (active) {
          show(result);
          setStale(false);
          setSyncing(false);
        }
      } catch {
        if (active) setStale(true);
      } finally {
        clearTimeout(timeout);
        if (active) poll = setTimeout(read, 2500);
      }
    }
    void read();
    return () => {
      active = false;
      clearTimeout(poll);
      clearTimeout(timeout);
    };
  }, [unit, desk.reload, cycle]);

  const u = data?.unit;
  const live = !stale && u?.online ? u.state : null;
  const settings = draft?.settings ?? u?.settings;
  const outdated = !!draft && draft.revision !== u?.revision;
  const working =
    running(live) ||
    !!u?.history.some((r) => ["queued", "sent", "running"].includes(r.status));
  const cannotPair =
    syncing || stale || !!busy || !!(u?.online && (working || u.stopPending));
  const canUnpair =
    !cannotPair &&
    !draft &&
    !!u &&
    (!u.online || live?.phase === "locked" || live?.phase === "fault");
  const frozen = cannotPair || working || !!u?.stopPending;
  const conflict = live?.highWet && !live.lowWet;
  const canVerify =
    !!u?.installed &&
    u.enabled &&
    !!live &&
    !live.fault &&
    (live.phase === "idle" || live.phase === "done") &&
    !conflict &&
    !live.tankHigh &&
    !live.freshLow &&
    !live.wasteHigh &&
    !live.leak1 &&
    !live.leak2;
  const canStart =
    !frozen && !draft && !!u?.canStart && canVerify && !!live?.ready;
  const currentConfirm =
    canStart &&
    confirm &&
    confirm.boot === live?.boot &&
    confirm.revision === u?.revision;
  const blockedSave =
    frozen || !draft || outdated || (draft.settings.commissioned && !canVerify);
  const selected = asset || u?.asset || "";
  useEffect(() => {
    if (!currentConfirm) ask(undefined);
  }, [currentConfirm]);
  useEffect(() => {
    // Another administrator may have removed the controller while we were editing.
    if (u === null) {
      setConfig(undefined);
      edit(undefined);
      select("");
    }
  }, [u]);

  // A stop must never queue behind an earlier save/start request in this browser.
  async function submit(
    kind:
      | "unitWaterPair"
      | "unitWaterUnpair"
      | "unitWaterStart"
      | "unitWaterStop"
      | "unitWaterSave",
    body: object,
  ) {
    if (busy && kind !== "unitWaterStop") return;
    const id = ++action.current;
    setBusy(kind);
    notify(undefined);
    ask(undefined);
    try {
      const result = await desk.api(kind, body, unit);
      if (action.current !== id) return;
      if (kind === "unitWaterPair") {
        setConfig({
          revision: result.revision,
          json: JSON.stringify(
            {
              water_change: {
                endpoint: new URL(result.endpoint, location.origin).href,
                key: result.key,
                enabled: false,
              },
            },
            null,
            2,
          ),
        });
        select("");
      } else if (kind === "unitWaterUnpair") {
        setConfig(undefined);
        select("");
      }
      edit(undefined);
      const messages = {
        unitWaterStart: "单次换水已提交，请查看控制器回报。",
        unitWaterStop: "已提交紧急停泵并关闭定时，请核实现场两台泵均已停止。",
        unitWaterPair: "已生成采集机配置，请保存后再收起面板。",
        unitWaterUnpair: "控制器已解绑，旧密钥已失效。换水记录保留在原单元。",
        unitWaterSave: "换水设置已保存。",
      };
      notify({ text: messages[kind] });
    } catch (error) {
      if (action.current !== id) return;
      notify({
        error: true,
        text:
          kind === "unitWaterStop"
            ? "停泵请求未确认，请立即在现场停泵并核对水位。"
            : (issues[(error as Error).message] ??
              "提交结果未确认，请先核对状态和换水记录，避免重复操作。"),
      });
    } finally {
      if (action.current === id) {
        setBusy("");
        setSyncing(true);
        refresh();
      }
    }
  }

  function change(patch: Partial<WaterSettings>) {
    if (!u || !settings) return;
    const next = { ...settings, ...patch };
    if (!next.scheduled) {
      next.days = u.settings.days;
      next.time = u.settings.time;
    }
    edit({ revision: draft?.revision ?? u.revision, settings: next });
  }

  const pair = (
    <div className="stack tight">
      <div className="flow water-pair">
        <label>
          换水控制器
          <select
            value={selected}
            disabled={cannotPair}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">选择 ESP32 实物编号</option>
            {data?.assets.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </label>
        <button
          className={u ? "" : "major"}
          disabled={cannotPair || !!draft || !data?.assets.includes(selected)}
          onClick={() => {
            if (
              u &&
              !window.confirm(
                "重新绑定将废止现有密钥、清空换水设置。请在现场断开两台泵的电源，确认均已停止后再继续。已断电并确认重新绑定？",
              )
            )
              return;
            void submit("unitWaterPair", {
              revision: u?.revision ?? 0,
              asset: selected,
            });
          }}
        >
          {u ? "重新绑定" : "绑定控制器"}
        </button>
      </div>
      {!data?.assets.length && (
        <small>
          请先在设备台账为
          ESP32（GH-003）登记入库、检测正常，并在本单元套装中选用。
        </small>
      )}
    </div>
  );

  return (
    <div className="stack">
      {stale && (
        <p role="alert" className="note bad">
          无法读取最新状态，暂不能启动。请在现场确认两台泵已停止。
        </p>
      )}
      {notice && (
        <p
          role={notice.error ? "alert" : "status"}
          className={notice.error ? "note bad" : "note"}
        >
          {notice.text}
        </p>
      )}
      {!data && !stale && <p>正在读取换水控制器…</p>}
      {!data && stale && (
        <div className="flow between">
          <button onClick={refresh}>重新读取换水状态</button>
          <button
            className="danger"
            disabled={busy === "unitWaterStop"}
            onClick={() => void submit("unitWaterStop", {})}
          >
            紧急停泵
          </button>
        </div>
      )}
      {data && !u && (
        <>
          <div className="flow between">
            <strong>{name} · 未绑定换水控制器</strong>
            <button onClick={refreshManually}>刷新换水状态</button>
          </div>
          {pair}
        </>
      )}
      {config && config.revision === u?.revision && (
        <div className="stack tight water-credentials">
          <label>
            缸边采集机配置（密钥仅显示一次）
            <textarea
              readOnly
              rows={7}
              value={config.json}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          <small>
            将 water_change
            字段加入本单元采集机的私有配置，保留原串口和水温设置。初始为只读模式，确认现场保护有效后再启用。
          </small>
          <div className="flow">
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(config.json);
                  notify({ text: "换水配置已复制，请妥善保存密钥。" });
                } catch {
                  notify({
                    error: true,
                    text: "无法访问剪贴板，请点选配置文本并手动复制。",
                  });
                }
              }}
            >
              复制换水配置
            </button>
            <button
              onClick={() => {
                setConfig(undefined);
                notify(undefined);
              }}
            >
              已保存，隐藏密钥
            </button>
          </div>
        </div>
      )}
      {u && settings && (
        <>
          <div className="water-heading flow between">
            <div className="stack tight">
              <div className="flow">
                <strong>{name}</strong>
                <span className={"pill " + (live ? "" : "neutral")}>
                  {stale
                    ? "状态未知"
                    : u.online
                      ? "在线"
                      : u.observed
                        ? "离线"
                        : "等待首次上报"}
                </span>
                {live && (
                  <span
                    className={
                      "pill " + (live.fault ? "bad" : live.ready ? "" : "attn")
                    }
                  >
                    {phases[live.phase]}
                    {running(live) &&
                      " · " + (live.elapsedMs / 1000).toFixed(1) + " 秒"}
                  </span>
                )}
                {u.stopPending && <span className="pill bad">停泵待确认</span>}
              </div>
              <small>
                {u.asset}
                {u.observed > 0 &&
                  " · 上次上报 " + clock.format(u.observed) + "（北京时间）"}
              </small>
            </div>
            <div className="flow">
              <button onClick={refreshManually}>刷新换水状态</button>
              <button
                className="danger"
                disabled={busy === "unitWaterStop"}
                onClick={() => void submit("unitWaterStop", {})}
              >
                紧急停泵
              </button>
            </div>
          </div>
          {u.stopPending && (
            <p role="alert" className="note bad">
              尚未收到控制器停泵确认。请立即到现场核对两台泵，必要时现场停泵。
            </p>
          )}
          {live?.fault && (
            <p role="alert" className="note bad">
              {reason(live.fault)}。请先确认停泵并排除故障，再在缸边执行 --arm
              解除锁定。
            </p>
          )}
          {conflict && !live?.fault && (
            <p role="alert" className="note bad">
              高低水位读数矛盾，请在现场核对探头位置和接线。
            </p>
          )}
          <div className="water-output flow">
            <strong>控制器输出</strong>
            {(["drain", "fill"] as const).map((key) => (
              <span key={key} data-on={live?.[key]}>
                {key === "drain" ? "排水泵" : "补水泵"} ·{" "}
                {live ? (live[key] ? "开" : "关") : "未知"}
              </span>
            ))}
            {!stale && u.water.length ? (
              u.water.map((sample, index) => (
                <span
                  key={sample.asset}
                  title={
                    sample.asset +
                    " · 采于 " +
                    clock.format(sample.at) +
                    "（北京时间）"
                  }
                >
                  水温{u.water.length > 1 ? index + 1 : ""}{" "}
                  {sample.celsius.toFixed(1)} °C
                </span>
              ))
            ) : (
              <span className="muted">
                {stale ? "水温未知" : "水温 · 近 30 秒无读数"}
              </span>
            )}
            {live?.airC != null && <span>空气 {live.airC.toFixed(1)} °C</span>}
            {live?.humidity != null && (
              <span>湿度 {live.humidity.toFixed(1)}%</span>
            )}
          </div>
          <Sensors state={live} />
          <div className="water-actions stack tight">
            {!u.installed && (
              <small>请先在设备台账完成安装，并启用本单元套装。</small>
            )}
            {!u.settings.commissioned && (
              <small>
                待联调，请核对排补水方向、独立断泵保护、防虹吸和两路漏水探头。
              </small>
            )}
            {u.online && !u.enabled && (
              <small>缸边采集机为只读模式，请在现场核验后启用换水控制。</small>
            )}
            {live?.phase === "locked" && !live.fault && (
              <small>请在缸边核验后执行 --arm 解除锁定。</small>
            )}
            {!live && (
              <small>
                没有实时读数，不能发起换水。网络中断时请直接在现场停泵。
              </small>
            )}
            {canVerify && !working && !live?.ready && (
              <small>
                {live?.lowWet && live.highWet
                  ? "等待水位稳定或换水间隔结束。"
                  : "请先确认水位已到高位探头，高低两只探头均需检测到水。"}
              </small>
            )}
            <div className="flow between">
              <small>
                {draft
                  ? "有未保存的设置，请先保存或放弃修改。"
                  : working
                    ? "正在处理换水任务，请核对下方记录。"
                    : "相邻换水至少间隔 15 分钟。紧急停泵会锁定控制器并关闭定时。"}
              </small>
              {!currentConfirm ? (
                <button
                  className="major"
                  disabled={!canStart}
                  onClick={() =>
                    live && ask({ revision: u.revision, boot: live.boot })
                  }
                >
                  单次换水
                </button>
              ) : (
                <div className="flow note attn">
                  <b>确认给「{name}」先排水、再补水？</b>
                  <button onClick={() => ask(undefined)}>取消</button>
                  <button
                    className="major"
                    onClick={() =>
                      void submit("unitWaterStart", {
                        ...confirm,
                        request: crypto.randomUUID(),
                      })
                    }
                  >
                    确认启动
                  </button>
                </div>
              )}
            </div>
          </div>
          <form
            className="water-settings stack tight"
            onSubmit={(e) => {
              e.preventDefault();
              if (!blockedSave && draft) void submit("unitWaterSave", draft);
            }}
          >
            <div className="flow between">
              <h4>保护与定时</h4>
              <small>
                {u.settings.scheduled
                  ? u.nextAt
                    ? (u.online ? "下次换水 " : "上次排定 ") +
                      clock.format(u.nextAt) +
                      "（北京时间）"
                    : "定时已开启，等待排期"
                  : "定时未开启"}
              </small>
            </div>
            <fieldset disabled={frozen || outdated}>
              <div className="water-fields">
                {(["drainSec", "fillSec"] as const).map((field) => (
                  <label key={field}>
                    {field === "drainSec" ? "排水" : "补水"}超时（秒）
                    <input
                      type="number"
                      min={3}
                      max={120}
                      required
                      value={settings[field] || ""}
                      onChange={(e) =>
                        change({ [field]: Number(e.target.value) })
                      }
                    />
                  </label>
                ))}
                <label>
                  间隔（天）
                  <input
                    type="number"
                    min={1}
                    max={30}
                    required
                    disabled={!settings.scheduled}
                    value={settings.days || ""}
                    onChange={(e) => change({ days: Number(e.target.value) })}
                  />
                </label>
                <label>
                  北京时间
                  <input
                    type="time"
                    required
                    disabled={!settings.scheduled}
                    value={settings.time}
                    onChange={(e) => change({ time: e.target.value })}
                  />
                </label>
              </div>
              <div className="flow between">
                <label className="tick">
                  <input
                    type="checkbox"
                    checked={settings.commissioned}
                    disabled={!canVerify && !settings.commissioned}
                    onChange={(e) =>
                      change({
                        commissioned: e.target.checked,
                        scheduled: e.target.checked && settings.scheduled,
                      })
                    }
                  />
                  已完成现场联调和安全核验
                </label>
                <label className="tick">
                  <input
                    type="checkbox"
                    checked={settings.scheduled}
                    disabled={
                      !settings.scheduled &&
                      (!settings.commissioned || !canVerify)
                    }
                    onChange={(e) => change({ scheduled: e.target.checked })}
                  />
                  启用定时换水
                </label>
              </div>
            </fieldset>
            <small>
              按实测设置超时上限（3–120 秒），水位到达即停。间隔可选 1–30
              天，首次按下一个指定时刻执行。离线期间错过的换水将跳过，恢复连接后请重新核验。
            </small>
            {outdated && (
              <p role="alert">
                设置已在其他窗口更新。请放弃当前修改后核对新版本。
              </p>
            )}
            <div className="flow">
              <button className="major" type="submit" disabled={blockedSave}>
                保存换水设置
              </button>
              {draft && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => edit(undefined)}
                >
                  放弃换水修改
                </button>
              )}
            </div>
          </form>
          <History rows={u.history} />
          <details>
            <summary>更换控制器或重置密钥</summary>
            <div className="stack tight">
              <small>
                重新绑定或解绑都会立即废止现有密钥、清空换水设置，并保留本单元的换水记录。
              </small>
              {pair}
              <div className="flow between">
                <small>
                  {u.online
                    ? "转移控制器前请先断开两台泵的电源。在线解绑要求已锁定或处于故障状态、两路输出关闭且无换水任务。"
                    : "暂无实时状态。解绑前请在现场断开两台泵的电源，确认均已停止。"}
                </small>
                <button
                  className="danger"
                  disabled={!canUnpair}
                  onClick={() => {
                    if (
                      !window.confirm(
                        `从「${name}」解绑 ${u.asset}？\n解绑会注销密钥、清空设置，保留本单元的换水记录。\n请在现场断开两台泵的电源并确认均已停止。已断电并确认解绑？`,
                      )
                    )
                      return;
                    void submit("unitWaterUnpair", {
                      revision: u.revision,
                      confirmed: true,
                    });
                  }}
                >
                  解绑控制器
                </button>
              </div>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
