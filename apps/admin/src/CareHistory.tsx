import React, { useState } from "react";
import { Result, useRead, stamp, type Row } from "./SupportCommon";
import { modes, type FarmProps, type Mode } from "./FarmData";
import "./farm.css";
function Measurement({ values: v }: { values: Row }) {
  const alerts = [
    v.leak && "漏水",
    v.low_water && "低水位",
    v.interlock && "联锁",
  ].filter(Boolean);
  return (
    <>
      <span>
        {v.temperature_c} ℃ · 相对湿度 {v.humidity_percent}%
      </span>
      <small>
        {alerts.join(" · ") ||
          (["leak", "low_water", "interlock"].every((k) => v[k] === false)
            ? "未报告保护信号"
            : "保护信号记录不全")}
      </small>
    </>
  );
}
function Readings({
  desk,
  id,
  day,
  sample,
}: {
  desk: FarmProps;
  id: string;
  day: string;
  sample: Row;
}) {
  const source = useRead(
    desk,
    "careHistory",
    {
      day,
      device: sample.device,
      minute_ms: String(Math.floor(sample.at_ms / 60000) * 60000),
    },
    id,
  );
  return (
    <div className="pane stack tight">
      <Result source={source} empty="这分钟没有留存的原始记录。">
        <strong>
          本分钟读数 · 已加载 {source.data?.items?.length ?? 0} 条
        </strong>
        <small>按采集时间倒序，时间统一为 UTC。只列已留存的记录。</small>
        {source.data?.items?.map((r: Row) => (
          <div className="rule stack tight" key={r.id}>
            <strong>
              采集于 {new Date(r.at_ms).toISOString().slice(11, 23)}
            </strong>
            <Measurement values={r.readings} />
            <small>
              {r.gateway} / {r.device}
            </small>
            {r.origin === "minute" ? (
              <small>
                历史分钟样本。接收时间未知，无法还原本分钟的其他读数。
              </small>
            ) : (
              <small>
                接收于{" "}
                {new Date(r.recorded_ms)
                  .toISOString()
                  .replace("T", " ")
                  .replace("Z", " UTC")}
              </small>
            )}
          </div>
        ))}
      </Result>
    </div>
  );
}

function Minute({
  desk,
  id,
  day,
  sample: r,
}: {
  desk: FarmProps;
  id: string;
  day: string;
  sample: Row;
}) {
  const [expanded, show] = useState(false);
  const time = new Date(r.at_ms).toISOString();
  return (
    <div className="rule stack tight">
      <strong>
        {time} · {r.gateway} / {r.device}
      </strong>
      <Measurement values={r.readings} />
      <div className="flow">
        <button
          type="button"
          className="flat"
          aria-expanded={expanded}
          aria-label={
            (expanded ? "收起本分钟原始记录" : "查看本分钟原始记录") +
            " · " +
            r.device +
            " · " +
            time.slice(11, 16)
          }
          onClick={() => show(!expanded)}
        >
          {expanded ? "收起原始记录" : "查看本分钟原始记录"}
        </button>
      </div>
      {expanded && <Readings desk={desk} id={id} day={day} sample={r} />}
    </div>
  );
}
function History({ desk, id }: { desk: FarmProps; id: string }) {
  const [day, setDay] = useState(""),
    source = useRead(desk, "careHistory", day ? { day } : {}, id),
    d = source.data;
  const [page, show] = useState(0);
  function change(v: string) {
    setDay(v);
    show(0);
  }
  return (
    <Result source={source}>
      {d && (
        <>
          <section className="farm-banner">
            <div>
              <small>
                {modes[d.mode as Mode]} · {d.batch}
              </small>
              <h2>{d.tag} 的照护记录</h2>
              <small>
                {d.from_day} 至 {d.until_day} · UTC
              </small>
            </div>
            <dl>
              <div>
                <dt>分钟样本</dt>
                <dd>{d.samples.length}</dd>
              </div>
              <div>
                <dt>已核验餐次</dt>
                <dd>
                  {d.meals.filter((m: Row) => m.verified).length} /{" "}
                  {d.meals.length}
                </dd>
              </div>
            </dl>
          </section>
          <div className="flow">
            <label>
              追溯日期
              <input
                type="date"
                min={d.from_day}
                max={d.until_day}
                value={d.selected}
                onChange={(e) => {
                  if (e.target.validity.valid) change(e.target.value);
                }}
              />
            </label>
            <label>
              近期记录
              <select
                value={d.selected}
                onChange={(e) => change(e.target.value)}
              >
                {Array.from(new Set<string>([d.selected, ...d.days])).map(
                  (v) => (
                    <option key={v}>{v}</option>
                  ),
                )}
              </select>
            </label>
            <button
              className="flat"
              onClick={() => desk.go("养殖经营", d.mode + ":" + id)}
            >
              查看个体档案
            </button>
          </div>
          {!d.linked ? (
            <p className="note">
              此时段未关联可核验的小屋资料，暂无设备记录。请在个体档案核对人工测量和来源。
            </p>
          ) : (
            <>
              <div className="farm-list">
                {d.meals.map((m: Row) => (
                  <article key={m.slot} className="pane stack tight">
                    <small>
                      {stamp(m.due_ms)} · {m.slot}
                    </small>
                    <h3>
                      {m.verified
                        ? m.manual
                          ? "已核验人工投喂"
                          : "已核验执行"
                        : m.state === "manual"
                          ? "需现场复核"
                          : "尚无已核验执行"}
                    </h3>
                    <p>
                      {m.verified && m.outcome === "observed"
                        ? "确认进食"
                        : m.outcome === "unknown"
                          ? "无法确认进食"
                          : "未确认进食"}
                      {m.grams != null && " · 料仓记账 " + m.grams + " 克"}
                    </p>
                    <small>
                      任务 {m.job ?? "尚未生成"} ·{" "}
                      {m.execution_source === "field"
                        ? "现场设备记录"
                        : m.execution_source === "simulator"
                          ? "模拟执行"
                          : "来源未核实"}
                    </small>
                    {m.served_ms && <small>执行于 {stamp(m.served_ms)}</small>}
                    {m.device && (
                      <small>
                        {m.device} · 设备回报 {stamp(m.ack_ms)}
                      </small>
                    )}
                    {m.review && (
                      <small>
                        复核 {m.reviewer} · {stamp(m.resolved_ms)} ·{" "}
                        {m.review_evidence}
                      </small>
                    )}
                    {m.observation && (
                      <small>
                        观察 {m.observer} · {stamp(m.observed_ms)} ·{" "}
                        {m.observation}
                      </small>
                    )}
                    <small>
                      回执 {m.receipt ?? "暂无"} ·{" "}
                      {m.manual
                        ? "人工取证不公开"
                        : m.camera
                          ? m.camera
                          : m.media_source === "simulator"
                            ? "模拟片段"
                            : "缺少影像来源"}
                    </small>
                    {m.source_sha256 && (
                      <small>原始影像 SHA-256 · {m.source_sha256}</small>
                    )}
                  </article>
                ))}
              </div>
              {!d.meals.length && <p>当天没有可追溯的餐次。</p>}
              <h3>观测与分析</h3>
              {d.analyses.map((r: Row) => (
                <details key={r.device} className="pane">
                  <summary>
                    统计推断 · {r.model} · {r.device}
                  </summary>
                  <p>{r.advice}</p>
                  <small>
                    按所选日期重新分析，未发出控制指令。采用当天最近{" "}
                    {r.source_ms.length} 个样本。
                  </small>
                  <p>
                    {r.source_ms
                      .map((t: number) =>
                        new Date(t).toISOString().slice(11, 19),
                      )
                      .join("、")}
                  </p>
                </details>
              ))}
              <small>
                分析按每台设备每分钟最后一条有效读数计算。展开分钟样本可核对该分钟留存的原始记录。
              </small>
              {d.samples.slice(page * 20, page * 20 + 20).map((r: Row) => (
                <Minute
                  key={r.device + ":" + r.at_ms}
                  desk={desk}
                  id={id}
                  day={d.selected}
                  sample={r}
                />
              ))}
              {!d.samples.length && <p>缺少该日的设备观测，无法判断趋势。</p>}
              {d.samples.length > 20 && (
                <div className="flow">
                  <button disabled={!page} onClick={() => show(page - 1)}>
                    上一页
                  </button>
                  <span>
                    {page + 1} / {Math.ceil(d.samples.length / 20)}
                  </span>
                  <button
                    disabled={(page + 1) * 20 >= d.samples.length}
                    onClick={() => show(page + 1)}
                  >
                    下一页
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Result>
  );
}
function Choose({
  desk,
  mode,
  target,
}: {
  desk: FarmProps;
  mode: Mode;
  target?: string;
}) {
  const source = useRead(desk, "farmingDesk", { mode }),
    data = source.data;
  const [selected, pick] = useState(target ?? "");
  const id =
    data?.animals.find((a: Row) => a.id === selected)?.id ??
    (selected ? "" : data?.animals[0]?.id);
  return (
    <Result source={source}>
      {data && (
        <>
          <label>
            选择个体
            <select value={id ?? ""} onChange={(e) => pick(e.target.value)}>
              <option value="">选择批次与个体</option>
              {data.animals.map((a: Row) => (
                <option value={a.id} key={a.id}>
                  {data.batches.find((b: Row) => b.id === a.batch_id)?.name} /{" "}
                  {a.tag}
                </option>
              ))}
            </select>
          </label>
          {id ? (
            <History key={id} desk={desk} id={id} />
          ) : (
            <p>请先选择有权限查看的个体。</p>
          )}
        </>
      )}
    </Result>
  );
}
export function CareHistory(desk: FarmProps) {
  const [prefix, target] = desk.selectedId?.split(":") ?? [];
  const [mode, set] = useState<Mode>(prefix === "real" ? "real" : "simulation");
  return (
    <div className="support stack farm-root production">
      <div className="flow farm-switch">
        {(["simulation", "real"] as const).map((k) => (
          <button
            key={k}
            aria-pressed={mode === k}
            className={mode === k ? "" : "flat"}
            onClick={() => set(k)}
          >
            {modes[k]}
          </button>
        ))}
      </div>
      <Choose
        key={mode}
        desk={desk}
        mode={mode}
        target={mode === prefix ? target : undefined}
      />
    </div>
  );
}
