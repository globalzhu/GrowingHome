import React, { useState } from "react";
import {
  Intro,
  Modal,
  Result,
  stamp,
  useRead,
  type Desk,
} from "./SupportCommon";
import "./meal-messages.css";

const states = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已驳回",
  all: "全部",
};
type Filter = keyof typeof states;
type Message = {
  id: string;
  name: string;
  message: string;
  anonymous: boolean;
  due_ms: number;
  state: Exclude<Filter, "all">;
  reason: string | null;
  reviewed_ms: number | null;
};
type Review = { item: Message; decision: "approved" | "rejected" };

function Text({ item }: { item: Message }) {
  return (
    <>
      <div className="flow between">
        <h3>{item.name} · 正餐</h3>
        <span
          className={
            "pill " +
            (item.state === "rejected"
              ? "bad"
              : item.state === "pending"
                ? "attn"
                : "")
          }
        >
          {states[item.state]}
        </span>
      </div>
      <small>
        {stamp(item.due_ms)} · {item.anonymous ? "匿名认领" : "署名认领"}
      </small>
      <blockquote className="copy" dir="auto">
        {item.message}
      </blockquote>
    </>
  );
}

function Decision({
  review,
  desk,
  close,
  refresh,
}: {
  review: Review;
  desk: Desk;
  close: () => void;
  refresh: (note: string, error?: boolean) => void;
}) {
  const { item, decision } = review;
  const reject = decision === "rejected";
  const [reason, edit] = useState(""),
    [error, fail] = useState("");
  function submit() {
    if (desk.busy || (reject && !reason.trim())) return;
    fail("");
    void desk.run(async () => {
      try {
        await desk.api(
          "reviewMealMessage",
          {
            decision,
            ...(reject ? { reason: reason.trim() } : {}),
          },
          item.id,
        );
        refresh(
          reject
            ? "已驳回这条寄语，正餐安排不变。"
            : "已通过这条寄语，可用于对应的正餐回执。",
        );
      } catch (e) {
        const code = e instanceof Error ? e.message : "";
        if (code === "MEAL_MESSAGE_REVIEWED" || code === "NOT_FOUND") {
          refresh(
            code === "MEAL_MESSAGE_REVIEWED"
              ? "这条寄语已由其他人处理，请核对最新结果。"
              : "这条寄语已失效，请核对最新列表。",
            true,
          );
          return;
        }
        fail(
          code === "FORBIDDEN"
            ? "当前角色无权审核寄语。"
            : code === "INVALID_INPUT" || code === "INVALID_REASON"
              ? "请检查驳回理由，勿填写个人信息。"
              : "暂时无法确认结果，请重试或关闭后刷新列表。",
        );
      }
    });
  }
  return (
    <Modal
      busy={desk.busy}
      title={reject ? "驳回寄语" : "通过寄语"}
      close={close}
    >
      <div className="stack tight">
        <Text item={item} />
      </div>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {reject ? (
          <>
            <label>
              驳回理由
              <textarea
                required
                maxLength={120}
                rows={3}
                value={reason}
                onChange={(e) => edit(e.target.value)}
                placeholder="简述问题，请勿抄录个人信息"
              />
            </label>
            <small>
              仅供内部复核，最多 120 字。驳回后不展示寄语，仍按计划安排正餐。
            </small>
          </>
        ) : (
          <p className="note attn">
            请确认寄语不含个人信息、引流或不友善的内容。通过后可在正餐回执中展示。
          </p>
        )}
        {error && (
          <p className="note bad" role="alert">
            {error}
          </p>
        )}
        <button
          className={reject ? "danger" : "major"}
          disabled={desk.busy || (reject && !reason.trim())}
        >
          {reject ? "确认驳回" : "确认通过"}
        </button>
      </form>
    </Modal>
  );
}

export function MealMessageDesk(desk: Desk) {
  const [state, choose] = useState<Filter>("pending"),
    [review, open] = useState<Review>(),
    [notice, tell] = useState<{ text: string; error: boolean }>();
  const source = useRead(desk, "mealMessageDesk", { state });
  const totals = source.data?.totals;
  function begin(next: Review) {
    tell(undefined);
    open(next);
  }
  function refresh(text: string, error = false) {
    open(undefined);
    tell({ text, error });
    source.again();
  }
  return (
    <div className="support stack meal-messages">
      <Intro title="正餐认领寄语">
        仅审核寄语内容。通过后可用于回执，驳回不影响正常供餐。
      </Intro>
      <div className="segmented" role="group" aria-label="审核状态">
        {(Object.keys(states) as Filter[]).map((key) => (
          <button
            key={key}
            aria-pressed={state === key}
            onClick={() => {
              if (state === key) source.again();
              else choose(key);
              tell(undefined);
            }}
          >
            {states[key]}
            {key !== "all" && totals && <span>{totals[key]}</span>}
          </button>
        ))}
      </div>
      {notice && (
        <p
          className={notice.error ? "note bad" : "note"}
          role={notice.error ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
      <Result
        source={source}
        empty={
          state === "pending"
            ? "暂时没有待审核的正餐寄语。"
            : "这个分类下还没有寄语。"
        }
      >
        <div className="message-list">
          {source.data?.items.map((item: Message) => (
            <article className="stack tight pane" key={item.id}>
              <Text item={item} />
              {item.state === "pending" ? (
                <div className="review-actions">
                  <button
                    disabled={desk.busy}
                    onClick={() => begin({ item, decision: "rejected" })}
                  >
                    驳回
                  </button>
                  <button
                    className="major"
                    disabled={desk.busy}
                    onClick={() => begin({ item, decision: "approved" })}
                  >
                    通过
                  </button>
                </div>
              ) : (
                <>
                  {item.reason && (
                    <p className="note bad copy">内部理由 · {item.reason}</p>
                  )}
                  <small>审核于 {stamp(item.reviewed_ms)}</small>
                </>
              )}
            </article>
          ))}
        </div>
      </Result>
      {review && (
        <Decision
          review={review}
          desk={desk}
          refresh={refresh}
          close={() => open(undefined)}
        />
      )}
    </div>
  );
}
