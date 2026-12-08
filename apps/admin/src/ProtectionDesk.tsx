import React, { useState, useRef } from "react";
import { Result, useRead, stamp, type Row } from "./SupportCommon";
import type { FarmProps } from "./FarmData";
import "./farm.css";
import "./production.css";
const depends: Record<string, string> = {
  power: "电源",
  water: "水路",
  air: "气路",
  network: "网络",
  controller: "控制器",
  equipment: "设备组",
};
const scopes: Record<string, string> = {
  zone: "分区",
  gateway: "网关",
  ...depends,
};
const roll: Record<string, string> = {
  observing: "观察中",
  ready: "本区已通过",
  completed: "全部通过",
  rolled_back: "已回退",
};
const errors: Record<string, string> = {
  FLEET_PROTECTED: "该区域仍在隔离中，请先确认故障和现场状态。",
  FLEET_TAKEOVER_REQUIRED: "必须先由现场人员接管。",
  FLEET_STOP_UNCONFIRMED: "部分网关尚未签收隔离配置，请现场急停，等待签收。",
  FLEET_NOT_HEALTHY: "存在离线、告警或待复核回执，请先核实。",
  FLEET_ROLLOUT_BUSY: "请先完成当前试运行或安全回退。",
  FLEET_ROLLOUT_NOT_READY: "本区签收和健康观察还未完成。",
  FLEET_NO_CHANGE: "目标有效期与现状相同。",
  FLEET_UNMAPPED: "请先登记所有受影响的共用设施。",
  FLEET_SCOPE_EMPTY: "范围内没有可用网关。",
};
export function ProtectionDesk(desk: FarmProps) {
  const source = useRead(desk, "fleetProtection"),
    d = source.data,
    admin = desk.role === "admin";
  const [error, fail] = useState(""),
    [pending, wait] = useState(false),
    [selected, pick] = useState(""),
    [result, tell] = useState("");
  const cached = useRef({ key: "", id: "" });
  type Op = Parameters<typeof desk.api>[0];
  async function send(op: Op, body: Row, id?: string) {
    if (pending) return;
    wait(true);
    fail("");
    tell("");
    try {
      const key = JSON.stringify([op, id, body]);
      if (cached.current.key !== key)
        cached.current = { key, id: crypto.randomUUID() };
      const v = await desk.api(
        op,
        ["stopFleetScope", "startFleetRollout"].includes(op)
          ? { ...body, request_id: cached.current.id }
          : body,
        id,
      );
      cached.current.key = "";
      tell(
        op === "stopFleetScope"
          ? "隔离请求已记录。请逐台核实网关签收并确认现场状态。"
          : op === "releaseFleetIncident" && v.remaining_zones?.length
            ? "本区已单独恢复，其余区域仍保持隔离。"
            : "已记录操作，请核对更新后的状态。",
      );
      source.again();
    } catch (e) {
      const message = (e as Error).message;
      fail(errors[message] ?? message);
    } finally {
      wait(false);
    }
  }
  if (!d)
    return (
      <div className="support stack">
        <Result source={source}>{null}</Result>
      </div>
    );
  const gateways: Row[] = d.items;
  const zones = new Map<string, string>(
    gateways.map((g) => [g.zone_id, g.zone_name]),
  );
  const choices = new Map<string, string[]>();
  for (const g of gateways) {
    for (const [key, value] of Object.entries({
      gateway: g.id,
      zone: g.zone_id,
      ...(g.dependencies ?? {}),
    })) {
      if (!value) continue;
      const k = key + "/" + value;
      choices.set(k, [...(choices.get(k) ?? []), g.id]);
    }
  }
  const target = choices.has(selected) ? selected : "";
  const active = d.incidents.filter((i: Row) => i.closed_ms == null);
  const zoneOptions = (ids: string[]) =>
    ids.map((id) => (
      <option key={id} value={id}>
        {zones.get(id) ?? id} · {id}
      </option>
    ));
  return (
    <div className="support farm-root stack production">
      <section className="farm-banner">
        <div>
          <small>小屋与设备 · 分区防护</small>
          <h2>故障隔离与恢复</h2>
          <small>
            网关签收仅证明配置已安装。断网时请直接到场急停并确认生命保障设备。
          </small>
        </div>
        <dl>
          <div>
            <dt>隔离网关</dt>
            <dd>{gateways.filter((g) => g.stopped).length}</dd>
          </div>
          <div>
            <dt>共用设施</dt>
            <dd>{d.shared.length}</dd>
          </div>
          <div>
            <dt>依赖未登记</dt>
            <dd>{gateways.filter((g) => !g.dependencies?.air).length}</dd>
          </div>
        </dl>
      </section>
      <div className="flow between">
        <p>紧急情况请先执行现场安全措施。界面数据按刷新时点显示。</p>
        <button onClick={source.again}>刷新签收状态</button>
      </div>
      {result && (
        <p className="note" role="status">
          {result}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <section className="pane stack">
        <h3>隔离故障范围</h3>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            const [scope, ref] = target.split("/");
            const reason = new FormData(e.currentTarget).get("reason");
            void send("stopFleetScope", { scope, target: ref, reason });
          }}
        >
          <div className="prod-grid">
            <label>
              故障范围
              <select
                required
                value={target}
                onChange={(e) => pick(e.target.value)}
              >
                <option value="">选择网关、分区或共用设施</option>
                {Array.from(choices.keys()).map((k) => {
                  const [s, v] = k.split("/");
                  return (
                    <option value={k} key={k}>
                      {scopes[s]} · {v}
                    </option>
                  );
                })}
              </select>
            </label>
            <label>
              现场原因
              <input required maxLength={120} name="reason" />
            </label>
          </div>
          <div className="flow between">
            <span>
              影响网关 · {choices.get(target)?.join("、") ?? "尚未选择"}
            </span>
            <button className="critical" disabled={pending || !target}>
              暂停所选范围的执行
            </button>
          </div>
        </form>
      </section>
      {active.map((i: Row) => (
        <article className="pane stack" key={i.id}>
          <h3>
            {scopes[i.scope]} · {i.target} · {i.reason}
          </h3>
          <small>
            告警 {stamp(i.opened_ms)} · {i.gateways.join("、")}
          </small>
          {!i.taken_ms ? (
            <button
              disabled={pending}
              onClick={() => send("takeFleetIncident", {}, i.id)}
            >
              确认现场接管
            </button>
          ) : (
            <p>现场已接管 · {stamp(i.taken_ms)}</p>
          )}
          {admin &&
            i.taken_ms != null &&
            i.open_zones.map((z: string) => (
              <form
                key={z}
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send(
                    "releaseFleetIncident",
                    { verified: true, zone_id: z },
                    i.id,
                  );
                }}
              >
                <label>
                  <input type="checkbox" required /> 已核实 {zones.get(z) ?? z}{" "}
                  的现场安全、库存与执行结果
                </label>
                <button disabled={pending}>仅恢复 {zones.get(z) ?? z}</button>
              </form>
            ))}
        </article>
      ))}
      <h3>共用设施与网关状态</h3>
      {d.shared.map((s: Row) => (
        <small key={s.kind + s.ref}>
          {depends[s.kind]} · {s.ref}　{s.gateways.join("、")}
        </small>
      ))}
      <div className="farm-list">
        {gateways.map((g) => (
          <article key={g.id} className="pane stack">
            <small>
              {g.zone_name} · {g.id}
            </small>
            <h3>{g.name}</h3>
            <strong>
              {g.stopped
                ? g.stop_ack
                  ? "隔离配置已签收"
                  : "隔离待签收，需现场确认"
                : g.online
                  ? "在线"
                  : "离线"}
            </strong>
            <small>
              签收版本 {g.ack_version} / {g.version} · 离线计划{" "}
              {g.offline_hours} 小时
              <br />
              最后联系 {stamp(g.last_seen_ms)}
            </small>
            <details>
              <summary>
                {g.dependencies?.air ? "查看共用设施" : "依赖未核查"}
              </summary>
              {admin ? (
                <form
                  key={g.revision}
                  className="stack"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send(
                      "setFleetDependencies",
                      {
                        ...Object.fromEntries(new FormData(e.currentTarget)),
                        revision: g.revision,
                      },
                      g.id,
                    );
                  }}
                >
                  <small>
                    同一设施须使用相同编号。用小写字母开头，限 2 至 48
                    位小写字母、数字和短横线。
                  </small>
                  {Object.entries(depends).map(([key, name]) => (
                    <label key={key}>
                      {name}
                      <input
                        name={key}
                        required
                        defaultValue={g.dependencies?.[key]}
                        pattern="[a-z][a-z0-9\-]{1,47}"
                      />
                    </label>
                  ))}
                  <button disabled={pending}>保存设施映射</button>
                </form>
              ) : (
                Object.entries(depends).map(([k, v]) => (
                  <p key={k}>
                    {v} · {g.dependencies?.[k] ?? "未核查"}
                  </p>
                ))
              )}
            </details>
          </article>
        ))}
      </div>
      <section className="pane stack">
        <h3>离线计划有效期 · 分区试运行</h3>
        <p>
          一次只调整一个区。确认配置签收、传感器和探测回执后，持续观察至少 30
          秒。异常时停止扩展，重新签发安全配置。
        </p>
        {admin && (
          <form
            className="flow"
            onSubmit={(e) => {
              e.preventDefault();
              const v = new FormData(e.currentTarget);
              void send("startFleetRollout", {
                zone_id: v.get("zone_id"),
                hours: Number(v.get("hours")),
              });
            }}
          >
            <label>
              首个试运行区
              <select required name="zone_id">
                {zoneOptions([...zones.keys()])}
              </select>
            </label>
            <label>
              有效期
              <select name="hours">
                {[12, 24, 48].map((n) => (
                  <option key={n} value={n}>
                    {n} 小时
                  </option>
                ))}
              </select>
            </label>
            <button disabled={pending}>启动单区试运行</button>
          </form>
        )}
        {d.rollouts.map((r: Row) => (
          <article key={r.id} className="rule stack">
            <strong>
              {roll[r.state] ?? r.state} · {r.hours} 小时
            </strong>
            <p>
              {r.zones.map((z: string) => zones.get(z) ?? z).join("、")} ·{" "}
              {stamp(r.started_ms)}
            </p>
            {r.reason && <small>{r.reason}</small>}
            {admin && r.state === "ready" && (
              <form
                className="flow"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send(
                    "extendFleetRollout",
                    { zone_id: new FormData(e.currentTarget).get("zone_id") },
                    r.id,
                  );
                }}
              >
                <label>
                  下一个区
                  <select required name="zone_id">
                    {zoneOptions(
                      [...zones.keys()].filter((z) => !r.zones.includes(z)),
                    )}
                  </select>
                </label>
                <button disabled={pending}>仅扩展到所选区</button>
              </form>
            )}
            {admin && ["observing", "ready"].includes(r.state) && (
              <button
                className="flat"
                disabled={pending}
                onClick={() => send("rollbackFleetRollout", {}, r.id)}
              >
                重新签发上一版安全配置
              </button>
            )}
          </article>
        ))}
      </section>
    </div>
  );
}
