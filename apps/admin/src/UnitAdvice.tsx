import React, { useEffect, useState } from "react";
import type { Desk } from "./SupportCommon";
type Decision = { decision: string; reason: string };
type Review = {
  id: string;
  created: number;
  state: string;
  baseline: string;
  model: string;
  evidence: {
    readings: { asset: string; at: number; readings: Record<string, number> }[];
    frame: { asset: string; at: number } | null;
  };
  result: {
    feeding: Decision;
    health: Decision;
    basking: Decision;
    tasks: string[];
  } | null;
};
type Data = {
  configured: boolean;
  provider: string;
  model: string;
  models: string[];
  revision: number;
  reviews: Review[];
};
const states: Record<string, string> = {
  ready: "待复核",
  accepted: "已采纳为照护意见",
  dismissed: "已忽略",
  pending: "分析中",
  failed: "分析失败",
};
const errors: Record<string, string> = {
  MODEL_NOT_FOUND: "百炼当前未提供这个模型，已保留现有设置。",
  MODEL_ACCESS_DENIED: "当前百炼密钥没有这个模型的调用权限，已保留现有设置。",
  MODEL_CHANGED: "其他管理员已更新模型，请按最新设置重新选择。",
  MODEL_KEY_REQUIRED: "请在 ECS 配置模型 API Key。",
  NO_FRESH_EVIDENCE: "暂无本单元的近期实测数据。请检查摄像头或传感器连接。",
  MODEL_UNAVAILABLE: "模型服务未返回有效分析，请检查服务配置后重试。",
  ADVICE_BUSY: "分析已提交，请稍后刷新。",
  ADVICE_STALE: "单元或建议已变化，请重新分析。",
};
export function UnitAdvice({ desk, unit }: { desk: Desk; unit: string }) {
  const [open, show] = useState(false),
    [data, set] = useState<Data>(),
    [candidate, select] = useState(""),
    [plan, edit] = useState(""),
    [busy, wait] = useState(false),
    [notice, tell] = useState("");
  const read = async () =>
    set(await desk.api("unitAdviceRead", undefined, unit));
  useEffect(() => {
    let active = true;
    if (open)
      desk
        .api("unitAdviceRead", undefined, unit)
        .then((r: Data) => {
          if (active) {
            set(r);
            select("");
            edit(r.reviews[0]?.baseline ?? "");
          }
        })
        .catch(() => {
          if (active) tell("读取失败，请刷新。");
        });
    return () => {
      active = false;
    };
  }, [open, unit]);
  async function saveModel() {
    if (!candidate || !data) return;
    wait(true);
    tell("");
    try {
      await desk.api(
        "unitAdviceModel",
        { model: candidate, revision: data.revision },
        unit,
      );
      select("");
      tell("模型已验证并保存。");
    } catch (e) {
      tell(errors[(e as Error).message] ?? "模型验证失败，请稍后重试。");
    } finally {
      await read().catch(() => {});
      wait(false);
    }
  }
  async function submit(review?: string, accept = false) {
    wait(true);
    tell("");
    try {
      if (review) await desk.api("unitAdviceDecide", { review, accept }, unit);
      else await desk.api("unitAdviceRun", { baseline: plan }, unit);
      await read();
    } catch (e) {
      tell(errors[(e as Error).message] ?? "保存失败，请刷新后重试。");
      await read().catch(() => {});
    } finally {
      wait(false);
    }
  }
  return (
    <details
      className="kit-card keeper-model"
      onToggle={(e) => show(e.currentTarget.open)}
    >
      <summary>
        <span>智能养殖</span> · <span>小比兜模型设置</span>
      </summary>
      {notice && <p role="status">{notice}</p>}
      {open && !data && !notice && <p role="status">正在读取模型配置…</p>}
      {open && data && (
        <div className="stack">
          <div className="keeper-config">
            <strong>小比兜共用模型</strong>
            <p>
              {data.provider === "bailian" ? "阿里云百炼" : data.provider} ·{" "}
              {data.model} · {data.configured ? "已配置" : "待配置 API Key"}
            </p>
            <small>
              验证通过后，所有饲养单元的小比兜问答、计划调整和智能养殖分析都会使用所选模型。
            </small>
            {data.models.length > 0 && (
              <div className="inline-form">
                <label>
                  所有饲养单元的分析模型
                  <select
                    value={candidate || data.model}
                    disabled={busy}
                    onChange={(e) => select(e.target.value)}
                  >
                    {Array.from(new Set([data.model, ...data.models])).map(
                      (m) => (
                        <option key={m}>{m}</option>
                      ),
                    )}
                  </select>
                </label>
                <button
                  className="major"
                  disabled={
                    busy ||
                    !data.configured ||
                    !candidate ||
                    candidate === data.model
                  }
                  onClick={saveModel}
                >
                  验证并使用
                </button>
              </div>
            )}
          </div>
          <label>
            当前关爱计划及最近一次投喂
            <textarea
              value={plan}
              maxLength={1000}
              onChange={(e) => edit(e.target.value)}
              placeholder="填写当前投喂安排、上次进食和晒背灯时段"
            />
          </label>
          <small>
            提交后，模型会读取本单元最近的摄像头画面、实测数据和以上计划。采纳意见只记入档案，如需调整日程，请使用「小比兜 · 关爱计划」。
          </small>
          <div>
            <button
              disabled={busy || !plan.trim() || !data.configured}
              onClick={() => submit()}
            >
              {busy ? "处理中…" : "分析本单元"}
            </button>{" "}
            <button
              disabled={busy}
              onClick={() => read().catch(() => tell("刷新失败。"))}
            >
              刷新分析记录
            </button>
          </div>
          {data.reviews.map((r) => (
            <article key={r.id}>
              <h4>
                {new Date(r.created).toLocaleString()} · {states[r.state]}
              </h4>
              <small>分析模型 · {r.model}</small>
              <p>原计划 · {r.baseline}</p>
              <p>
                {r.evidence.frame
                  ? "画面 · " +
                    r.evidence.frame.asset +
                    " · " +
                    new Date(r.evidence.frame.at).toLocaleTimeString()
                  : "无近期画面"}
              </p>
              {r.evidence.readings.map((v) => (
                <p key={v.asset}>
                  {v.asset} · {new Date(v.at).toLocaleTimeString()} ·{" "}
                  {Object.entries(v.readings)
                    .map(([k, n]) => k + " " + n)
                    .join("，")}
                </p>
              ))}
              {r.result && (
                <>
                  {(["feeding", "health", "basking"] as const).map((k, i) => (
                    <p key={k}>
                      <b>
                        {["投喂", "健康观察", "晒背灯"][i]} ·{" "}
                        {r.result![k].decision}
                      </b>
                      　{r.result![k].reason}
                    </p>
                  ))}
                  <ul>
                    {r.result.tasks.map((v, i) => (
                      <li key={i}>{v}</li>
                    ))}
                  </ul>
                </>
              )}
              {r.state === "ready" && (
                <div>
                  <button disabled={busy} onClick={() => submit(r.id, true)}>
                    采纳为照护意见
                  </button>{" "}
                  <button disabled={busy} onClick={() => submit(r.id)}>
                    忽略建议
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {open && !data && notice && (
        <button
          onClick={() =>
            read()
              .then(() => tell(""))
              .catch(() => tell("读取失败，请重试。"))
          }
        >
          重新读取
        </button>
      )}
    </details>
  );
}
