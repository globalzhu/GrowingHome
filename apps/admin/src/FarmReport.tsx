import React, { useEffect, useState } from "react";
import { BatchGrades } from "./FarmStages";
import { Modal, Result, stamp, useRead, type Desk } from "./SupportCommon";
import {
  expenses,
  states,
  stages,
  grades,
  directions,
  yuan,
  modes,
  type Mode,
  type Report,
  type Sale,
} from "./FarmData";

function Evidence({
  sale,
  mode,
  close,
}: {
  sale: Sale;
  mode: Mode;
  close: () => void;
}) {
  useEffect(() => {
    const hide = () => {
      if (document.hidden) close();
    };
    const timer = window.setTimeout(close, 60000);
    window.addEventListener("pagehide", close);
    document.addEventListener("visibilitychange", hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", close);
    };
  }, [close]);
  return (
    <Modal title="成交凭据" busy={false} close={close}>
      <div className="stack">
        <p className="note">限内部核对，切换页面或一分钟后自动隐藏。</p>
        <strong>
          {mode === "simulation" ? "模拟成交" : "实际成交"}{" "}
          {yuan(sale.amount_minor)}
        </strong>
        {mode === "simulation" && (
          <small>演示数据，不能作为真实收入凭据。</small>
        )}
        <p>买家代号 · {sale.buyer ?? "未录"}</p>
        <p>来源 · {sale.source}</p>
        <small>{stamp(sale.at_ms)}</small>
      </div>
    </Modal>
  );
}
function ratio(n: number, d: number) {
  return d ? ((n / d) * 100).toFixed(1).replace(/\.0$/, "") + "%" : "—";
}
export function FarmReport({
  desk,
  id,
  focus,
  choose,
}: {
  desk: Desk;
  id: string;
  focus: string;
  choose: (id: string) => void;
}) {
  const [query, change] = useState<Record<string, string>>({});
  const source = useRead(desk, "farmingReport", query, id);
  const data = source.data as Report | undefined;
  const historical = !!(query.as_of_ms || query.standard_version);
  function load(next: Record<string, string>) {
    choose("");
    if (JSON.stringify(next) === JSON.stringify(query)) source.again();
    else change(next);
  }
  return (
    <>
      <details className="pane">
        <summary>按录入时间或评级标准回看</summary>
        <form
          className="flow farm-replay"
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            const date = String(fields.get("date") || ""),
              standard = String(fields.get("standard") || "");
            const q: Record<string, string> = {};
            if (date) q.as_of_ms = String(Date.parse(date + "Z"));
            if (standard) q.standard_version = standard;
            load(q);
          }}
          onReset={() => load({})}
        >
          <label>
            录入截止时间（UTC）
            <input type="datetime-local" name="date" step="0.001" />
          </label>
          <label>
            评级标准版本
            <input
              name="standard"
              type="number"
              min="1"
              max="2147483647"
              placeholder="当时生效的版本"
            />
          </label>
          <button className="major" type="submit">
            回看报表
          </button>
          <button type="reset">最新报表</button>
        </form>
        <small>
          只使用截至该时刻已录入的资料。留空时使用最新数据和对应标准，旧评级只在相应版本统计。
        </small>
      </details>
      {historical && (
        <p className="note attn">
          回看模式 ·{" "}
          {query.as_of_ms
            ? new Date(Number(query.as_of_ms))
                .toISOString()
                .replace("T", " ")
                .replace("Z", " UTC")
            : "最新录入"}{" "}
          ·{" "}
          {query.standard_version
            ? "评级标准 v" + query.standard_version
            : "采用当时标准"}
          。页面顶部始终显示当前批次。
        </p>
      )}
      {historical && source.failure && (
        <p>请确认时间在批次登记之后且不晚于当前，所选标准在该时刻已经生效。</p>
      )}
      <Result source={source}>
        {data && (
          <Accounts
            historical={historical}
            data={data}
            focus={focus}
            choose={choose}
          />
        )}
      </Result>
    </>
  );
}
function Accounts({
  historical,
  data,
  focus,
  choose,
}: {
  historical: boolean;
  data: Report;
  focus: string;
  choose: (id: string) => void;
}) {
  const [receipt, reveal] = useState<Sale>();
  const individual = data.animals.find((a) => a.id === focus);
  const s = individual?.summary ?? data.summary;
  const costs = data.costs.filter(
    (c) =>
      !individual || c.allocations.some((a) => a.animal_id === individual.id),
  );
  const tags = new Map(data.animals.map((a) => [a.id, a.tag]));
  const incomplete = s.missing.length > 0;
  const facts = [
    [
      "成活率",
      ratio(s.survived, s.count),
      s.survived + " / " + s.count + " 只，含已售",
    ],
    [
      "精品率",
      ratio(s.premium, s.graded),
      s.graded ? s.premium + " / " + s.graded + " 只已分级" : "尚未分级",
    ],
    ...(!individual
      ? [
          [
            "入批精品产出率",
            ratio(s.premium_yield_count, s.count),
            s.premium_yield_count + " / " + s.count + " 只入批",
          ],
        ]
      : []),
    ["未评个体", s.ungraded + " 只", "按评级标准 v" + s.standard_version],
    ["未成年出售", s.early_sold + " 只", "已包含在已售个体中"],
    ["养殖周期", s.cycle_days + " 天", "由建档算至离场或当前"],
    [
      "实际人工",
      s.labor_minutes == null ? "未录" : s.labor_minutes + " 分钟",
      s.missing.includes("labor") ? "仍有个体未录" : "已按个体分摊",
    ],
    [
      "实际成本",
      s.missing.length === 8 &&
      s.categories.every((c) => c.actual_minor == null)
        ? "未录"
        : yuan(s.actual_minor),
      incomplete ? "仅含已录部分" : "含八项费用",
    ],
    ["预算合计", yuan(s.budget_minor), "仅汇总已录预算"],
    ["成交收入", s.sold ? yuan(s.revenue_minor) : "未成交", s.sold + " 只已售"],
    [
      "已实现利润",
      s.sold ? yuan(s.realized_profit_minor, "暂无法核算") : "未确认",
      s.sold ? "扣除已售和死亡个体成本" : "未售不确认利润",
    ],
    [
      "单位成本",
      yuan(s.unit_cost_minor, s.survived ? "暂无法核算" : "无成活个体"),
      "实际成本 ÷ 成活数",
    ],
    [
      "保本售价",
      yuan(s.break_even_minor, s.active ? "暂无法核算" : "无在养个体"),
      "待收回成本 ÷ 在养数",
    ],
    ["未结成本", yuan(s.unsettled_minor, "暂无法核算"), s.active + " 只在养"],
  ];
  return (
    <div className="stack">
      <section className="stack">
        <div className="flow between">
          <div>
            <h2>{individual ? individual.tag + " · 个体核算" : "批次核算"}</h2>
            <small>
              {modes[data.batch.mode]} · 人民币 · {stamp(data.as_of_ms)} ·
              评级标准 v{s.standard_version}
            </small>
          </div>
          <label>
            核算范围
            <select
              value={individual?.id ?? ""}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="">全批次</option>
              {data.animals.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.tag} · {states[a.state]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {individual && (
          <p>
            当时阶段 · {stages[individual.stage]} ·{" "}
            {individual.grade
              ? grades[individual.grade] +
                "（人工 v" +
                individual.events.find(
                  (e) => e.id === individual.grade_event_id,
                )?.standard_version +
                "）"
              : "本阶段未评"}{" "}
            ·{" "}
            {individual.state === "active" && individual.disposition
              ? directions[individual.disposition]
              : states[individual.state]}
          </p>
        )}
        {historical && !individual && <BatchGrades overview={s} />}
        {incomplete && (
          <p className="note attn" role="status">
            实际成本尚缺 {s.missing.map((c) => expenses[c]).join("、")}
            。请核对各个体，缺项不会按零计算。
          </p>
        )}
        <dl className="farm-facts">
          {facts.map(([label, value, help]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
              <small>{help}</small>
            </div>
          ))}
        </dl>
        {individual?.sale && (
          <button onClick={() => reveal(individual.sale!)}>查看成交凭据</button>
        )}
      </section>
      <section className="stack">
        <h2>成本明细</h2>
        <div className="farm-matrix">
          <strong>类别</strong>
          <strong>实际发生</strong>
          <strong>预算</strong>
          {s.categories.map((c) => (
            <React.Fragment key={c.category}>
              <span>
                {expenses[c.category]}
                {c.actual_minor != null && s.missing.includes(c.category) && (
                  <small>（部分）</small>
                )}
              </span>
              <span>{yuan(c.actual_minor)}</span>
              <span>{yuan(c.budget_minor)}</span>
            </React.Fragment>
          ))}
        </div>
        <small>
          死亡个体的既有投入只扣除一次。损耗处置仅包含另行登记的额外费用。
        </small>
      </section>
      <section className="stack">
        <h2>费用凭据与分摊 · {costs.length} 笔</h2>
        {!costs.length && <p>暂无费用凭据。</p>}
        {costs.map((c) => {
          const share = c.allocations.find(
            (a) => a.animal_id === individual?.id,
          );
          const amount = share ?? c;
          return (
            <details key={c.id}>
              <summary>
                {c.basis === "budget" ? "预算" : "实际"} ·{" "}
                {expenses[c.category]} · {yuan(amount.amount_minor)}
                {amount.minutes != null && " · " + amount.minutes + " 分钟"}
              </summary>
              <div className="stack tight">
                <p>
                  {stamp(c.at_ms)} · {c.source}
                </p>
                <small>
                  登记于 {stamp(c.recorded_ms)} · 凭据号 {c.id}
                </small>
                <strong>
                  整笔 {yuan(c.amount_minor)}
                  {c.minutes != null && " · " + c.minutes + " 分钟"} ·{" "}
                  {c.rule === "direct"
                    ? "单只直接计入"
                    : c.allocations.length + " 只等分"}
                </strong>
                {c.allocations.map((a) => (
                  <div key={a.animal_id} className="flow between">
                    <span>{tags.get(a.animal_id)}</span>
                    <span>
                      {yuan(a.amount_minor)}
                      {a.minutes != null && " · " + a.minutes + " 分钟"}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          );
        })}
      </section>
      {receipt && (
        <Evidence
          sale={receipt}
          mode={data.batch.mode}
          close={() => reveal(undefined)}
        />
      )}
    </div>
  );
}
