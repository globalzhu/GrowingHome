import React, { useState } from "react";
import type {
  KeeperPlanEdit,
  KeeperPlanView,
} from "../../../packages/contracts/keeper-plan";
import { Modal } from "./SupportCommon";
import { keeperTime } from "./KeeperArchive";
import {
  allManual,
  feederEffect,
  feedingDays,
  mealTimes,
  ModeSummary,
  modes,
  portions,
  SmartDialog,
} from "./KeeperSmart";

export type Plan = NonNullable<KeeperPlanView["plan"]>;
const fields = {
  lightOn: "开灯",
  lightOff: "关灯",
  oxygenAt: "打氧泵开启",
  mealAt: "人工喂养观察",
};
type TimeField = keyof typeof fields;
type Schedule = Record<TimeField | "note", string> & Pick<Plan, "smart">;
const times = (p: Plan) =>
  (Object.keys(fields) as TimeField[]).filter(
    (k) => k !== "oxygenAt" || p.hasPump,
  );
const schedule = (p: Schedule): Schedule => ({
  lightOn: p.lightOn,
  lightOff: p.lightOff,
  oxygenAt: p.oxygenAt,
  mealAt: p.mealAt,
  note: p.note,
});
const titles = {
  smart: "智能饲养计划",
  save: "调整关爱计划",
  apply: "核对小比兜的建议",
  reset: "恢复推荐日程",
  enable: "启用自动执行",
  suggest: "提交调整建议",
  withdraw: "撤回变更",
};
export type Dialog = keyof typeof titles;

function deviceSchedule(s: Schedule) {
  const selected = s.smart
    ? modes(s.smart)
    : { light: true, bask: false, oxygen: true };
  return [
    selected.light ? "自动 " + s.lightOn + "–" + s.lightOff : "手动",
    selected.bask && s.smart
      ? "自动 " + s.smart.baskOn + "–" + s.smart.baskOff
      : "手动",
    selected.oxygen ? "自动 " + s.oxygenAt : "手动",
    !s.smart
      ? "独立设置"
      : s.smart.feed
        ? "自动 " +
          feedingDays(s.smart.weekdays) +
          " " +
          mealTimes(s).join("、")
        : s.smart.devices
          ? "手动"
          : "独立设置",
  ];
}

function Differences({ plan, next }: { plan: Plan; next: Schedule }) {
  const oldModes = deviceSchedule(plan),
    newModes = deviceSchedule(next);
  const changes = (
    plan.smart || next.smart
      ? ["照明灯", "晒背灯", "氧气泵", "喂食器"].map((name, i) => [
          name,
          oldModes[i],
          newModes[i],
        ])
      : times(plan).map((k) => [fields[k], plan[k], next[k]])
  ).filter(([, old, value]) => old !== value);
  if (!changes.length && next.note === plan.note)
    return <p>与现行计划一致。</p>;
  return (
    <dl className="care-diff">
      {changes.map(([name, old, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>
            <del>{old}</del> → <b>{value}</b>
          </dd>
        </div>
      ))}
      {next.note !== plan.note && (
        <div>
          <dt>备注</dt>
          <dd>{next.note || "清空备注"}</dd>
        </div>
      )}
    </dl>
  );
}

function guardrails(p: Plan) {
  const scope = p.hasPump
    ? "1 号加温器 · 2 号打氧泵 · 3 号照明灯。计划仅开关照明和开启打氧泵。"
    : "计划仅开关照明，不调节加温器。";
  return p.outlets.some((o) => o.outlet === 4)
    ? scope + "4 号晒背灯需手动开关。"
    : scope;
}

export function PlanDialog({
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
  const [draft, setDraft] = useState(() => schedule(plan));
  const [suggestion, suggest] = useState("");
  if (action === "smart" || (action === "enable" && plan.painted)) {
    return (
      plan.painted && (
        <SmartDialog
          plan={plan}
          painted={plan.painted}
          enabling={action === "enable"}
          busy={busy}
          error={error}
          close={close}
          submit={submit}
        />
      )
    );
  }
  const { revision, approvalToken, pending, assessment } = plan;
  const propose = ["save", "apply", "reset"].includes(action);
  const minutes = (s: string) =>
    Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const length = minutes(draft.lightOff) - minutes(draft.lightOn);
  const valid = length >= 480 && length <= 720;
  const unchanged =
    times(plan).every((k) => plan[k] === draft[k]) &&
    plan.note === draft.note.trim();
  function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    switch (action) {
      case "save":
        if (valid && !unchanged)
          submit({
            action,
            revision,
            approvalToken,
            ...draft,
            note: draft.note.trim(),
          });
        break;
      case "apply":
        if (assessment && plan.assessmentCurrent)
          submit({
            action: "save",
            revision,
            approvalToken,
            assessmentAt: assessment.at,
            ...schedule(assessment.recommendation),
          });
        break;
      case "suggest":
        if (suggestion.trim())
          submit({ action, revision, note: suggestion.trim() });
        break;
      case "withdraw":
        if (pending?.canWithdraw)
          submit({
            action,
            revision,
            id: pending.id,
            ...(pending.smart && { smartToken: plan.painted?.token }),
          });
        break;
      case "reset":
      case "enable":
        submit({ action, revision, approvalToken });
        break;
    }
  }
  return (
    <Modal title={titles[action]} busy={busy} close={close}>
      <form className="stack" onSubmit={save}>
        <strong>{plan.unit} · 北京时间</strong>
        {action === "save" && (
          <>
            <div className="care-edit">
              {times(plan).map((k) => (
                <label key={k}>
                  {fields[k]}
                  <input
                    type="time"
                    name={k}
                    min="06:00"
                    max="22:00"
                    required
                    disabled={busy}
                    value={draft[k]}
                    onChange={(e) =>
                      setDraft({ ...draft, [k]: e.target.value })
                    }
                  />
                </label>
              ))}
            </div>
            <small>
              可选 06:00 至 22:00。
              {plan.hasPump && "打氧泵已开启时跳过，不会自动停氧。"}
            </small>
            {!valid && <p role="alert">开灯后需连续照明 8 至 12 小时。</p>}
            <label>
              共享备注（选填）
              <textarea
                maxLength={180}
                name="note"
                value={draft.note}
                disabled={busy}
                placeholder="例如观察每只爱宠是否进食，及时清理残饵"
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              />
            </label>
            {!unchanged && <Differences plan={plan} next={draft} />}
          </>
        )}
        {action === "apply" && assessment && (
          <>
            <p>{assessment.reason}</p>
            <Differences plan={plan} next={assessment.recommendation} />
          </>
        )}
        {action === "reset" && (
          <p>恢复按物种和年龄推荐的每日安排，并清空手动备注。</p>
        )}
        {action === "suggest" && (
          <label>
            调整建议 · 最多 180 字
            <textarea
              name="note"
              required
              maxLength={180}
              value={suggestion}
              disabled={busy}
              onChange={(e) => suggest(e.target.value)}
            />
          </label>
        )}
        {action === "withdraw" && pending && (
          <>
            <Differences plan={plan} next={pending} />
            <p>撤回后将结束本次审批，现行日程不变。</p>
          </>
        )}
        {action === "enable" &&
          plan.tasks.map((t, i) => (
            <div className="flow between" key={i}>
              <b>
                {t.time}　{t.title}
              </b>
              <small>{t.mode === "人工" ? "需人工完成" : "设备执行"}</small>
            </div>
          ))}
        {(propose || action === "enable") && (
          <div className="keeper-config">
            <b>
              {propose && plan.requiresConsent
                ? "审批期间沿用现行计划。认养人同意变更后，自动执行暂停，请另行启用。"
                : action === "enable"
                  ? plan.requiresConsent
                    ? "如认养人尚未确认现行计划，本次将发起审批。获同意后按设备条件自动执行。"
                    : "从下一项任务开始执行。"
                  : plan.smart
                    ? "恢复普通计划后自动执行暂停。请核对灯具和喂食器。"
                    : "本单元暂无认养人。已绑定设备且满足条件时，保存后自动执行。"}
            </b>
            <p>请核对插孔。{guardrails(plan)}</p>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="flow">
          <button
            className="major"
            disabled={
              busy ||
              (action === "save" && (!valid || unchanged)) ||
              (action === "suggest" && !suggestion.trim())
            }
            type="submit"
          >
            {busy
              ? "正在提交…"
              : propose
                ? plan.requiresConsent
                  ? "提交认养人审批"
                  : "确认并保存"
                : action === "enable"
                  ? "确认启用"
                  : action === "withdraw"
                    ? "确认撤回"
                    : "提交建议"}
          </button>
          <button disabled={busy} type="button" onClick={close}>
            取消
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Readings({ plan: p }: { plan: Plan }) {
  return (
    <div className="care-power">
      <div className="flow between">
        <b>设备读数</b>
        <small>
          {p.observedAt ? "上报于 " + keeperTime(p.observedAt) : "尚无上报"}
        </small>
      </div>
      {p.outlets?.length > 0 && (
        <div className="care-outlets" data-count={p.outlets.length}>
          {p.outlets.map((o) => {
            const state = p.online ? o.on : null;
            return (
              <div
                key={o.outlet}
                data-state={state == null ? "unknown" : state ? "on" : "off"}
              >
                <small>
                  {o.outlet} 号 · {o.outlet === 2 ? "打氧泵" : o.label}
                </small>
                <b>
                  {state == null ? "暂无读数" : state ? "已开启" : "已关闭"}
                </b>
              </div>
            );
          })}
        </div>
      )}
      {p.smart ? (
        <>
          <small>
            手动项目不安排任务。不自动停氧，不操作加热棒。暂停计划不会立即关灯。
          </small>
          {!p.smart.feed && p.painted?.feeder?.automatic && (
            <p className="care-warn">
              喂食器仍有独立定时。要停止自动投喂，请应用手动模式。
            </p>
          )}
        </>
      ) : (
        p.outlets.some((o) => o.outlet === 4) && (
          <small>照明计划只控制 3 号照明灯。4 号晒背灯需手动开关。</small>
        )
      )}
      {p.smart?.feed && (
        <p
          className={
            p.enabled && !p.painted?.feeder?.active ? "care-warn" : undefined
          }
        >
          喂食器 · {feedingDays(p.smart.weekdays)} {mealTimes(p).join("、")} ·{" "}
          {p.painted?.hold
            ? "近期有拒食记录，暂停自动投喂"
            : p.painted?.feeder?.active
              ? "联动已启用"
              : "联动未启用，请核对「设备开关」中的独立设置"}
          <small>
            {portions(mealTimes(p).length, p.painted?.feeder?.seconds)}
          </small>
        </p>
      )}
    </div>
  );
}

function Assessment({
  plan: p,
  disabled,
  assessing,
  assess,
}: {
  plan: Plan;
  disabled: boolean;
  assessing: boolean;
  assess: () => void;
}) {
  const a = p.assessment;
  const urgent = a?.health === "需尽快就医";
  const flag = urgent || a?.health === "疑似生病";
  return (
    <div className="care-assessment stack tight">
      <div className="flow between">
        <h3>爱宠状态与心情</h3>
        {p.canAssess && (
          <button disabled={disabled} onClick={assess}>
            {assessing ? "分析中…" : a ? "重新分析" : "AI 分析"}
          </button>
        )}
      </div>
      {p.canAssess && (
        <small>
          分析会将近期最多 3
          帧已授权画面、脱敏档案与读数发送给后台选定的模型。仅生成建议。
        </small>
      )}
      {assessing && <p role="status">小比兜正在分析本单元的观察记录…</p>}
      {a ? (
        <>
          <small>
            {keeperTime(a.at)} · {a.hasImage ? "含画面" : "无可用画面"} ·{" "}
            {a.model}
          </small>
          {!p.assessmentCurrent && (
            <p className="care-warn">这是历史观察，重新分析后再采纳建议。</p>
          )}
          <div className="care-signals">
            <div data-alert={flag}>
              <small>健康观察</small>
              <b>{a.health}</b>
            </div>
            <div>
              <small>可能的心情</small>
              <b>{a.mood}</b>
            </div>
          </div>
          <small>置信度 · {a.confidence}　AI 观察不能代替兽医诊断。</small>
          {a.advice && (
            <p
              role={urgent && p.assessmentCurrent ? "alert" : undefined}
              className={flag ? "care-warn" : undefined}
            >
              {a.advice}
            </p>
          )}
          {a.evidence.length > 0 && (
            <ul>
              {a.evidence.map((v, i) => (
                <li key={i}>{v}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p>
          {p.canAssess
            ? "还没有分析记录。"
            : "暂时无法分析，请核对爱宠档案和模型设置。"}
        </p>
      )}
    </div>
  );
}

export function KeeperSchedule({
  plan: p,
  busy,
  assessing,
  open,
  assess,
  pause,
}: {
  plan: Plan;
  busy: boolean;
  assessing: boolean;
  open: (mode: Dialog) => void;
  assess: () => void;
  pause: () => void;
}) {
  const q = p.pending,
    a = p.assessment;
  const next = a?.recommendation;
  const changed =
    next && (times(p).some((k) => p[k] !== next[k]) || next.note !== p.note);

  const disabled = busy || assessing;
  return (
    <>
      {q && (
        <div className="care-pending">
          <div className="flow between">
            <b>
              等待认养人同意 · {q.approved} / {q.required} 已同意
            </b>
            <small>{keeperTime(q.at)}</small>
            {q.canWithdraw && (
              <button disabled={disabled} onClick={() => open("withdraw")}>
                撤回变更
              </button>
            )}
          </div>
          {q.smart && <ModeSummary smart={q.smart} />}
          <Differences plan={p} next={q} />
          {q.smart?.feed && (
            <small>
              {feedingDays(q.smart.weekdays)} {mealTimes(q).join("、")} ·{" "}
              {portions(mealTimes(q).length, p.painted?.feeder?.seconds)}。
              {q.automatic && "请核对全缸实际出粮量，避免额外手喂。"}
            </small>
          )}
          {q.reason && <p>{q.reason}</p>}
          <small>
            审批期间沿用原计划。
            {q.smart?.devices
              ? (q.automatic ? "同意后应用所选模式。" : "同意后") +
                feederEffect(
                  q.smart.feed,
                  q.automatic,
                  p.painted?.feeder ?? null,
                )
              : q.automatic
                ? "同意后，设备条件满足时自动执行。"
                : "同意后更新计划，自动执行暂停。"}
          </small>
        </div>
      )}
      <div className="care-columns">
        <div className="stack">
          <div className="care-agenda">
            <div className="flow between">
              <h3>{p.smart ? "智能饲养计划" : "每日安排"}</h3>
              <div className="flow">
                {!q && p.painted?.canEdit && (
                  <button
                    className="major"
                    disabled={disabled}
                    onClick={() => open("smart")}
                  >
                    {p.smart ? "调整智能计划" : "智能饲养计划"}
                  </button>
                )}
                {!q && p.canEdit && !p.painted && (
                  <>
                    <button
                      className="flat"
                      disabled={disabled}
                      onClick={() => open("reset")}
                    >
                      {p.smart ? "恢复普通计划" : "恢复推荐"}
                    </button>
                    {!p.smart && (
                      <button
                        className="major"
                        disabled={disabled}
                        onClick={() => open("save")}
                      >
                        调整关爱计划
                      </button>
                    )}
                  </>
                )}
                {p.canSuggest && !p.canEdit && (
                  <button disabled={disabled} onClick={() => open("suggest")}>
                    提交调整建议
                  </button>
                )}
              </div>
            </div>
            {p.smart && <ModeSummary smart={p.smart} />}
            <ol className="care-timeline">
              {p.tasks.map((task, i) => (
                <li key={i}>
                  <strong>{task.time}</strong>
                  <div>
                    <div className="flow between">
                      <b>{task.title}</b>
                      <span
                        className="eq-status"
                        data-tone={task.mode === "设备自动" ? "" : "quiet"}
                      >
                        {task.mode}
                      </span>
                    </div>
                    <small>{task.detail}</small>
                  </div>
                </li>
              ))}
            </ol>
            {!p.tasks.length && (
              <p>{p.smart ? "未安排自动任务。" : "暂无任务。"}</p>
            )}
            {p.note && (
              <p className="care-note">
                <b>共享备注</b>　{p.note}
              </p>
            )}
            {!!p.basis.length && (
              <details>
                <summary>现行计划依据</summary>
                {p.basis.map((v, i) => (
                  <p key={i}>{v}</p>
                ))}
              </details>
            )}
          </div>
          {a && (
            <div className="care-assessment stack tight">
              <h3>
                {p.assessmentCurrent
                  ? changed
                    ? "为什么建议调整"
                    : "为什么这样安排"
                  : "上次分析依据"}
              </h3>
              {a.origin && <small>原产地 · {a.origin}</small>}
              {a.habits && <small>习性 · {a.habits}</small>}
              <p>{a.reason}</p>
              {p.assessmentCurrent && !p.smart && !p.painted && (
                <Differences plan={p} next={a.recommendation} />
              )}
              {(p.smart || p.painted) && (
                <small>分析仅供参考，调整请使用智能饲养计划。</small>
              )}
              {!p.smart &&
                !p.painted &&
                p.canEdit &&
                changed &&
                p.assessmentCurrent &&
                !p.pending && (
                  <button disabled={disabled} onClick={() => open("apply")}>
                    核对并采用建议
                  </button>
                )}
            </div>
          )}
        </div>
        <div className="stack">
          <div className="care-execution">
            <div className="flow between">
              <h3>
                {p.enabled
                  ? "自动执行已启用"
                  : p.smart && allManual(p.smart)
                    ? "计划设为全部手动"
                    : "自动执行已暂停"}
              </h3>
              {p.canEnable &&
                (p.enabled ? (
                  <button disabled={busy} onClick={pause}>
                    暂停自动执行
                  </button>
                ) : (
                  <button
                    disabled={
                      disabled ||
                      !p.ready ||
                      !p.approvalToken ||
                      !!q ||
                      (!!p.smart && !p.painted?.canEdit)
                    }
                    onClick={() => open("enable")}
                  >
                    {p.smart && allManual(p.smart)
                      ? "应用设备模式"
                      : "启用自动执行"}
                  </button>
                ))}
            </div>
            {p.pending && p.enabled && (
              <small>暂停当前计划也会取消本次待审批变更。</small>
            )}
            {p.reason && (
              <p className={!p.ready ? "care-warn" : undefined}>{p.reason}</p>
            )}
            <Readings plan={p} />
          </div>
          <Assessment
            plan={p}
            disabled={disabled}
            assessing={assessing}
            assess={assess}
          />
        </div>
      </div>
    </>
  );
}
