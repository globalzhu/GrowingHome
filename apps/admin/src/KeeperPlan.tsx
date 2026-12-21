import React, { useEffect, useRef, useState } from "react";
import type {
  KeeperPlanView,
  KeeperPlanEdit,
} from "../../../packages/contracts/keeper-plan";
import { type Desk, Tabs } from "./SupportCommon";
import { KeeperArchive, keeperTime } from "./KeeperArchive";
import { allManual } from "./KeeperSmart";
import {
  KeeperSchedule,
  PlanDialog,
  type Dialog,
  type Plan,
} from "./KeeperSchedule";

function confirmation(body: KeeperPlanEdit, plan: Plan | null) {
  switch (body.action) {
    case "smart":
      if (plan?.pending)
        return "智能饲养计划已提交，等待认养人同意。现行计划保持不变。";
      if (!body.start) return "智能计划已保存并暂停，独立定时保持不变。";
      if (allManual(body.smart))
        return "已应用全部手动，定时投喂已停止。插孔当前状态保持不变。";
      if (!plan?.enabled) return "计划尚未启用，请刷新后核对设备状态。";
      return body.smart.feed
        ? "设备模式已应用，自动投喂记录可在「设备开关」查看。"
        : "设备模式已应用，定时投喂已停止，手喂权限保持不变。";
    case "save":
    case "reset":
      if (plan?.pending)
        return "变更已提交，等待认养人同意。现行计划保持不变。";
      return plan?.enabled
        ? "关爱计划已更新，从下一项任务开始执行。"
        : "关爱计划已更新，请核对自动执行状态。";
    case "enable":
      return plan?.pending
        ? "已提交启用申请，等待认养人同意。"
        : plan?.enabled
          ? "自动执行已启用，请在「执行记录」查看插孔回执。"
          : "尚未启用，请核对设备与审批状态。";
    case "pause":
      return "已暂停自动执行，当前开关状态保持不变。";
    case "suggest":
      return "调整建议已提交，等待处理。";
    case "resolve":
      return "建议已标记为已处理，现行计划保持不变。";
    case "withdraw":
      return "已撤回变更，现行计划保持不变。";
  }
}
const errors: Record<string, string> = {
  CONFLICT: "计划、成员或设备信息已变化，请刷新并重新核对。",
  POWER_STALE: "设备暂不满足执行条件，请刷新查看原因。",
  FEEDER_STALE: "喂食器设置已经变化，请刷新后再次核对。",
  FEEDER_PLAN: "请核对投喂时间及喂食器的每日上限。",
  FEEDER_GAP: "两份投喂间隔过短，请核对最短间隔设置。",
  FEEDER_UNSAFE:
    "喂食器暂不满足联动条件，请复核现场记录及「设备开关」中的设置。",
  FORBIDDEN: "当前没有此操作的权限，请刷新核对。",
  INPUT: "请核对时间、光照时长和备注字数。",
  SLOW_DOWN: "操作较频繁，请稍后再试。每个单元每分钟可分析一次。",
  MODEL_UNAVAILABLE: "分析模型暂不可用，请检查小比兜模型设置。",
  NO_FRESH_EVIDENCE: "暂无近期观察资料，请核对档案和摄像头。",
  INVALID_PROPOSAL: "分析结果未通过校验，请稍后再试。",
};

function Panel({ desk, unit }: { desk: Desk; unit: string }) {
  const [view, setView] = useState<KeeperPlanView>();
  const [tab, select] = useState("schedule");
  const [dialog, show] = useState<{ action: Dialog; plan: Plan }>();
  const [busy, wait] = useState(true);
  const [assessing, analyze] = useState(false);
  const [error, fail] = useState("");
  const [notice, tell] = useState("");
  const [refresh, update] = useState(0);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => tell(""), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const generation = useRef(0);

  useEffect(() => {
    const id = ++generation.current;
    wait(true);
    fail("");
    tell("");
    desk
      .api("keeperPlanRead", undefined, unit)
      .then((data) => {
        if (id === generation.current) setView(data);
      })
      .catch(() => {
        if (id === generation.current) {
          setView(undefined);
          fail("读取关爱计划失败，请重试。");
        }
      })
      .finally(() => {
        if (id === generation.current) wait(false);
      });
    return () => {
      generation.current++;
    };
  }, [unit, refresh]);

  // Keep outlet states and adopter consent in sync while the schedule is visible.
  // A confirmation dialog retains its reviewed snapshot, even across a slow read.
  const poll =
    !!view?.plan && tab === "schedule" && !busy && !dialog && !assessing;
  useEffect(() => {
    if (!poll) return;
    const id = generation.current;
    let active = true,
      loading = false;
    const read = async () => {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const fresh = await desk.api("keeperPlanRead", undefined, unit);
        if (active && id === generation.current) {
          setView(fresh);
          tell("");
        }
      } catch {
        if (active && id === generation.current) {
          setView(undefined);
          fail("状态同步中断，请刷新后核对计划。");
        }
      } finally {
        loading = false;
      }
    };
    const timer = setInterval(read, 10000);
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [poll, unit]);

  const p = view?.plan;
  function open(action?: Dialog) {
    generation.current++;
    fail("");
    tell("");
    show(action && p ? { action, plan: p } : undefined);
  }
  async function change(body?: KeeperPlanEdit) {
    if (!p || busy || (assessing && body?.action !== "pause")) return;
    const id = ++generation.current;
    wait(!!body);
    analyze(!body);
    fail("");
    tell("");
    try {
      const next: KeeperPlanView = body
        ? await desk.api("keeperPlanEdit", body, unit)
        : await desk.api("keeperPlanAssess", { revision: p.revision }, unit);
      if (id !== generation.current) return;
      setView(next);
      show(undefined);
      tell(
        body
          ? (confirmation(body, next.plan) ?? "")
          : "已更新小比兜的观察与建议，现行计划保持不变。",
      );
    } catch (e) {
      if (id !== generation.current) return;
      const code = (e as Error).message;
      if (
        [
          "CONFLICT",
          "POWER_STALE",
          "FEEDER_STALE",
          "FEEDER_UNSAFE",
          "FORBIDDEN",
        ].includes(code)
      ) {
        show(undefined);
        setView(undefined);
      }
      fail(
        errors[code] ??
          (body
            ? "提交结果未确认，请刷新后核对。"
            : "未能获取新的观察结果，请稍后重试。"),
      );
    } finally {
      if (id === generation.current) {
        wait(false);
        analyze(false);
      }
    }
  }
  const items: Record<string, string> = {
    schedule: "每日安排",
    archive: "爱宠档案",
    history: "执行记录",
  };
  if (p?.canEdit || p?.canSuggest)
    items.suggestions = p.canEdit
      ? "调整建议（" + p.suggestions.length + "）"
      : "调整建议";
  const current = tab in items ? tab : "schedule";
  return (
    <div className="stack care-panel" aria-busy={busy}>
      <div className="flow between care-heading">
        {p && (
          <div>
            <div className="flow">
              <h2>{p.unit}</h2>
              <span
                className="eq-status"
                data-tone={p.requiresConsent ? "" : "quiet"}
              >
                {p.requiresConsent ? "变更需认养人同意" : "暂无认养人"}
              </span>
            </div>
            <small>
              {p.species} · {p.age} ·{" "}
              {p.revision === 0 ? "初始推荐" : "第 " + p.revision + " 版"} ·
              北京时间
            </small>
          </div>
        )}
        <button
          disabled={busy || assessing}
          onClick={() => update((n) => n + 1)}
        >
          {busy && !view ? "正在读取…" : "刷新计划与记录"}
        </button>
      </div>
      {error && !dialog && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="note">
          {notice}
        </p>
      )}
      {view && (
        <>
          <Tabs
            label="小比兜关爱计划"
            selected={current}
            items={items}
            onSelect={select}
          />
          {current === "archive" ? (
            <KeeperArchive
              key={refresh}
              desk={desk}
              target={unit}
              archive={view.archive}
            />
          ) : !p ? (
            <p>暂无本单元的关爱计划。</p>
          ) : current === "schedule" ? (
            <KeeperSchedule
              plan={p}
              busy={busy}
              assessing={assessing}
              open={open}
              assess={() => change()}
              pause={() => change({ action: "pause", revision: p.revision })}
            />
          ) : current === "history" ? (
            <div className="keeper-list">
              {p.history.length === 0 && <p>暂无执行记录。</p>}
              {p.history.map((item) => (
                <div className="keeper-task" key={item.id}>
                  <small>{keeperTime(item.at)}</small>
                  <div>
                    <b>{item.title}</b>
                    <p>{item.detail}</p>
                  </div>
                  <strong>{item.result}</strong>
                </div>
              ))}
            </div>
          ) : (
            <>
              {p.canEdit && (
                <>
                  <small>
                    如需采纳，请先在「每日安排」调整关爱计划。标记已处理只更新建议状态。
                  </small>
                  {!p.suggestions.length && <p>暂无待处理建议。</p>}
                  {p.suggestions.map((s) => (
                    <div key={s.id} className="keeper-task">
                      <small>{keeperTime(s.at)}</small>
                      <p>{s.note}</p>
                      <button
                        disabled={busy || assessing}
                        onClick={() =>
                          change({
                            action: "resolve",
                            id: s.id,
                            revision: p.revision,
                          })
                        }
                      >
                        标记已处理
                      </button>
                    </div>
                  ))}
                </>
              )}
              {p.canSuggest && (
                <button
                  disabled={busy || assessing}
                  onClick={() => open("suggest")}
                >
                  提交调整建议
                </button>
              )}
            </>
          )}
          {dialog && (
            <PlanDialog
              {...dialog}
              close={() => open()}
              busy={busy}
              error={error}
              submit={change}
            />
          )}
        </>
      )}
    </div>
  );
}

export function KeeperPlan(props: { desk: Desk; unit: string }) {
  const [open, show] = useState(false);
  return (
    <details
      className="kit-card keeper-plan"
      onToggle={(e) => show(e.currentTarget.open)}
    >
      <summary>小比兜 · 关爱计划</summary>
      {open && <Panel key={props.unit + "-" + props.desk.reload} {...props} />}
    </details>
  );
}
