import React, { useRef, useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
type Props = {
  row: Record<string, any>;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const types = { naming: "新成员起名", birthday: "生日会" };
const states = {
  upcoming: "即将开始",
  open: "投票中",
  closed: "已结束",
  cancelled: "已取消",
};
type Poll = {
  id: string;
  kind: keyof typeof types;
  status: keyof typeof states;
  title: string;
  starts_ms: number;
  ends_ms: number;
  total?: number;
  winners?: number[];
  options: { choice: number; label: string; votes?: number }[];
};
const local = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    dateStyle: "medium",
    timeStyle: "short",
  });
const inputTime = (ms: number) => {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
};
const hints: Record<string, string> = {
  POLL_WINDOW_INVALID: "请设置尚未开始的时间段，并让结束时间晚于开始时间。",
  POLL_OPTIONS_DUPLICATE: "选项重复，请填写不同内容。",
  POLL_ENDED: "投票已经结束，不能取消。",
  POLL_REQUEST_REUSED: "提交内容已变化，请重新核对后再发布。",
};
export function PollDesk({ row, busy, api, run, refresh }: Props) {
  const [title, setTitle] = useState(""),
    [kind, setKind] = useState("naming"),
    [choices, edit] = useState(["", ""]),
    [starts, setStarts] = useState(""),
    [ends, setEnds] = useState(() => inputTime(Date.now() + 86400000)),
    [cancel, setCancel] = useState(""),
    [pending, wait] = useState(false);
  const request = useRef<{ signature: string; key: string } | null>(null);
  const blocked = busy || pending;
  const polls = row.polls.filter((p: Poll) => Object.hasOwn(types, p.kind));
  const act = async (job: () => Promise<void>) => {
    if (blocked) return;
    wait(true);
    try {
      await run(async () => {
        try {
          await job();
        } catch (error) {
          if (error instanceof Error && hints[error.message]) {
            if (error.message === "POLL_ENDED") await refresh();
            throw Error(hints[error.message]);
          }
          throw error;
        }
        await refresh();
      });
    } finally {
      wait(false);
    }
  };
  const create = () =>
    act(async () => {
      const body = {
        kind,
        title: title.trim(),
        options: choices.map((v) => v.trim()),
        starts_ms: starts ? new Date(starts).getTime() : undefined,
        ends_ms: new Date(ends).getTime(),
      };
      const signature = JSON.stringify(body);
      if (request.current?.signature !== signature)
        request.current = { signature, key: crypto.randomUUID() };
      await api(
        "createPoll",
        { ...body, request_id: request.current.key },
        row.id,
      );
      request.current = null;
      setTitle("");
      edit(["", ""]);
      setStarts("");
      setEnds(inputTime(Date.now() + 86400000));
    });
  return (
    <>
      <p className="label">家人投票 · {polls.length} 场</p>
      <h2>{row.name}</h2>
      <details>
        <summary>新建投票</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <fieldset
            disabled={blocked}
            style={{
              border: "none",
              minWidth: 0,
              padding: 0,
              margin: 0,
              display: "grid",
              gap: 10,
            }}
          >
            <label>
              活动类型
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                {Object.entries(types).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              投票问题
              <input
                value={title}
                maxLength={120}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </label>
            {choices.map((choice, i) => (
              <div
                key={i}
                style={{ display: "flex", gap: 6, alignItems: "end" }}
              >
                <label style={{ flex: 1, minWidth: 0 }}>
                  选项 {i + 1}
                  <input
                    value={choice}
                    maxLength={60}
                    required
                    onChange={(e) =>
                      edit(
                        choices.map((v, n) => (n === i ? e.target.value : v)),
                      )
                    }
                  />
                </label>
                {choices.length > 2 && (
                  <button
                    type="button"
                    aria-label={"移除选项 " + (i + 1)}
                    onClick={() => edit(choices.filter((_, n) => i !== n))}
                  >
                    移除
                  </button>
                )}
              </div>
            ))}
            {choices.length < 8 && (
              <button type="button" onClick={() => edit([...choices, ""])}>
                添加选项
              </button>
            )}
            <label>
              开始时间（留空立即开始）
              <input
                type="datetime-local"
                value={starts}
                onChange={(e) => setStarts(e.target.value)}
              />
            </label>
            <label>
              结束时间
              <input
                type="datetime-local"
                value={ends}
                required
                onChange={(e) => setEnds(e.target.value)}
              />
            </label>
            <small>
              时间按 {Intl.DateTimeFormat().resolvedOptions().timeZone}{" "}
              显示。每位关注者限投一次，截止后公布结果。发布后只能取消，不能改票。
            </small>
            <button
              disabled={
                !title.trim() || choices.some((v) => !v.trim()) || !ends
              }
            >
              发布投票
            </button>
          </fieldset>
        </form>
      </details>
      {!polls.length && <p>还没有投票。</p>}
      {polls.map((p: Poll) => (
        <div
          key={p.id}
          className="dispatch"
          style={{ overflowWrap: "anywhere" }}
        >
          <small>
            {types[p.kind]} · {states[p.status]}
          </small>
          <h3>{p.title}</h3>
          <small>
            {local(p.starts_ms)} 至 {local(p.ends_ms)}
          </small>
          <ul>
            {p.options.map((o) => (
              <li key={o.choice}>
                {o.label}
                {o.votes != null && " · " + o.votes + " 票"}
                {p.winners?.includes(o.choice) && (
                  <strong>
                    {" "}
                    {p.winners.length > 1 ? "并列最高" : "最高票"}
                  </strong>
                )}
              </li>
            ))}
          </ul>
          {p.status === "closed" && (
            <p>
              共 {p.total} 票{p.total === 0 ? "，无人投票" : ""}
            </p>
          )}
          {(p.status === "open" || p.status === "upcoming") &&
            (cancel === p.id ? (
              <div>
                <p>取消后将停止投票，结果不再公布。</p>
                <button
                  disabled={blocked}
                  onClick={() =>
                    void act(async () => {
                      await api("cancelPoll", undefined, p.id);
                      setCancel("");
                    })
                  }
                >
                  确认取消投票
                </button>{" "}
                <button disabled={blocked} onClick={() => setCancel("")}>
                  保留投票
                </button>
              </div>
            ) : (
              <button disabled={blocked} onClick={() => setCancel(p.id)}>
                取消投票
              </button>
            ))}
        </div>
      ))}
    </>
  );
}
