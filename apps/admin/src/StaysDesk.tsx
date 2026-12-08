import React, { useEffect, useState } from "react";
import { Result, money, stamp, useRead, type Desk } from "./SupportCommon";
import {
  FeeFacts,
  StayAction,
  stayReason,
  type Action,
  type Pet,
  type Stay,
  type Fees,
  type Access,
} from "./StayActions";
import "./stays.css";

type Snapshot = {
  enabled: boolean;
  simulation: boolean;
  as_of_ms: number;
  agreement_version: string;
  one_night: Fees;
  two_nights: Fees;
  access: Access | null;
  pets: Pet[];
  items: Stay[];
};
type Open = (action: Action) => void;
const states = {
  submitted: "待审核",
  approved: "待关闭",
  ready: "待处理退款",
  away: "小住中",
  returned: "待归还检查",
  declined: "已拒绝或取消",
  completed: "已结案",
};
const collars = { online: "在线", offline: "离线", unknown: "未确认" };
const closed = (r: Stay) => r.state === "completed" || r.state === "declined";
const alert = (r: Stay) =>
  r.state === "away" &&
  (r.overdue || r.missing_checkin || r.collar !== "online");
const waiting = (r: Stay) =>
  ["submitted", "approved", "ready"].includes(r.state);
function Follow({ row: r, open }: { row: Stay; open: Open }) {
  return (
    <>
      {r.state === "away" && (
        <>
          {alert(r) && (
            <div className="note bad stack tight" role="status">
              {r.overdue && (
                <strong>已超过预计接回时间，请立即联系接送人员。</strong>
              )}
              {r.missing_checkin && (
                <strong>每日打卡已超时，请联系照护家庭。</strong>
              )}
              {r.collar !== "online" && (
                <strong>
                  定位项圈{collars[r.collar]}，请尽快核对住户情况。
                </strong>
              )}
            </div>
          )}
          <div className="panel-part stack tight">
            <strong>定位项圈 · {collars[r.collar]}</strong>
            {r.collar_ms != null && (
              <small>最后核对 {stamp(r.collar_ms)}</small>
            )}
            {r.checkin_due_ms != null && (
              <small>打卡截止 {stamp(r.checkin_due_ms)}</small>
            )}
            {r.hotline && (
              <small>24 小时热线 · {r.hotline}（演示标识，不可拨打）</small>
            )}
          </div>
        </>
      )}
      {r.checkins.length > 0 && (
        <details>
          <summary>每日打卡 · {r.checkins.length} 条</summary>
          <ul className="stack stay-timeline">
            {r.checkins.map((c) => (
              <li key={c.id} className="stack tight">
                <small>{stamp(c.created_ms)}</small>
                <p className="stay-message" dir="auto">
                  {c.body}
                </p>
                {c.has_photo ? (
                  <button onClick={() => open({ kind: "photo", id: c.id })}>
                    查看私密照片
                  </button>
                ) : (
                  <small>未附照片</small>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
function Application({
  row: r,
  field,
  open,
}: {
  row: Stay;
  field: boolean;
  open: Open;
}) {
  const visit = r.state === "away";
  return (
    <article className={"pane stack stay-card" + (alert(r) ? " urgent" : "")}>
      <div className="flow between">
        <h3>
          {r.name} · {r.legacy ? "旧版申请" : r.nights + " 晚"}
        </h3>
        <span
          className={
            "pill " +
            (closed(r)
              ? "neutral"
              : alert(r)
                ? "bad"
                : r.state === "away"
                  ? ""
                  : "attn")
          }
        >
          {states[r.state]}
        </span>
      </div>
      <div className="stack tight">
        {!r.legacy && (
          <>
            <strong>送达 {stamp(r.starts_ms)}</strong>
            <p>接回 {stamp(r.ends_ms)}</p>
          </>
        )}
        <small>
          申请尾号 {r.id.slice(-8)} · {stamp(r.created_ms)}
        </small>
        {waiting(r) && (
          <p className="note attn">旧版申请不再安排出发，请联系运营处理。</p>
        )}
        {r.reason && (
          <p className="stay-message" dir="auto">
            {stayReason(r.reason)}
          </p>
        )}
      </div>
      <Follow row={r} open={open} />
      <details>
        <summary>
          {r.legacy ? "交接记录" : "保障与费用 · " + money(r.fees.total_minor)}
        </summary>
        <div className="stack tight">
          {!r.legacy && (
            <>
              <FeeFacts fees={r.fees} />
              <p>
                已付 {money(r.paid_minor)} · 已退 {money(r.refunded_minor)}
              </p>
              <small>
                协议 {r.agreement_version} · {stamp(r.accepted_ms)}
              </small>
              <small>
                问卷与视频看房 · {r.household && r.video ? "已核实" : "待核实"}
                　双险 · {r.accident && r.liability ? "已核实" : "待核实"}
              </small>
            </>
          )}
          {r.reviewed_ms && <small>审核于 {stamp(r.reviewed_ms)}</small>}
          {r.departure_ms && <small>上门送达 {stamp(r.departure_ms)}</small>}
          {r.returned_ms && <small>上门接回 {stamp(r.returned_ms)}</small>}
          {r.legacy && !r.departure_ms && !r.returned_ms && (
            <small>暂无交接记录</small>
          )}
        </div>
      </details>
      {field && (visit || r.state === "returned") && (
        <div className="flow rule">
          {field && visit && !r.legacy && (
            <button onClick={() => open({ kind: "contact", id: r.id })}>
              查看接送资料
            </button>
          )}
          {field && r.state === "away" && (
            <>
              {!r.legacy && (
                <button onClick={() => open({ kind: "collar", stay: r })}>
                  更新定位项圈
                </button>
              )}
              <button
                className="major"
                onClick={() => open({ kind: "returned", stay: r })}
              >
                登记上门接回
              </button>
            </>
          )}
          {field && r.state === "returned" && (
            <button
              className="major"
              onClick={() => open({ kind: "completed", stay: r })}
            >
              检查并结案
            </button>
          )}
        </div>
      )}
    </article>
  );
}
type View = "current" | "alert" | "history";
export function StaysDesk(desk: Desk & { go: (tab: string) => void }) {
  const source = useRead(desk, "stayDesk");
  const data = source.data as Snapshot | undefined;
  const admin = desk.role === "admin",
    review = admin || desk.role === "operations",
    field = review || desk.role === "keeper";
  const [action, setAction] = useState<Action>(),
    [view, setView] = useState<View>("current"),
    [notice, tell] = useState("");
  const rows = data?.items ?? [];
  const current = rows.filter((r) => !closed(r)),
    history = rows.filter(closed),
    alerts = current.filter(alert);
  const list = (
    view === "alert" ? alerts : view === "history" ? history : current
  ).sort(
    (a, b) =>
      Number(alert(b)) - Number(alert(a)) ||
      Number(b.state === "away") - Number(a.state === "away"),
  );
  const open: Open = (a) => {
    tell("");
    setAction(a);
  };
  const hide = () => setAction(undefined);
  // Recheck the server's own clock for late check-ins, pick-up deadlines and
  // newly opened hand-off windows. Never interrupt a form or private preview.
  useEffect(() => {
    if (action || !data || desk.busy || !current.length) return;
    const refresh = () => {
      if (!document.hidden) source.again();
    };
    const timer = window.setTimeout(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [action, data, desk.busy]);
  const change = (next: View) => {
    tell("");
    setView(next);
  };
  return (
    <div className="support stack stays">
      <div className="flow between">
        <small>
          接回与随访 · {data ? "更新于 " + stamp(data.as_of_ms) : "小住与接送"}
        </small>
      </div>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      {!data ? (
        <Result source={source}>{null}</Result>
      ) : (
        <>
          <div className="intro flow between">
            <div className="stack tight stretch">
              <strong>
                {data.simulation ? "本地模拟 · " : ""}
                仅跟进历史申请
              </strong>
              <span>
                已停止新申请和出发。请优先跟进在外住户，接回后检查并结案。
              </span>
            </div>
          </div>
          <div className="segmented stay-tabs">
            <button
              aria-pressed={view === "current"}
              onClick={() => change("current")}
            >
              处理中 · {current.length}
            </button>
            <button
              aria-pressed={view === "alert"}
              onClick={() => change("alert")}
            >
              需跟进 · {alerts.length}
            </button>
            <button
              aria-pressed={view === "history"}
              onClick={() => change("history")}
            >
              已结束 · {history.length}
            </button>
          </div>
          {list.length === 0 ? (
            <div className="empty">
              {view === "alert"
                ? "暂时没有超时或项圈提醒。"
                : view === "history"
                  ? "暂无已结束的小住。"
                  : "暂无待处理的小住申请。"}
            </div>
          ) : (
            <div className="stay-grid">
              {list.map((r) => (
                <Application key={r.id} row={r} field={field} open={open} />
              ))}
            </div>
          )}
        </>
      )}
      {action && (
        <StayAction
          action={action}
          desk={desk}
          close={hide}
          done={(msg) => {
            hide();
            tell(msg);
            source.again();
            window.scrollTo(0, 0);
          }}
        />
      )}
    </div>
  );
}
