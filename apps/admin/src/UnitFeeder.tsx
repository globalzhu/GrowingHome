import React, { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import type {
  feederAction,
  feederPlan,
  feederStatus,
} from "../../../packages/contracts/unit-power";
import type { Desk } from "./SupportCommon";
import "./unit-feeder.css";

type Feeder = z.infer<typeof feederStatus>;
type Entry = Feeder["history"][number];
type Plan = z.infer<typeof feederPlan>;
type Action = z.infer<typeof feederAction>;
type Choice = Action["kind"];
const dayNames = ["一", "二", "三", "四", "五", "六", "日"];
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const date = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const time = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
});
const states = {
  sent: "等待回读",
  off: "已回读关闭",
  unknown: "待现场核实",
  blocked: "设备已拦截",
};

function timestamp(ms: number | null) {
  if (ms == null) return <small>未采集</small>;
  return (
    <time dateTime={new Date(ms).toISOString()}>
      <small>{date.format(ms)}</small>
      {time.format(ms)}
    </time>
  );
}

function FeedHistory({
  desk,
  unit,
  history,
}: {
  desk: Desk;
  unit: string;
  history: Entry[];
}) {
  const [expanded, expand] = useState(false);
  const [pages, setPages] = useState<Entry[][]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, tell] = useState("");
  const request = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  // Freeze the first page when paging back. A newly dispatched feed must
  // not push an entry across a page boundary while the operator is browsing.
  const page = pages.at(-1) ?? history;
  const updated = pages.length > 0 && pages[0][0]?.id !== history[0]?.id;
  function show(next: Entry[][]) {
    request.current++;
    setPages(next);
    setLoading(false);
    tell("");
    if (scroll.current) scroll.current.scrollTop = 0;
  }
  async function earlier() {
    const id = ++request.current;
    setLoading(true);
    tell("");
    try {
      const result = await desk.api("unitPowerRead", undefined, unit, {
        feederBefore: page[page.length - 1].id,
      });
      if (request.current !== id) return;
      const older: Entry[] | undefined = result.feeder?.history;
      if (!older) throw Error();
      if (!older.length) tell("已到最早记录。");
      else show([...(pages.length ? pages : [page]), older]);
    } catch {
      if (request.current === id) tell("读取失败，请重试。");
    } finally {
      if (request.current === id) setLoading(false);
    }
  }
  if (!history.length) return <small>暂无已下发的投喂记录。</small>;
  const live = new Map(history.map((e) => [e.id, e]));
  return (
    <section className="feed-history" aria-label="投喂记录">
      <div className="feed-row">
        <strong>{expanded ? "投喂记录" : "最近投喂"}</strong>
        <span>北京时间</span>
        {updated && <span>有新记录</span>}
        {pages.length > 0 && <button onClick={() => show([])}>返回最近</button>}
        <button
          aria-expanded={expanded}
          onClick={() => {
            show([]);
            expand(!expanded);
          }}
        >
          {expanded ? "收起记录" : "展开记录"}
        </button>
      </div>
      <div className="feed-log" ref={scroll}>
        <table aria-label="投喂回读明细">
          <thead>
            <tr>
              {[
                "方式",
                "请求时间",
                "下发时间",
                "开启回读",
                "关闭回读",
                "目标时长",
                "回读时长",
                "状态",
              ].map((label) => (
                <th key={label} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(expanded ? page : page.slice(0, 1)).map((saved) => {
              const entry = live.get(saved.id) ?? saved;
              const { durationMs, status } = entry;
              return (
                <tr key={entry.id}>
                  <td>{entry.source === "automatic" ? "自动" : "手动"}</td>
                  <td>{timestamp(entry.requestedAt)}</td>
                  <td>{timestamp(entry.sentAt)}</td>
                  <td>{timestamp(entry.onAt)}</td>
                  <td>{timestamp(entry.offAt)}</td>
                  <td>
                    {entry.targetMs == null ? (
                      <small>未记录</small>
                    ) : (
                      `${entry.targetMs} 毫秒`
                    )}
                  </td>
                  <td>
                    {durationMs == null ? (
                      <small>未采集</small>
                    ) : (
                      <>
                        <strong>{durationMs} 毫秒</strong>
                        <small>{(durationMs / 1000).toFixed(3)} 秒</small>
                      </>
                    )}
                  </td>
                  <td>
                    <span
                      className="eq-status"
                      data-tone={
                        status === "off"
                          ? undefined
                          : status === "sent"
                            ? "quiet"
                            : "warn"
                      }
                    >
                      {states[status]}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <small>
        回读时间记录到毫秒。设备轮询和网络延迟会带来误差，实际通电时长可能有差异。
      </small>
      {expanded && (pages.length > 1 || page.length === 30) && (
        <div className="feed-row">
          <span>第 {pages.length || 1} 页</span>
          {pages.length > 1 && (
            <button onClick={() => show(pages.slice(0, -1))}>上一页</button>
          )}
          {page.length === 30 && (
            <button disabled={loading} onClick={earlier}>
              {loading ? "读取中…" : "查看更早"}
            </button>
          )}
          {notice && <span role="status">{notice}</span>}
        </div>
      )}
    </section>
  );
}
const initial: Plan = {
  seconds: 1,
  dailyLimit: 1,
  minGapMinutes: 0,
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  times: [],
  automatic: false,
  remote: false,
};
const halfNote =
  "缸边采集器以 0.5 秒为目标提前关停，硬件仍以 1 秒点动兜底。实际通电时长可能有偏差。";
const halfUnavailable = "尚未确认缸边采集器支持 0.5 秒提前关停。";

function days(plan: Plan) {
  return plan.weekdays.length === 7
    ? "每天"
    : "周" + plan.weekdays.map((d) => dayNames[d - 1]).join("、");
}

function Editor({
  feeder,
  ready,
  busy,
  save,
  cancel,
}: {
  feeder: Feeder;
  ready: boolean;
  busy: boolean;
  save: (action: Action) => void;
  cancel: () => void;
}) {
  const control = feeder.control;
  const [version] = useState(control.revision);
  const [draft, setDraft] = useState(control.plan ?? initial);
  const [confirmed, setConfirmed] = useState(false);
  const active = draft.remote || draft.automatic;
  const halfReady = control.halfSecond && ready;
  const unavailable = draft.seconds === 0.5 && !control.halfSecond;
  useEffect(() => {
    if (!ready || unavailable) setConfirmed(false);
  }, [ready, unavailable]);
  const update = (patch: Partial<Plan>) => {
    setConfirmed(false);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const times = [...draft.times].sort();
  const slots = draft.weekdays
    .flatMap((d) =>
      times.map((t) => {
        const [h, m] = t.split(":").map(Number);
        return (d - 1) * 1440 + h * 60 + m;
      }),
    )
    .sort((a, b) => a - b);
  const issue =
    version !== control.revision
      ? "设置已变化。请取消后重新编辑。"
      : !draft.weekdays.length
        ? "至少选一个喂食日。"
        : draft.automatic && !times.length
          ? "请添加自动投喂时间。"
          : times.includes("")
            ? "请填写时刻或移除空行。"
            : times.length > draft.dailyLimit
              ? "每天的计划餐数不能超过每日上限。"
              : new Set(times).size !== times.length
                ? "请移除重复的投喂时间。"
                : slots.some(
                      (t, i) =>
                        (slots[i + 1] ?? slots[0] + 10080) - t <
                        draft.minGapMinutes,
                    )
                  ? "相邻两餐小于最短间隔，请检查跨日时刻。"
                  : active && !ready
                    ? "请先核实设备已关、上电默认关闭、点动为 1 秒，且没有待核实的记录。"
                    : unavailable
                      ? halfUnavailable
                      : "";
  return (
    <form
      className="feed-settings"
      onSubmit={(e) => {
        e.preventDefault();
        if (issue || busy || (active && !confirmed)) return;
        save({
          request: crypto.randomUUID(),
          revision: version,
          kind: "save",
          plan: { ...draft, times, reserveAutomatic: undefined },
          confirmed,
        });
      }}
    >
      {control.linked && (
        <p className="feed-prompt">
          保存这里的独立设置将解除智能饲养计划与喂食器的联动。如只调整投喂日期和时间，请在「小比兜
          · 关爱计划」中修改。
        </p>
      )}
      <div className="feed-row">
        <label>
          <input
            type="checkbox"
            checked={draft.remote}
            onChange={(e) => update({ remote: e.target.checked })}
          />
          允许远程手动喂食
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.automatic}
            onChange={(e) => update({ automatic: e.target.checked })}
          />
          自动喂食
        </label>
        <label>
          定时餐每天最多{" "}
          <input
            required
            type="number"
            min={1}
            max={12}
            value={draft.dailyLimit || ""}
            onChange={(e) => update({ dailyLimit: Number(e.target.value) })}
          />{" "}
          次
        </label>
        <label>
          定时餐最短间隔{" "}
          <input
            required
            type="number"
            min={0}
            max={1440}
            value={draft.minGapMinutes}
            onChange={(e) => update({ minGapMinutes: Number(e.target.value) })}
          />{" "}
          分钟
        </label>
      </div>
      <div className="feed-row" role="radiogroup" aria-label="每次目标时长">
        每次目标时长
        {([1, 0.5] as const).map((seconds) => (
          <label key={seconds}>
            <input
              type="radio"
              name="seconds"
              value={seconds}
              checked={draft.seconds === seconds}
              disabled={seconds === 0.5 && !halfReady}
              onChange={() => update({ seconds })}
            />
            {seconds} 秒
          </label>
        ))}
        <small>
          {draft.seconds === 0.5
            ? halfNote
            : !control.halfSecond
              ? halfUnavailable
              : "手动喂食和定时餐使用同一时长。"}
        </small>
      </div>
      <div className="feed-row" role="group" aria-label="自动喂食的星期">
        自动喂食日
        {dayNames.map((day, index) => {
          const d = index + 1,
            selected = draft.weekdays.includes(d);
          return (
            <button
              type="button"
              key={day}
              aria-pressed={selected}
              onClick={() =>
                update({
                  weekdays: selected
                    ? draft.weekdays.filter((n) => n !== d)
                    : [...draft.weekdays, d].sort(),
                })
              }
            >
              周{day}
            </button>
          );
        })}
      </div>
      <div className="feed-row">
        自动投喂时间（北京）
        {draft.times.map((t, i) => (
          <span className="feed-time" key={i}>
            <input
              aria-label={`第${i + 1}餐时间`}
              type="time"
              required
              value={t}
              onChange={(e) =>
                update({
                  times: draft.times.map((s, j) =>
                    i === j ? e.target.value : s,
                  ),
                })
              }
            />
            <button
              type="button"
              aria-label={`移除第${i + 1}餐`}
              onClick={() =>
                update({ times: draft.times.filter((_, j) => j !== i) })
              }
            >
              ×
            </button>
          </span>
        ))}
        <button
          type="button"
          disabled={draft.times.length >= 12}
          onClick={() => update({ times: [...draft.times, ""] })}
        >
          ＋ 添加时刻
        </button>
      </div>
      <small>
        喂食日、次数上限和间隔只用于自动喂食。手动喂食不限次数，每次确认关停后可再喂。错过的定时餐不会补投。
      </small>
      {active && (
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            disabled={!ready || unavailable}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          我已核对每次目标 {draft.seconds} 秒、硬件点动 1
          秒、手动权限和自动安排，并确认涂鸦与机身没有重复定时。
        </label>
      )}
      {issue && <p role="status">{issue}</p>}
      <div className="feed-row">
        <button
          type="submit"
          disabled={busy || !!issue || (active && !confirmed)}
        >
          {active ? "保存并启用" : "保存并暂停"}
        </button>
        <button type="button" onClick={cancel}>
          取消
        </button>
      </div>
    </form>
  );
}

export function UnitFeeder({
  desk,
  unit,
  feeder,
  refresh,
}: {
  desk: Desk;
  unit: string;
  feeder: Feeder;
  refresh: () => void;
}) {
  const { observed, control: c } = feeder;
  const { plan } = c;
  const seconds = plan?.seconds ?? initial.seconds;
  const [expiredAt, expire] = useState(0);
  useEffect(() => {
    const t = setTimeout(
      () => expire(observed),
      Math.max(0, observed + 15000 - Date.now()),
    );
    return () => clearTimeout(t);
  }, [observed]);
  const [prompt, setPrompt] = useState<
    {
      revision: number;
      count: number;
    } & ({ kind: "feed"; seconds: Plan["seconds"] } | { kind: "review" })
  >();
  const [editing, edit] = useState(false);
  const [notice, tell] = useState("");
  const [busy, setBusy] = useState<Choice>();
  const sending = useRef<Action | undefined>(undefined);
  const on =
    observed <= expiredAt ||
    Date.now() - observed >= 15000 ||
    observed > Date.now() + 2000
      ? null
      : feeder.on;
  const ready = on === false && c.pulse === 1 && !c.pending && !c.review;
  const unavailable = seconds === 0.5 && !c.halfSecond;
  const canFeed = ready && plan?.remote && c.canFeed && !unavailable;
  const automaticIssue =
    !plan?.automatic && on === null
      ? "需先确认设备在线且已关停。"
      : c.automaticReason;
  const simple = (kind: Exclude<Choice, "save">): Action => ({
    kind,
    revision: c.revision,
    request: crypto.randomUUID(),
  });
  async function act(action: Action) {
    if (
      sending.current &&
      (action.kind !== "stop" || sending.current.kind === "stop")
    )
      return;
    if (
      (action.kind === "feed" || action.kind === "autoOn") &&
      Date.now() >= observed + 15000
    )
      return;
    if (action.kind === "feed" && !canFeed) return;
    sending.current = action;
    setBusy(action.kind);
    setPrompt(undefined);
    tell("");
    try {
      await desk.api("unitPowerFeederAction", action, unit);
      if (sending.current !== action) return;
      edit(false);
      tell(
        {
          feed: "请求已提交，请核对关停回执和实际出粮。",
          autoOn: "已开启自动喂食，下次按计划投喂。",
          autoOff: "已关闭自动喂食，保留原时刻和手动权限。",
          stop: "已请求关停并暂停喂食。未确认关停时，请立即在现场或涂鸦关停。",
          pause: "已暂停手动和自动喂食。请在「喂食设置」中重新授权。",
          save: "设置已保存。",
          review: "已记录现场复核。请在「喂食设置」中重新授权。",
        }[action.kind],
      );
    } catch {
      if (sending.current === action)
        tell(
          action.kind === "stop"
            ? "未确认关停，请立即在现场或涂鸦关停。"
            : action.kind === "feed"
              ? "投喂结果不明，请核对现场和记录，不要重复操作。"
              : "操作未确认，请核对当前状态和设置。",
        );
    } finally {
      if (sending.current === action) {
        sending.current = undefined;
        setBusy(undefined);
        refresh();
      }
    }
  }
  const canConfirm =
    prompt &&
    prompt.revision === c.revision &&
    prompt.count === c.usedCount &&
    (prompt.kind === "feed"
      ? canFeed && prompt.seconds === seconds
      : c.review && on === false && !c.pending);
  return (
    <section className="kit-card unit-feeder" aria-label="自动喂食器">
      <div className="feed-row">
        <strong>自动喂食器</strong>
        <span
          className="eq-status"
          data-tone={on === false ? undefined : "warn"}
        >
          {on === null ? "暂无读数" : on ? "已通电，请核实关停" : "设备已关停"}
        </span>
        <span>
          {c.pulse === 1 && on !== null ? "设备点动 1 秒" : "1 秒点动待核实"}
        </span>
        <small>
          {feeder.asset}{" "}
          {observed > 0 && " · 上报 " + clock.format(observed) + "（北京时间）"}
        </small>
      </div>
      <div className="feed-row">
        <b>今日手动 {c.manualUsed} 次</b>
        <span>{plan?.remote ? "手动已授权 · 不限次数" : "手动未授权"}</span>
        {plan && <span>每次目标 {seconds} 秒</span>}
      </div>
      <div className="feed-row">
        <b>今日自动 {c.usedCount - c.manualUsed} 次</b>
        <span>{plan?.automatic ? "自动已开启" : "自动已关闭"}</span>
        {plan?.times.length ? (
          <>
            <button
              disabled={
                !!busy ||
                editing ||
                !!prompt ||
                !c.canSetAutomatic ||
                (!plan.automatic && (!ready || unavailable))
              }
              onClick={() => act(simple(plan.automatic ? "autoOff" : "autoOn"))}
            >
              {plan.automatic ? "关闭自动喂食" : "开启自动喂食"}
            </button>
            <span>
              {days(plan)} {plan.times.join("、")}（北京时间）
            </span>
            <small>
              每天最多 {plan.dailyLimit} 次
              {plan.minGapMinutes > 0 &&
                ` · 间隔至少 ${plan.minGapMinutes} 分钟`}
            </small>
            {automaticIssue && <small>{automaticIssue}</small>}
          </>
        ) : (
          <small>在「喂食设置」中添加自动投喂时间。</small>
        )}
      </div>
      <small>
        {seconds === 0.5 && !editing && halfNote}
        实际克数未测。涂鸦和现场喂食不计入记录，请核对总出粮量。
      </small>
      {c.linked && (
        <small>
          智能饲养计划已关联 · {c.active ? "联动已启用" : "联动已暂停"}。
          关闭自动喂食会保留关联。「暂停手动和自动」或「紧急关停并暂停」会解除关联。
        </small>
      )}
      {c.latest && <p>最近操作 · {c.latest}</p>}
      <div className="feed-row">
        <button
          disabled={!canFeed || !!busy || editing || !!prompt}
          onClick={() =>
            setPrompt({
              kind: "feed",
              seconds,
              revision: c.revision,
              count: c.usedCount,
            })
          }
        >
          喂食 {seconds} 秒
        </button>
        <button
          className="feed-stop"
          disabled={busy === "stop"}
          onClick={() => act(simple("stop"))}
        >
          紧急关停并暂停
        </button>
        <button
          disabled={
            !!busy ||
            (!plan?.automatic &&
              !plan?.remote &&
              !c.canSetAutomatic &&
              !c.linked)
          }
          onClick={() => act(simple("pause"))}
        >
          暂停手动和自动
        </button>
        <button
          disabled={!!busy || editing || !!prompt}
          onClick={() => {
            edit(true);
            tell("");
          }}
        >
          喂食设置
        </button>
        {c.review && (
          <button
            disabled={!!busy || on !== false || c.pending || !!prompt}
            onClick={() =>
              setPrompt({
                kind: "review",
                revision: c.revision,
                count: c.usedCount,
              })
            }
          >
            现场复核
          </button>
        )}
      </div>
      {!canFeed && (
        <small>
          {on === null
            ? "读数已过期或设备离线，请先核对现场状态。"
            : c.reason || (unavailable && halfUnavailable)}
        </small>
      )}
      {prompt && (
        <div className="feed-row feed-prompt">
          {prompt.kind === "feed" ? (
            <span>
              确认按 {prompt.seconds} 秒的目标喂食？
              {plan?.automatic && "本次手喂不占定时餐次数。"}
              请核对本缸今日总出粮量。
            </span>
          ) : (
            "确认已在现场核实关停和实际出粮？投喂记录将保留。"
          )}
          <button
            disabled={!canConfirm || !!busy}
            onClick={() => act(simple(prompt.kind))}
          >
            {prompt.kind === "feed"
              ? `确认喂食 ${prompt.seconds} 秒`
              : "已现场核实"}
          </button>
          <button onClick={() => setPrompt(undefined)}>取消</button>
        </div>
      )}
      {editing && (
        <Editor
          feeder={feeder}
          ready={ready}
          busy={!!busy}
          save={act}
          cancel={() => edit(false)}
        />
      )}
      {notice && <p role="status">{notice}</p>}
      {feeder.history && (
        <FeedHistory
          key={unit}
          desk={desk}
          unit={unit}
          history={feeder.history}
        />
      )}
    </section>
  );
}
