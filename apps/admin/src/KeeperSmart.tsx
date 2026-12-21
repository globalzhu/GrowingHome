import React, { useState } from "react";
import type { KeeperPlanEdit } from "../../../packages/contracts/keeper-plan";
import type { Plan } from "./KeeperSchedule";
import { Modal } from "./SupportCommon";

const dayNames = ["一", "二", "三", "四", "五", "六", "日"];
export const feedingDays = (days: number[]) =>
  days.length === 7
    ? "每天"
    : days.map((d) => "周" + dayNames[d - 1]).join("、");

type Painted = NonNullable<Plan["painted"]>;
type Draft = Painted["recommended"];
const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
export const mealTimes = (d: Pick<Plan, "mealAt" | "smart">) => [
  d.mealAt,
  ...(d.smart?.extraTimes ?? []),
];
export function portions(count: number, seconds?: number | null) {
  return (
    `全缸分 ${count} 小份` +
    (seconds
      ? ` · 每次 ${seconds} 秒 · 投喂日电机共 ${count * seconds} 秒`
      : " · 每次时长待核实")
  );
}

function issue(draft: Draft, feeder: Painted["feeder"]) {
  const { lightOn, lightOff, smart: s } = draft;
  const length = minutes(lightOff) - minutes(lightOn);
  if (!(length >= 600 && length <= 720))
    return "照明时长需在 10 至 12 小时之间。";
  if (
    s.baskOn < lightOn ||
    s.baskOff > lightOff ||
    minutes(s.baskOff) - minutes(s.baskOn) < 60
  )
    return "晒背时段需在照明时段内，且至少持续 1 小时。";
  if (!s.feed) return "";
  if (!s.weekdays.length) return "请至少选择一个投喂日。";
  const times = mealTimes(draft);
  if (feeder?.dailyLimit && times.length > feeder.dailyLimit)
    return `超出喂食器每天 ${feeder.dailyLimit} 次的上限，请减少份数。`;
  if (times.some((t) => !t || t < s.baskOn || t >= s.baskOff))
    return "请在晒背灯开启后、关闭前安排投喂。";
  const gap = Math.max(60, feeder?.minGapMinutes ?? 0);
  if (times.some((t, i) => i > 0 && minutes(t) - minutes(times[i - 1]) < gap))
    return `请按先后顺序安排，每份至少间隔 ${gap} 分钟。`;
  return "";
}

export function SmartDialog({
  plan: p,
  painted,
  enabling,
  busy,
  error,
  close,
  submit,
}: {
  plan: Plan;
  painted: Painted;
  enabling: boolean;
  busy: boolean;
  error: string;
  close: () => void;
  submit: (change: KeeperPlanEdit) => void;
}) {
  const { recommended, feeder: f } = painted;
  const [draft, edit] = useState<Draft>(() =>
    p.smart
      ? {
          lightOn: p.lightOn,
          lightOff: p.lightOff,
          oxygenAt: p.oxygenAt,
          mealAt: p.mealAt,
          note: p.note,
          smart: p.smart,
        }
      : { ...recommended, note: p.note },
  );
  const [start, setStart] = useState(enabling || p.enabled);
  const [confirmed, confirm] = useState(false);
  const s = draft.smart;
  const meals = mealTimes(draft);
  const limit = Math.min(4, f?.dailyLimit || 4);
  function update(fields: Partial<Draft>) {
    confirm(false);
    edit({ ...draft, ...fields });
  }
  function adjust(fields: Partial<Draft["smart"]>) {
    update({ smart: { ...s, ...fields } });
  }
  function setMeals([mealAt, ...extraTimes]: string[]) {
    update({ mealAt, smart: { ...s, extraTimes } });
  }
  function time(
    key: "lightOn" | "lightOff" | "oxygenAt" | "mealAt" | "baskOn" | "baskOff",
    label: string,
  ) {
    const bask = key === "baskOn" || key === "baskOff";
    return (
      <label>
        {label}
        <input
          type="time"
          name={key}
          min="06:00"
          max="22:00"
          required
          disabled={busy}
          value={bask ? s[key] : draft[key]}
          onChange={(e) =>
            bask
              ? adjust({ [key]: e.target.value })
              : update({ [key]: e.target.value })
          }
        />
      </label>
    );
  }
  const why =
    issue(draft, f) ||
    (start &&
      (!p.canEnable || !p.ready || !painted.baskReady
        ? "请刷新并核对插排、晒背灯安装和设备读数。"
        : s.feed && painted.hold
          ? "近两天有拒食记录，复核前请取消联动喂食。"
          : s.feed && (!f?.ready || !f.seconds)
            ? f?.reason || "请先在「设备开关」核对喂食器设置。"
            : ""));
  const blocked = busy || !!why || (start && !confirmed);
  const text = start ? "保存并启用" : "保存并暂停";
  return (
    <Modal title="智能饲养计划" busy={busy} close={close}>
      <form
        className="stack care-smart"
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked) return;
          submit({
            ...draft,
            smart: s.feed ? s : { ...s, extraTimes: [] },
            action: "smart",
            revision: p.revision,
            approvalToken: p.approvalToken,
            smartToken: painted.token,
            note: draft.note.trim(),
            start,
            confirmed: start && confirmed,
          });
        }}
      >
        <div className="flow between">
          <strong>{p.unit} · 北京时间</strong>
          <button
            type="button"
            disabled={busy}
            onClick={() => update({ ...recommended, note: draft.note })}
          >
            填入东锦推荐
          </button>
        </div>
        <div className="care-edit">
          {time("lightOn", "3 号 · 开照明灯")}
          {time("baskOn", "4 号 · 开晒背灯")}
          {time("oxygenAt", "2 号 · 检查并开启氧气泵")}
          {time("lightOff", "关照明灯")}
          {time("baskOff", "关晒背灯")}
          {!s.feed && time("mealAt", "人工喂养观察")}
        </div>
        <details>
          <summary>东锦的习性与推荐理由</summary>
          <p>{painted.lightReason}</p>
          <p>{painted.baskReason}</p>
          <p>{painted.oxygenReason}</p>
          <p>{painted.feedReason}</p>
        </details>
        <div className="keeper-config stack tight">
          <label className="tick">
            <input
              type="checkbox"
              checked={s.feed}
              disabled={busy}
              onChange={(e) =>
                adjust({
                  feed: e.target.checked,
                  weekdays: s.weekdays.length
                    ? s.weekdays
                    : recommended.smart.weekdays,
                })
              }
            />
            联动喂食器
          </label>
          {s.feed && (
            <>
              <div className="flow" role="group" aria-label="投喂日">
                {dayNames.map((day, i) => {
                  const d = i + 1;
                  const selected = s.weekdays.includes(d);
                  return (
                    <button
                      key={day}
                      type="button"
                      disabled={busy}
                      aria-pressed={selected}
                      onClick={() =>
                        adjust({
                          weekdays: selected
                            ? s.weekdays.filter((v) => v !== d)
                            : [...s.weekdays, d].sort(),
                        })
                      }
                    >
                      周{day}
                    </button>
                  );
                })}
              </div>
              <div className="care-portions" role="group" aria-label="投喂时刻">
                {meals.map((t, i) => (
                  <div key={i}>
                    <label>
                      第 {i + 1} 份
                      <input
                        type="time"
                        required
                        min="06:00"
                        max="22:00"
                        name={i ? "extraTimes" : "mealAt"}
                        value={t}
                        disabled={busy}
                        onChange={(e) =>
                          setMeals(
                            meals.map((v, j) => (i === j ? e.target.value : v)),
                          )
                        }
                      />
                    </label>
                    {meals.length > 1 && (
                      <button
                        type="button"
                        className="flat"
                        disabled={busy}
                        aria-label={`移除第 ${i + 1} 份`}
                        onClick={() =>
                          setMeals(meals.filter((_, j) => i !== j))
                        }
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
                {meals.length < limit && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setMeals([...meals, ""])}
                  >
                    添加一份
                  </button>
                )}
              </div>
              <b>{portions(meals.length, f?.seconds)}</b>
              <small>
                请称量全天总出粮量，逐只观察摄食，避免额外手喂。每日最多 {limit}{" "}
                份，至少间隔 {Math.max(60, f?.minGapMinutes ?? 0)} 分钟。
              </small>
            </>
          )}
          {f?.automatic && (
            <small>
              当前定时 · {feedingDays(f.weekdays)} {f.times.join("、")}
            </small>
          )}
          <small>
            {s.feed && start
              ? "启用将替换原定时，暂停远程手动喂食。"
              : f?.linked
                ? "变更生效后将暂停已关联的喂食器。"
                : "保留独立喂食器设置。请核对原有定时，避免重复喂食。"}
          </small>
        </div>
        <label>
          共享备注（选填）
          <textarea
            name="note"
            value={draft.note}
            maxLength={180}
            disabled={busy}
            onChange={(e) => update({ note: e.target.value })}
          />
        </label>
        <div className="stack tight">
          <small>
            不操作加热棒，不自动停氧。暂停计划不会立即关灯，请现场核对。
          </small>
          {p.requiresConsent && (
            <small>需认养人同意，审批期间沿用原安排。</small>
          )}
          <label className="tick">
            <input
              type="checkbox"
              disabled={busy || !p.canEnable}
              checked={start}
              onChange={(e) => {
                confirm(false);
                setStart(e.target.checked);
              }}
            />
            变更生效后自动执行
          </label>
          {start && (
            <label className="tick">
              <input
                type="checkbox"
                disabled={busy || !!why}
                checked={confirmed}
                onChange={(e) => confirm(e.target.checked)}
              />
              <span>
                我已核对插孔、晒台温度和本地过热关断保护
                {s.feed &&
                  f?.seconds &&
                  `，并确认每次 ${f.seconds} 秒、每天 ${meals.length} 份的实际总出粮量合适且无重复定时`}
                。
              </span>
            </label>
          )}
          {why && <p role="alert">{why}</p>}
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="flow">
          <button className="major" type="submit" disabled={blocked}>
            {busy
              ? "正在提交…"
              : p.requiresConsent
                ? "提交审批 · " + text
                : text}
          </button>
          <button type="button" onClick={close} disabled={busy}>
            取消
          </button>
        </div>
      </form>
    </Modal>
  );
}
