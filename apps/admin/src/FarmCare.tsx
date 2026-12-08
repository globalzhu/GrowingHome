import React, { useState } from "react";
import { type Desk, type Row, Result, useRead, stamp } from "./SupportCommon";
import "./support.css";
import "./farm.css";
const state: Record<string, string> = {
  planned: "已排期",
  missed: "暂无执行记录",
  scheduled: "已安排",
  executing: "执行中",
  unverified: "缺执行凭据",
  served: "已执行",
  paused: "已暂停",
  manual: "待现场处理",
  cancelled: "已停止",
  queued: "排队中",
  waiting_pet: "等待住户",
  retrying: "等待设备确认",
};
const signals: Record<string, string> = {
  interlock: "现场联锁",
  stale: "数据过期",
  learning: "积累样本",
  deviation: "建议复测",
  stable: "分布稳定",
};
const names: Record<string, string> = {
  safety_lock: "传感器联锁生效，请核实现场",
  gateway_offline: "网关离线",
  protection_stop: "隔离待复核",
  device_offline: "设备离线",
  stream_down: "画面中断",
  low_hopper: "余粮不足",
  fulfillment_failed: "执行异常",
  fulfillment_backlog: "存在积压",
  environment_fault: "环境异常",
};
type Props = Desk & {
  selectedId?: string;
  go: (tab: string, id?: string) => void;
};
function Proof({
  desk,
  row,
  done,
}: {
  desk: Props;
  row: Row;
  done: () => void;
}) {
  const [text, set] = useState(""),
    [choice, choose] = useState("");
  const pending = row.review === "pending";
  const options = pending
    ? [
        ["unresolved", "无法核实，停止本餐"],
        ["no_dispense", "已现场确认未出粮，转人工处理"],
      ]
    : [
        ["unknown", "无法确认进食"],
        ["observed", "已直接观察到进食"],
      ];
  return (
    <form
      className="stack tight"
      onSubmit={(e) => {
        e.preventDefault();
        if (!choice || text.trim().length < 3) return;
        desk.run(async () => {
          await desk.api(
            pending ? "farmResolve" : "farmEvidence",
            pending
              ? { result: choice, evidence: text }
              : { outcome: choice, evidence: text },
            row.job,
          );
          done();
        });
      }}
    >
      <label>
        {pending ? "现场核验" : "进食观察"}
        <select
          required
          value={choice}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">选择核验结果</option>
          {options.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        依据与记录编号
        <input
          required
          minLength={3}
          maxLength={280}
          value={text}
          placeholder="如现场复核记录编号与观察时间"
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <button
        className="major"
        disabled={desk.busy || !choice || text.trim().length < 3}
      >
        保存核验结果
      </button>
    </form>
  );
}
export function FarmCare(desk: Props) {
  const source = useRead(desk, "farmCareDesk"),
    data = source.data;
  const [id, select] = useState(desk.selectedId ?? ""),
    [note, tell] = useState("");
  const rows: Row[] = data?.items ?? [],
    r = rows.find((x) => x.pet === id) ?? rows[0];
  const done = () => {
    tell("已保存现场记录。系统不会因此追加喂量。");
    source.again();
  };
  return (
    <div className="support farm-root stack">
      <Result source={source}>
        {data?.pending.map((p: Row) => (
          <p role="alert" className="note bad" key={p.pet}>
            {p.name} · {p.habitat}{" "}
            的离线餐表尚未确认撤销。请现场隔离设备，等待网关同步，切勿重复喂食。
          </p>
        ))}
        {r && (
          <>
            <div className="flow between farm-tools">
              <label className="stretch">
                选择住户
                <select
                  value={r.pet}
                  onChange={(e) => {
                    select(e.target.value);
                    tell("");
                  }}
                >
                  {rows.map((p) => (
                    <option key={p.pet} value={p.pet}>
                      {p.name} · {p.habitat}
                    </option>
                  ))}
                </select>
              </label>
              <button onClick={() => source.again()}>刷新观测</button>
            </div>
            <div className="farm-banner">
              <div>
                <div className="flow">
                  <span>{data!.simulation ? "模拟网关" : "现场网关"}</span>
                  {r.batch ?? "尚未关联养殖批次"}
                </div>
                <h2>
                  {r.name} {r.tag}
                </h2>
                <small>更新于 {stamp(data!.as_of_ms)}</small>
              </div>
              <dl>
                <div>
                  <dt>未消除告警</dt>
                  <dd>{r.alerts.length}</dd>
                </div>
                <div>
                  <dt>待核实执行</dt>
                  <dd>
                    {r.meals.filter((m: Row) => m.review === "pending").length}
                  </dd>
                </div>
              </dl>
            </div>
            {note && (
              <p className="note" role="status">
                {note}
              </p>
            )}
            {r.alerts.map((a: Row) => (
              <p className="note bad" key={a.id}>
                {names[a.kind] ?? a.kind} · {stamp(a.opened_ms)}
              </p>
            ))}
            <section className="stack">
              <h3>环境与设备</h3>
              {!r.insights.length && (
                <p>当前没有可用的环境样本。请先确认传感器和网关在线。</p>
              )}
              {r.insights.map((i: Row) => (
                <div className="stack tight" key={i.device}>
                  <div className="flow">
                    <strong>
                      {i.temperature_c} ℃　湿度 {i.humidity_percent}%
                    </strong>
                    <span className="pill neutral">{signals[i.status]}</span>
                  </div>
                  <p>{i.advice}</p>
                  <small>
                    {i.device} · {stamp(i.at_ms)} · 近期 {i.samples} 个历史样本
                    {i.baseline_c != null &&
                      ` · 温湿度中位数 ${i.baseline_c} ℃ / ${i.baseline_humidity}%`}
                  </small>
                </div>
              ))}
              <details>
                <summary>设备与建议依据</summary>
                <p>
                  本地异常检测按分钟比较同一传感器最近最多 60
                  个观测的中位数和绝对偏差。异常提示仅用于复测，不能修改指令、福利规则或现场联锁。
                </p>
                {r.devices.map((d: Row) => (
                  <p key={d.id}>
                    {d.id} · {d.online ? "在线" : "离线"} · {stamp(d.last_ms)}
                  </p>
                ))}
              </details>
              <div className="flow">
                <button onClick={() => desk.go("今日照护", r.pet)}>
                  查看今日照护
                </button>
                <button onClick={() => desk.go("养殖经营", r.pet)}>
                  个体档案
                </button>
                {r.health === "active" && (
                  <button
                    disabled={desk.busy}
                    onClick={() =>
                      desk.run(async () => {
                        await desk.api(
                          "farmPresence",
                          { confirmed: true },
                          r.pet,
                        );
                        tell(
                          "已登记现场目击。仅通知仍关注该住户且允许提醒的用户。",
                        );
                      })
                    }
                  >
                    确认已在画面中看到住户
                  </button>
                )}
              </div>
            </section>
            <h2>养护计划与执行</h2>
            <p>
              执行回报不清时先停止补喂，等待现场核实。出粮记录不能证明动物已经进食。
            </p>
            <div className="farm-list">
              {r.meals.map((m: Row) => (
                <section className="stack" key={m.slot}>
                  <div className="flow between">
                    <strong>{stamp(m.due_ms)}</strong>
                    <span className="pill neutral">
                      {state[m.state] ?? m.state}
                    </span>
                  </div>
                  <p>
                    {m.grams != null ? m.grams + " 克 · " : ""}
                    {m.verified
                      ? m.manual
                        ? "现场凭证已登记"
                        : "执行已核验"
                      : "暂无执行凭证"}{" "}
                    ·{" "}
                    {m.observation === "observed"
                      ? "已观察到进食"
                      : m.observation === "unknown"
                        ? "无法确认进食"
                        : "尚无进食记录"}
                  </p>
                  {m.review === "pending" && (
                    <p className="note bad">出粮结果待核实，已暂停补喂。</p>
                  )}
                  {m.review === "no_dispense" && (
                    <button onClick={() => desk.go("今日照护", r.pet)}>
                      转到现场照护
                    </button>
                  )}
                  {m.review === "unresolved" && <p>未能核实，本餐不再补发。</p>}
                  {m.proof && <p>{m.proof}</p>}
                  {(m.review === "pending" ||
                    (m.verified && !m.observation)) && (
                    <Proof row={m} desk={desk} done={done} />
                  )}
                  <details>
                    <summary>查看执行链路</summary>
                    <small>
                      计划 {m.slot}
                      <br />
                      任务 {m.job ?? "未生成"}
                      <br />
                      执行 {stamp(m.served_ms)}
                      <br />
                      回执 {m.receipt ?? "暂无"}
                      <br />
                      设备备注 {m.reason ?? "无"}
                    </small>
                  </details>
                </section>
              ))}
            </div>
          </>
        )}
      </Result>
    </div>
  );
}
