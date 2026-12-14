import React, { useEffect, useState } from "react";
import type {
  KeeperPlanView,
  KeeperPlanEdit,
} from "../../../packages/contracts/keeper-plan";
import { type Desk, Modal, Tabs } from "./SupportCommon";
import { KeeperArchive, keeperTime } from "./KeeperArchive";

type Plan = NonNullable<KeeperPlanView["plan"]>;
const versionName = (plan: Plan) =>
  plan.revision === 0 ? "初始推荐" : `第 ${plan.revision} 版`;
const titles = {
  save: "修正计划",
  reset: "恢复推荐计划",
  enable: "启用自动执行",
  suggest: "提交修正建议",
};
type Dialog = keyof typeof titles;
const notices: Record<KeeperPlanEdit["action"], string> = {
  save: "计划已保存。核对新安排后，可重新启用自动执行。",
  reset: "已恢复推荐计划，自动执行已暂停。",
  enable: "自动执行已启用。设备实际响应请查看执行记录。",
  pause: "已暂停自动执行。请在「设备开关」核对当前通断状态。",
  suggest: "修正建议已提交，等待管理员处理。",
  resolve: "已标记为已处理。原计划保持不变。",
};
const errors: Record<string, string> = {
  CONFLICT: "计划、设备或成员信息已变化，请刷新后重新核对。",
  POWER_STALE: "设备读数已过期，请等待新的上报后刷新。",
  FORBIDDEN: "当前没有此操作的权限，请刷新查看最新状态。",
  INPUT: "请核对时间、光照时长和备注字数。",
  SLOW_DOWN: "提交较频繁，请稍后再试。",
};
const protection =
  "自动执行仅按计划开关照明、开启供氧。不会自动关闭供氧或调节加热。投喂和观察需由人完成。";

function PlanDialog({
  action,
  plan,
  busy,
  error,
  close,
  submit,
}: {
  action: Dialog;
  plan: Plan;
  busy: boolean;
  error: string;
  close: () => void;
  submit: (change: KeeperPlanEdit) => void;
}) {
  const [warning, warn] = useState("");
  function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const value = (name: string) => String(form.get(name) ?? "").trim();
    const revision = plan.revision,
      note = value("note");
    if (action === "save") {
      const lightOn = value("lightOn"),
        lightOff = value("lightOff"),
        mealAt = value("mealAt");
      const minutes = (s: string) =>
        Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
      const duration = minutes(lightOff) - minutes(lightOn);
      if (duration < 480 || duration > 720)
        return warn("关灯时间应在开灯后 8 至 12 小时。");
      submit({ action, revision, lightOn, lightOff, mealAt, note });
    } else if (action === "suggest") {
      if (!note) return warn("请填写具体的调整建议。");
      submit({ action, revision, note });
    } else if (action === "enable") {
      submit({ action, revision, approvalToken: plan.approvalToken });
    } else submit({ action, revision });
  }
  return (
    <Modal title={titles[action]} busy={busy} close={close}>
      <form className="stack" onSubmit={save} onChange={() => warn("")}>
        <strong>
          {plan.unit} · {versionName(plan)}
        </strong>
        {action === "save" && (
          <>
            <div className="kit-size">
              {(["lightOn", "lightOff", "mealAt"] as const).map((name, i) => (
                <label key={name}>
                  {["开灯", "关灯", "喂养观察"][i]}
                  <input
                    type="time"
                    min="06:00"
                    max="22:00"
                    required
                    name={name}
                    defaultValue={plan[name]}
                    disabled={busy}
                  />
                </label>
              ))}
            </div>
            <small>北京时间 06:00 至 22:00，光照时长为 8 至 12 小时。</small>
          </>
        )}
        {(action === "save" || action === "suggest") && (
          <label>
            {action === "save" ? "计划备注（选填）" : "修正建议"} · 最多 180 字
            <textarea
              name="note"
              disabled={busy}
              required={action === "suggest"}
              maxLength={180}
              defaultValue={action === "save" ? plan.note : ""}
            />
          </label>
        )}
        {action === "enable" && (
          <>
            <p>请现场核对插孔和设备，启用后从下一个计划时间开始执行。</p>
            <strong>插孔 1 加温器 · 插孔 2 氧气泵 · 插孔 3 照明灯</strong>
            <p>{protection}</p>
            <div>
              <b>请核对每日安排（北京时间）</b>
              {plan.tasks.map((task, i) => (
                <div className="keeper-task" key={i}>
                  <strong>{task.time}</strong>
                  <span>{task.title}</span>
                  <span>{task.mode}</span>
                </div>
              ))}
            </div>
          </>
        )}
        {action === "save" && (
          <p>保存后自动执行将暂停，核对安排后需重新启用。</p>
        )}
        {action === "reset" && (
          <p>将用推荐计划替换当前安排，清除本次修正并暂停自动执行。</p>
        )}
        {action === "suggest" && (
          <p>建议将交给管理员复核，不直接改变计划或设备状态。</p>
        )}
        {(warning || error) && <p role="alert">{warning || error}</p>}
        <div className="flow">
          <button className="major" disabled={busy} type="submit">
            {busy
              ? "正在提交…"
              : {
                  save: "保存计划",
                  reset: "确认恢复",
                  enable: "确认启用",
                  suggest: "提交建议",
                }[action]}
          </button>
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Panel({ desk, unit }: { desk: Desk; unit: string }) {
  const [view, setView] = useState<KeeperPlanView>();
  const [tab, select] = useState("schedule");
  const [dialog, show] = useState<Dialog>();
  const [busy, wait] = useState(true);
  const [error, fail] = useState("");
  const [notice, tell] = useState("");
  const [refresh, update] = useState(0);
  useEffect(() => {
    let current = true;
    wait(true);
    show(undefined);
    fail("");
    tell("");
    desk
      .api("keeperPlanRead", undefined, unit)
      .then((data) => {
        if (current) setView(data);
      })
      .catch(() => {
        if (current) {
          setView(undefined);
          fail("读取饲养计划失败，请重试。");
        }
      })
      .finally(() => {
        if (current) wait(false);
      });
    return () => {
      current = false;
    };
  }, [unit, desk.reload, refresh]);
  function open(action?: Dialog) {
    fail("");
    tell("");
    show(action);
  }
  async function change(body: KeeperPlanEdit) {
    if (busy) return;
    wait(true);
    fail("");
    tell("");
    try {
      setView(await desk.api("keeperPlanEdit", body, unit));
      show(undefined);
      tell(notices[body.action]);
    } catch (e) {
      const code = (e as Error).message;
      if (["CONFLICT", "POWER_STALE", "FORBIDDEN"].includes(code)) {
        show(undefined);
        setView(undefined);
      }
      fail(errors[code] ?? "提交结果未确认，请刷新后核对。");
    } finally {
      wait(false);
    }
  }
  const p = view?.plan;
  const items: Record<string, string> = {
    schedule: "每日安排",
    archive: "爱宠档案",
    history: "执行记录",
  };
  if (p?.canEdit || p?.canSuggest)
    items.suggestions = p.canEdit
      ? "修正建议（" + p.suggestions.length + "）"
      : "修正建议";
  const current = tab in items ? tab : "schedule";
  return (
    <div className="stack" aria-busy={busy}>
      <div className="flow between">
        <div className="flow">
          {p && (
            <>
              <strong>
                {p.unit} · {versionName(p)}
              </strong>
              <span className="eq-status" data-tone={p.enabled ? "" : "quiet"}>
                {p.enabled ? "自动执行已启用" : "自动执行未启用"}
              </span>
              <span className="eq-status" data-tone={p.online ? "" : "warn"}>
                {p.online ? "设备在线" : "暂无有效设备读数"}
              </span>
            </>
          )}
          <small>北京时间</small>
        </div>
        <button disabled={busy} onClick={() => update((n) => n + 1)}>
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
            label="小比兜饲养管理"
            selected={current}
            items={items}
            onSelect={select}
          />
          {current === "archive" ? (
            <KeeperArchive
              key={desk.reload + "-" + refresh}
              desk={desk}
              target={unit}
              archive={view.archive}
            />
          ) : !p ? (
            <p>暂无本单元的饲养计划。</p>
          ) : current === "schedule" ? (
            <>
              <div className="flow between">
                <div className="flow">
                  {p.canEdit && (
                    <>
                      <button disabled={busy} onClick={() => open("save")}>
                        修正计划
                      </button>
                      <button disabled={busy} onClick={() => open("reset")}>
                        恢复推荐计划
                      </button>
                    </>
                  )}
                  {p.canSuggest && !p.canEdit && (
                    <button disabled={busy} onClick={() => open("suggest")}>
                      提交修正建议
                    </button>
                  )}
                </div>
                {p.canEnable &&
                  (p.enabled ? (
                    <button
                      disabled={busy}
                      onClick={() =>
                        change({ action: "pause", revision: p.revision })
                      }
                    >
                      暂停自动执行
                    </button>
                  ) : (
                    <button
                      className="major"
                      disabled={busy || !p.online || !p.approvalToken}
                      onClick={() => open("enable")}
                    >
                      启用自动执行
                    </button>
                  ))}
              </div>
              <div className="keeper-config">
                <strong>
                  {p.species} · {p.age}
                </strong>
                {p.reason && <p>{p.reason}</p>}
                <small>{protection}</small>
              </div>
              <div>
                {p.tasks.map((task, i) => (
                  <div className="keeper-task" key={i}>
                    <strong>{task.time}</strong>
                    <div>
                      <b>{task.title}</b>
                      <small>{task.detail}</small>
                    </div>
                    <span className="eq-status" data-tone="quiet">
                      {task.mode}
                    </span>
                  </div>
                ))}
                {!p.tasks.length && <p>暂无任务。</p>}
              </div>
              {p.note && (
                <div className="eq-proof">
                  <b>计划备注</b>
                  <p>{p.note}</p>
                </div>
              )}
              {p.basis.length > 0 && (
                <div>
                  <b>制定依据</b>
                  {p.basis.map((text, i) => (
                    <p key={i}>{text}</p>
                  ))}
                </div>
              )}
            </>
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
                    请先在「每日安排」修正计划。标记已处理只会更新建议状态。
                  </small>
                  {!p.suggestions.length && <p>暂无待处理建议。</p>}
                  {p.suggestions.map((s) => (
                    <div key={s.id} className="keeper-task">
                      <small>{keeperTime(s.at)}</small>
                      <p>{s.note}</p>
                      <button
                        disabled={busy}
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
                <button disabled={busy} onClick={() => open("suggest")}>
                  提交修正建议
                </button>
              )}
            </>
          )}
          {dialog && p && (
            <PlanDialog
              action={dialog}
              plan={p}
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
      <summary>小比兜 AI 饲养计划</summary>
      {open && <Panel {...props} />}
    </details>
  );
}
