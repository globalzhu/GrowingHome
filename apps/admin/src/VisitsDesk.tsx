import React, { useState } from "react";
import {
  Modal,
  Result,
  money,
  stamp,
  useRead,
  type Desk,
} from "./SupportCommon";
import { instant, useChange } from "./ResidentCommon";
import "./visits.css";

type Slot = {
  id: string;
  site_id: string;
  site_name: string;
  guide: string;
  starts_ms: number;
  ends_ms: number;
  public_ms: number;
  capacity: number;
  remaining: number;
  price_minor: number;
  cancelled: boolean;
  priority_only: boolean;
};
const states = {
  approved: "待入场",
  completed: "已核销",
  declined: "已取消",
  expired: "已过期",
};
type Ticket = {
  id: string;
  state: keyof typeof states;
  booked_ms: number;
  redeemed_ms: number | null;
  cancelled_ms: number | null;
  refunded_minor: number;
};
const messages = {
  FEATURE_CLOSED: "探访日已关闭，请刷新场次。",
  VISIT_CLOSED: "当前场次已关闭或已超出办理时间，请刷新核对。",
  VISIT_REDEEMED: "这张票已经核销，请勿重复入场。",
  VISIT_TOO_EARLY: "尚未到入场时间，请在开场前 15 分钟内再试。",
  INVALID_VISIT_CODE: "票码无效，请核对场次和会员出示的票码。",
  VISIT_HAS_ADMISSIONS: "已有访客入场，不能取消整场。",
  INVALID_DATE: "请检查开场与公开时间，公开时间不能晚于开场。",
  VISIT_CONFLICT: "同一场地已有时间重叠的场次，请调整排期。",
};
type Action = {
  desk: Desk;
  close: () => void;
  done: (message: string) => void;
};
const opens = (slot: Slot) => slot.starts_ms - 15 * 60 * 1000;
const range = (slot: Slot) => {
  const start = stamp(slot.starts_ms).slice(0, 16);
  const end = stamp(slot.ends_ms);
  return (
    start +
    " – " +
    (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end)
  );
};
const priorityInfo =
  "优先预约面向守护家人及总等级达到 5 级的饲养员。守护家人须有效认养在园住户，且与该住户的亲密度达到 5 级。";

function Schedule({ desk, close, done, now }: Action & { now: number }) {
  const { save, feedback } = useChange(
    desk,
    () => done("已创建探访场次。"),
    messages,
  );
  const [start, setStart] = useState("");
  return (
    <Modal title="新增探访场次" close={close} busy={desk.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const field = (name: string) => String(form.get(name)).trim();
          save(
            "createVisit",
            {
              site_id: field("site_id"),
              site_name: field("site_name"),
              guide: field("guide").replace(/\s+/g, " "),
              starts_at: new Date(start + "Z").toISOString(),
              public_at: new Date(field("public_at") + "Z").toISOString(),
              duration_minutes: Number(field("duration")),
              capacity: Number(field("capacity")),
              price_minor: Math.round(100 * Number(field("price"))),
            },
            undefined,
            true,
          );
        }}
      >
        <div className="split">
          <label>
            场地名称
            <input
              name="site_name"
              required
              maxLength={80}
              placeholder="例如，松果园"
            />
          </label>
          <label>
            场地编号
            <input
              name="site_id"
              required
              maxLength={40}
              pattern="[a-z0-9\-]+"
              autoCapitalize="none"
              placeholder="例如，pine-garden"
              title="小写字母、数字或连字符"
            />
          </label>
        </div>
        <small>同一场地请沿用相同编号，场次时间不能重叠。</small>
        <div className="split">
          <label>
            开场时间（UTC）
            <input
              type="datetime-local"
              required
              value={start}
              onChange={(e) => setStart(e.target.value)}
              min={instant(now + 60000)}
            />
          </label>
          <label>
            时长（分钟）
            <input
              type="number"
              name="duration"
              required
              min={30}
              max={240}
              defaultValue={60}
            />
          </label>
          <label>
            名额（人）
            <input
              type="number"
              name="capacity"
              min={1}
              max={100}
              required
              defaultValue={12}
            />
          </label>
          <label>
            每人票价（美元）
            <input
              type="number"
              name="price"
              min={0}
              max={1000}
              step="0.01"
              inputMode="decimal"
              required
              defaultValue="0.00"
            />
          </label>
        </div>
        <label>
          公开预约时间（UTC）
          <input
            type="datetime-local"
            name="public_at"
            required
            defaultValue={instant(now)}
            max={start || undefined}
          />
        </label>
        <small>
          {priorityInfo} 与开场时间相同则仅限优先预约，票价填 0 为免费。
        </small>
        <label>
          导览安排
          <textarea
            name="guide"
            required
            maxLength={240}
            placeholder="填写公开导览路线与集合提示，请勿填写个人信息。"
          />
        </label>
        {feedback}
        <button className="major" disabled={desk.busy}>
          创建场次
        </button>
      </form>
    </Modal>
  );
}
function Admission({ desk, close, done, slot }: Action & { slot: Slot }) {
  const [code, type] = useState(""),
    [clean, wash] = useState(false),
    [briefed, brief] = useState(false);
  const { save, feedback } = useChange(
    desk,
    () => done("核销成功，已登记 1 人入场。"),
    messages,
  );
  const ready = clean && briefed && /^[A-Z0-9]{10}$/.test(code);
  return (
    <Modal title="现场核销" close={close} busy={desk.busy}>
      <form
        className="stack"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready)
            save("redeemVisit", { code, hygiene: clean, briefed }, slot.id);
        }}
      >
        <div className="panel-part stack tight">
          <strong>{slot.site_name}</strong>
          <small>{range(slot)}</small>
        </div>
        <label>
          会员出示的票码
          <input
            required
            className="visits-code"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={10}
            pattern="[A-Z0-9]{10}"
            placeholder="10 位字母和数字"
            value={code}
            onChange={(e) => type(e.target.value.toUpperCase().trim())}
          />
        </label>
        <div className="stack tight">
          <label className="tick">
            <input
              type="checkbox"
              required
              checked={clean}
              onChange={(e) => wash(e.target.checked)}
            />
            访客已洗手并完成消毒
          </label>
          <label className="tick">
            <input
              type="checkbox"
              required
              checked={briefed}
              onChange={(e) => brief(e.target.checked)}
            />
            饲养员已讲解互动规则
          </label>
        </div>
        {feedback}
        <button className="major" disabled={desk.busy || !ready}>
          确认核销入场
        </button>
      </form>
    </Modal>
  );
}
function Cancel({
  desk,
  close,
  done,
  slot,
  waiting,
}: Action & { slot: Slot; waiting: number }) {
  const { save, feedback } = useChange(
    desk,
    () => done("场次已取消。未入场的预约已撤销，已付票款已全额退款。"),
    messages,
  );
  return (
    <Modal title="取消探访场次" close={close} busy={desk.busy}>
      <div className="stack tight">
        <strong>{slot.site_name}</strong>
        <small>{range(slot)}</small>
      </div>
      <p className="note attn">
        当前有 {waiting}{" "}
        人待入场。取消会撤销本场全部有效预约并全额退款，此操作无法恢复。
      </p>
      {feedback}
      <button
        className="danger"
        disabled={desk.busy}
        onClick={() => save("cancelVisitSlot", { confirm: true }, slot.id)}
      >
        确认取消整场
      </button>
    </Modal>
  );
}
function SessionInfo({
  slot,
  now,
  enabled,
}: {
  slot: Slot;
  now: number;
  enabled: boolean;
}) {
  const status = slot.cancelled
    ? "已取消"
    : slot.ends_ms <= now
      ? "已结束"
      : !enabled
        ? "暂停开放"
        : now >= slot.starts_ms
          ? "进行中"
          : !slot.remaining
            ? "已约满"
            : slot.priority_only
              ? "优先预约中"
              : "开放预约";
  return (
    <>
      <div className="flow between">
        <h3>{slot.site_name}</h3>
        <span
          className={
            "pill " +
            (slot.cancelled || slot.ends_ms <= now
              ? "neutral"
              : slot.priority_only
                ? "attn"
                : "")
          }
        >
          {status}
        </span>
      </div>
      <div className="stack tight">
        <strong className="visits-when">{range(slot)}</strong>
        <small>
          {slot.site_id} ·{" "}
          {slot.price_minor ? money(slot.price_minor) + " / 人" : "免费"} · 限{" "}
          {slot.capacity} 人
        </small>
      </div>
      <p className="visits-guide">{slot.guide}</p>
    </>
  );
}
export function VisitsDesk(desk: Desk & { go: (tab: string) => void }) {
  const [slotId, select] = useState<string>(),
    [action, open] = useState<"new" | "cancel" | "admit">(),
    [history, past] = useState(false),
    [notice, tell] = useState("");
  const source = useRead(
    desk,
    slotId ? "visitRoster" : "visitDesk",
    {},
    slotId,
  );
  const now = Number(source.data?.as_of_ms),
    enabled = Boolean(source.data?.enabled);
  const slot: Slot | undefined = source.data?.slot,
    list: Slot[] = slotId ? [] : (source.data?.items ?? []),
    tickets: Ticket[] = slotId ? (source.data?.items ?? []) : [];
  const manage = desk.role === "admin" || desk.role === "operations";
  const waiting = tickets.filter((t) => t.state === "approved").length,
    entered = tickets.filter((t) => t.state === "completed").length;
  const archived = (s: Slot) => s.cancelled || s.ends_ms <= now;
  const slots = list
    .filter((s) => archived(s) === history)
    .sort((a, b) =>
      history ? b.starts_ms - a.starts_ms : a.starts_ms - b.starts_ms,
    );
  const buttons = {
    desk,
    close: () => open(undefined),
    done: (msg: string) => {
      tell(msg);
      open(undefined);
      if (!slotId) past(false);
      source.again();
    },
  };
  function navigate(id?: string) {
    select(id);
    tell("");
    window.scrollTo(0, 0);
  }
  return (
    <div className="support stack visits">
      {slotId && (
        <div className="flow between">
          <button onClick={() => navigate()}>返回场次</button>
          <button
            disabled={source.waiting}
            onClick={() => {
              tell("");
              source.again();
            }}
          >
            刷新名单
          </button>
        </div>
      )}
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      {source.data && !enabled && (
        <div className="note attn flow between">
          <span>探访日未开放，暂不可预约或核销。</span>
          {desk.role === "admin" && (
            <button onClick={() => desk.go("功能开关")}>前往功能开关</button>
          )}
        </div>
      )}
      <Result
        source={source}
        empty={slotId ? "这场还没有预约。" : "暂未安排探访场次。"}
      >
        {!slotId ? (
          <>
            <div className="intro flow between">
              <div className="stack tight stretch">
                <strong>导览场次</strong>
                <span>
                  {manage
                    ? priorityInfo
                    : "选择场次查看名单，开场前 15 分钟起可凭会员票码核销。"}
                </span>
              </div>
              {manage && (
                <button
                  onClick={() => {
                    tell("");
                    open("new");
                  }}
                >
                  新增场次
                </button>
              )}
            </div>
            {list.length > 0 && (
              <div className="flow between">
                <div className="segmented">
                  {["待开始与进行中", "历史与取消"].map((s, i) => (
                    <button
                      key={s}
                      aria-pressed={history === !!i}
                      onClick={() => {
                        tell("");
                        past(!!i);
                      }}
                    >
                      {s} · {list.filter((row) => archived(row) === !!i).length}
                    </button>
                  ))}
                </div>
                <small>更新于 {stamp(now)}</small>
              </div>
            )}
            <div className="visits-grid">
              {slots.map((s) => (
                <article className="pane stack" key={s.id}>
                  <SessionInfo slot={s} now={now} enabled={enabled} />
                  <small>
                    {s.public_ms === s.starts_ms
                      ? "仅开放优先预约"
                      : "公开预约 · " + stamp(s.public_ms)}
                  </small>
                  <div className="flow between rule">
                    <div className="stack tight stretch">
                      <strong>
                        {archived(s)
                          ? "已停止预约"
                          : "剩余 " + s.remaining + " 个名额"}
                      </strong>
                      {!archived(s) && (
                        <progress
                          aria-label="已预约人数"
                          value={s.capacity - s.remaining}
                          max={s.capacity}
                        />
                      )}
                    </div>
                    <button className="major" onClick={() => navigate(s.id)}>
                      查看名单
                    </button>
                  </div>
                </article>
              ))}
            </div>
            {!!list.length && !slots.length && (
              <div className="empty">此分类下暂无场次。</div>
            )}
          </>
        ) : (
          slot && (
            <>
              <section className="stack">
                <SessionInfo slot={slot} now={now} enabled={enabled} />
                <div className="flow between rule">
                  <div className="stack tight stretch">
                    <strong>
                      {waiting} 人待入场 · {entered} 人已核销
                    </strong>
                    <small>核销时间从 {stamp(opens(slot))} 至本场结束</small>
                  </div>
                  {!archived(slot) && (
                    <div className="flow">
                      {manage && now < slot.starts_ms && entered === 0 && (
                        <button
                          onClick={() => {
                            tell("");
                            open("cancel");
                          }}
                        >
                          取消场次
                        </button>
                      )}
                      <button
                        className="major"
                        disabled={
                          !enabled || now < opens(slot) || waiting === 0
                        }
                        onClick={() => {
                          tell("");
                          open("admit");
                        }}
                      >
                        现场核销
                      </button>
                    </div>
                  )}
                </div>
              </section>
              <div className="flow between">
                <h2>预约名单</h2>
                <small>更新于 {stamp(now)}</small>
              </div>
              <p className="muted">
                预约尾号仅供查阅。入场请核对会员出示的票码。
              </p>
              <div className="records">
                {tickets.map((t) => (
                  <article className="record" key={t.id}>
                    <div className="stack tight">
                      <div className="flow">
                        <span
                          className={
                            "pill " +
                            (t.state === "approved"
                              ? "attn"
                              : t.state === "completed"
                                ? ""
                                : "neutral")
                          }
                        >
                          {states[t.state]}
                        </span>
                        <strong>预约尾号 · {t.id.slice(-8)}</strong>
                      </div>
                      <small>
                        预约于 {stamp(t.booked_ms)}
                        {t.redeemed_ms && " · 入场于 " + stamp(t.redeemed_ms)}
                        {t.cancelled_ms && " · 取消于 " + stamp(t.cancelled_ms)}
                      </small>
                    </div>
                    {t.refunded_minor > 0 && (
                      <span className="pill neutral">
                        已退款 {money(t.refunded_minor)}
                      </span>
                    )}
                  </article>
                ))}
              </div>
            </>
          )
        )}
      </Result>
      {action === "new" && manage && <Schedule {...buttons} now={now} />}
      {action === "admit" && slot && <Admission {...buttons} slot={slot} />}
      {action === "cancel" && slot && manage && (
        <Cancel {...buttons} slot={slot} waiting={waiting} />
      )}
    </div>
  );
}
