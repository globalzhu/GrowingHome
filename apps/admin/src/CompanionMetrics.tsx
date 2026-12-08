import React from "react";
import { type Desk, Result, useRead, stamp } from "./SupportCommon";
export function CompanionMetrics(desk: Desk) {
  const source = useRead(desk, "companionMetrics"),
    r = source.data;
  const rate = (n: number | null, d: number | null) =>
    n == null || !d ? "暂无可比数据" : ((n * 100) / d).toFixed(1) + "%";
  return (
    <section className="support farm-root stack">
      <Result source={source}>
        {r && (
          <>
            <div className="farm-banner">
              <div>
                <h2>共同陪伴</h2>
                <small>
                  {r.from_day} 至 {r.to_day} · UTC ·{" "}
                  {r.simulation ? "本地模拟" : "现场数据"}
                </small>
              </div>
              <button onClick={() => source.again()}>更新数据</button>
            </div>
            <dl className="farm-facts">
              {[
                ["关注后七日回访", rate(r.returned, r.followed)],
                ["共同见证占比", rate(r.shared_meals, r.witnessed_meals)],
                [
                  "真实短片回执成功率",
                  rate(r.verified_real_receipts, r.real_executions),
                ],
                ["设备执行记录", r.executed_meals],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <section className="stack">
              <h3>分母与证据</h3>
              <p>
                {r.cohort_from_day} 至 {r.cohort_to_day} 关注的 {r.followed}{" "}
                组用户与住户中，{r.returned} 组在此后七个完整自然日内回访。
              </p>
              <p>
                {r.witnesses} 位参与者见证了 {r.witnessed_meals} 餐，其中{" "}
                {r.shared_meals} 餐由至少两人共同见证。
              </p>
              <p>
                真实执行 {r.real_executions ?? "缺少来源"} · 可核验真实视频{" "}
                {r.verified_real_receipts ?? "缺少来源"} · 模拟执行{" "}
                {r.simulated_executions} · 模拟短片 {r.simulated_receipts} ·
                缺回执 {r.missing_receipts}
              </p>
              <p>
                来源不明的执行 {r.unknown_executions} 次，来源不明的回执{" "}
                {r.unknown_receipts}{" "}
                份。演示录像、静态替代图和缺少证据的记录不计入真实短片成功率。
              </p>
              <small>统计截至 {stamp(r.as_of_ms)}</small>
            </section>
          </>
        )}
      </Result>
    </section>
  );
}
