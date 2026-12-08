import React, { useRef, useState } from "react";
import { Result, useRead, stamp, type Row } from "./SupportCommon";
import {
  stages,
  modes,
  type Stage,
  type Mode,
  type FarmProps,
} from "./FarmData";
import { AquaticMealReview } from "./AquaticMealReview";
import "./farm.css";
import "./production.css";

const states: Record<string, string> = {
  equipment: "设备未验收、停用或校准到期 · 禁止执行",
  empty: "空缸 · 禁止执行",
  unmapped: "核查住户、设备和设施映射",
  stopped: "暂停中 · 现场核实",
  inspect: "等待现场复测",
  unapproved: "未授权 · 仅观察",
  manual: "已登记 · 仅人工观察",
  authorized: "已授权指定龟粮餐表",
};
const errors: Record<string, string> = {
  AQUATIC_EQUIPMENT_REQUIRED: "核对台账中的设备状态、校准和维保期限。",
  AQUATIC_CHANGED: "缸内数量、阶段或设备已变化，请刷新后重新核查。",
  AQUATIC_NOT_READY: "当前状态不允许授权，请检查现场观察、设备映射和停用签收。",
  AQUATIC_BINDING: "请先核对该住户的养护餐表和饲料授权。",
  AQUATIC_STOP_REQUIRED: "请先隔离并确认网关停用。失联时请现场接管。",
  INVALID_OBSERVATION_TIME: "记录时间不能晚于服务器时间，请检查设备时钟。",
};
const water = [
  ["water_a_c", "水温 A（℃）"],
  ["water_b_c", "水温 B（℃）"],
];
const turtle = [
  ["air_c", "空气温度（℃）"],
  ["humidity_percent", "空气湿度（%）"],
  ["basking_ir_c", "晒点红外温度（℃）"],
  ["uv_index", "紫外线指数（UVI）"],
];
const fish = [
  ["ammonia_mg_l", "氨（mg/L）"],
  ["nitrite_mg_l", "亚硝酸盐（mg/L）"],
  ["tds_mg_l", "溶解性总固体（mg/L）"],
];
const reading: Record<string, string> = {
  ok: "正常",
  low: "偏低",
  unknown: "未核实",
  clear: "无漏水",
  detected: "漏水",
  verified: "实测有流量",
  stopped: "停流",
};

function Tank({
  desk,
  r,
  again,
}: {
  desk: FarmProps;
  r: Row;
  again: () => void;
}) {
  const isFish = r.kind === "fish",
    mayEdit = ["vet", "admin"].includes(desk.role),
    mayRecord = mayEdit || desk.role === "keeper";
  const fields = [...water, ...(isFish ? fish : turtle)];
  const [message, tell] = useState(""),
    [pending, wait] = useState(false);
  const key = useRef({ hash: "", id: "", at: 0 });
  const latest = r.observation?.detail;
  const missingAck =
    r.gateway_id &&
    (!r.online ||
      !r.last_seen_ms ||
      Date.now() - Number(r.last_seen_ms) > 30000 ||
      r.ack_version !== r.gateway_version);
  const hazard = !r.observation?.unsafe
    ? null
    : latest.leak === "detected"
      ? "现场漏水，请立即到场隔离并核查共用水路。"
      : latest.water_level === "low"
        ? "水位偏低，请到场核实水路与过滤设备。"
        : latest.flow === "stopped"
          ? "已报告停流，请立即核查实际流量和独立增氧设备。"
          : latest.sensor_fault
            ? "探头异常或断开，请现场复查。"
            : "现场读数不完整，请复测后再授权。";
  async function send(op: Parameters<typeof desk.api>[0], data: Row) {
    if (pending || desk.busy) return;
    const hash = JSON.stringify([op, r.id, data]);
    if (key.current.hash !== hash)
      key.current = { hash, id: crypto.randomUUID(), at: Date.now() };
    wait(true);
    tell("");
    try {
      await desk.api(
        op,
        {
          ...data,
          ...(op === "recordAquaticObservation"
            ? { observed_ms: key.current.at }
            : {}),
          ...(op === "revokeAquaticCare" ? {} : { request_id: key.current.id }),
        },
        r.id,
      );
      key.current.hash = "";
      again();
    } catch (e) {
      const msg = (e as Error).message;
      tell(errors[msg] ?? msg);
    } finally {
      wait(false);
    }
  }
  const busy = pending || desk.busy;
  return (
    <article className="pane stack">
      <div className="flow between">
        <strong>{r.name}</strong>
        <small>
          {modes[r.mode as Mode]} · {isFish ? "鱼缸" : "龟缸"}
        </small>
      </div>
      <div>
        {r.species} · {stages[r.stage as Stage]} · {r.quantity}{" "}
        {isFish ? "尾" : "只"} · 版本 {r.revision}
      </div>
      <strong>{states[r.status]}</strong>
      {hazard && <p role="alert">{hazard}</p>}
      <small>
        网关 {r.gateway_id ?? "未关联"} · 设备 {r.device_id ?? "未登记"}
        {r.device_revision ? " · 设备版本 " + r.device_revision : ""}
        <br />
        最后联系 {stamp(r.last_seen_ms)}
      </small>
      {r.valid_until_ms != null && (
        <small>设备验收有效至 {stamp(r.valid_until_ms)}</small>
      )}
      {r.stop_required && (
        <p className="note bad">
          {missingAck && "尚未确认网关签收。"}
          变更前须先停用并核对签收。失联时到场隔离，切勿补发。
        </p>
      )}
      {r.previous && (
        <small>
          上次撤销 {stamp(r.previous.at_ms)} ·{" "}
          {(
            {
              "tank-changed": "缸内档案变更",
              "asset-changed": "设备或设施变更",
              "equipment-changed": "设备台账变更",
              "unsafe-observation": "现场异常或资料缺失",
            } as Row
          )[r.previous.reason] ?? r.previous.reason}
        </small>
      )}
      {latest && (
        <details>
          <summary>最近手测 · {stamp(r.observation.observed_ms)}</summary>
          <div className="stack tight">
            <span>
              {latest.source} · 水位{reading[latest.water_level]} ·{" "}
              {reading[latest.leak]}
              {isFish ? " · " + reading[latest.flow] : ""}
              {latest.sensor_fault ? " · 探头异常" : ""}
            </span>
            {fields.map(([k, label]) => (
              <small key={k}>
                {label} · {latest[k] ?? "未测"}
              </small>
            ))}
          </div>
        </details>
      )}
      {mayRecord && (
        <details>
          <summary>记录现场手测</summary>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const data: Row = {
                kind: r.kind,
                revision: r.revision,
                source: f.get("source"),
                leak: f.get("leak"),
                water_level: f.get("water_level"),
                sensor_fault: f.has("sensor_fault"),
              };
              if (isFish) data.flow = f.get("flow");
              for (const [k] of fields)
                if (f.get(k) !== "") data[k] = Number(f.get(k));
              void send("recordAquaticObservation", data);
            }}
          >
            <small>
              未测项留空。双水温、水位、漏水{isFish ? "和实际流量" : ""}
              未核实或探头异常会撤销当前授权。
              {isFish
                ? "通电不代表水流，TDS 无法代替氨和亚硝酸盐检测。"
                : "红外温度和紫外线强度分开记录。"}
            </small>
            {fields.map(([k, label]) => (
              <label key={k}>
                {label}
                <input
                  name={k}
                  type="number"
                  step="any"
                  inputMode="decimal"
                  min={k.endsWith("_c") ? -100 : 0}
                  max={
                    k.endsWith("_c")
                      ? 150
                      : k === "humidity_percent"
                        ? 100
                        : 1_000_000
                  }
                />
              </label>
            ))}
            <label>
              水位
              <select name="water_level">
                <option value="unknown">未核实</option>
                <option value="ok">正常</option>
                <option value="low">偏低</option>
              </select>
            </label>
            <label>
              漏水检查
              <select name="leak">
                <option value="unknown">未核实</option>
                <option value="clear">无漏水</option>
                <option value="detected">漏水</option>
              </select>
            </label>
            {isFish && (
              <label>
                过滤或气路实测
                <select name="flow">
                  <option value="unknown">未核实</option>
                  <option value="verified">实测有流量</option>
                  <option value="stopped">停流</option>
                </select>
              </label>
            )}
            <label>
              <input type="checkbox" name="sensor_fault" /> 探头异常或断开
            </label>
            <label>
              检测依据或记录编号
              <input name="source" required minLength={3} maxLength={180} />
            </label>
            <button disabled={busy}>保存手测记录</button>
          </form>
        </details>
      )}
      {r.authorization_id ? (
        <>
          <small>校准依据 · {r.calibration}</small>
          <div>
            {r.menu
              .map(
                (m: Row) =>
                  m.time +
                  " UTC · " +
                  (isFish ? m.amount_mg + " 毫克（人工）" : m.grams + " 克"),
              )
              .join(" / ")}
          </div>
          {mayRecord && (
            <details>
              <summary>撤销当前授权</summary>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send("revokeAquaticCare", {
                    authorization_id: r.authorization_id,
                    reason: new FormData(e.currentTarget).get("reason"),
                  });
                }}
              >
                <label>
                  撤销原因
                  <input required minLength={3} maxLength={180} name="reason" />
                </label>
                <button disabled={busy}>确认撤销授权</button>
              </form>
            </details>
          )}
        </>
      ) : (
        mayEdit &&
        r.status === "unapproved" && (
          <details>
            <summary>
              {isFish ? "登记人工观察计划" : "核验并授权龟粮餐表"}
            </summary>
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const common: Row = {
                  calibrated: true,
                  calibration: f.get("calibration"),
                };
                for (const k of [
                  "kind",
                  "revision",
                  "species",
                  "stage",
                  "quantity",
                  "device_id",
                  "device_revision",
                  "gateway_version",
                ])
                  common[k] = r[k];
                void send("approveAquaticCare", {
                  ...common,
                  ...(isFish
                    ? {
                        time: f.get("time"),
                        amount_mg: Number(f.get("amount_mg")),
                      }
                    : { binding_id: f.get("binding_id") }),
                });
              }}
            >
              {isFish ? (
                <>
                  <label>
                    观察时间（UTC）
                    <input type="time" name="time" required />
                  </label>
                  <label>
                    人工核定总量（毫克）
                    <input
                      name="amount_mg"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={2147483647}
                      step={1}
                      required
                    />
                  </label>
                  <small>
                    只登记核定值。网关不支持精细计量，禁止兑换为整数克或自动执行。
                  </small>
                </>
              ) : (
                <label>
                  已绑定的龟粮计划
                  <select name="binding_id" required>
                    <option value="">选择餐表</option>
                    {r.bindings.map((m: Row) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · {m.effective_day} ·{" "}
                        {m.meals
                          .map((v: Row) => v.time + " UTC " + v.grams + " 克")
                          .join(" / ")}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                校准凭证及版本
                <input
                  required
                  minLength={3}
                  maxLength={180}
                  name="calibration"
                />
              </label>
              <label>
                <input type="checkbox" required />{" "}
                已核对本缸、阶段、数量、设备和校准记录
              </label>
              <button disabled={busy || (!isFish && !r.bindings.length)}>
                {isFish ? "保存人工计划" : "确认授权指定餐表"}
              </button>
              {!isFish && !r.bindings.length && (
                <small>请先在养护餐表中绑定本住户可用的龟粮计划。</small>
              )}
            </form>
          </details>
        )
      )}
      {isFish && r.status === "manual" && mayRecord && (
        <AquaticMealReview
          tankId={r.id}
          api={desk.api}
          run={desk.run}
          refresh={desk.refresh}
          busy={busy}
        />
      )}
      {message && (
        <p role="alert" className="note bad">
          {message}
        </p>
      )}
    </article>
  );
}
export function AquaticCareDesk(desk: FarmProps) {
  const src = useRead(desk, "aquaticCareDesk");
  return (
    <div className="support farm-root stack production">
      <section className="farm-banner">
        <div>
          <small>现场照护 · 计划复核</small>
          <h2>按缸核验与授权</h2>
          <small>
            龟缸须核验餐表和设备。鱼缸只观察和人工处理，精细计量设备尚未接入。变更前先核实网关停用。
          </small>
        </div>
        <button onClick={src.again}>刷新</button>
      </section>
      <Result source={src} empty="暂无水族缸档案">
        <div className="farm-list">
          {src.data?.items.map((r: Row) => (
            <Tank
              key={[r.id, r.revision, r.gateway_version].join("/")}
              desk={desk}
              r={r}
              again={src.again}
            />
          ))}
        </div>
      </Result>
    </div>
  );
}
