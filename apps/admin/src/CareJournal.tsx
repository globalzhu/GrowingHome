import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
type Entry = { day: string; body: string; reviewed_by: string | null };
export function CareJournal({
  pet,
  api,
  run,
  busy,
}: {
  pet: string;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (f: () => Promise<void>) => Promise<void>;
  busy: boolean;
}) {
  const [entries, setEntries] = useState<Entry[]>([]),
    [selected, setSelected] = useState(""),
    [text, setText] = useState(""),
    [kind, choose] = useState("weigh_in"),
    [message, notify] = useState("");
  function select(entry: Entry | undefined) {
    setSelected(entry?.day ?? "");
    setText(entry?.body ?? "");
    notify("");
  }
  function load() {
    return run(async () => {
      const { items } = await api("diary", undefined, pet);
      setEntries(items);
      select(items[0]);
      if (!items.length) notify("尚无已发布日记");
    });
  }
  return (
    <>
      <details>
        <summary>复核照护日记</summary>
        <button disabled={busy} onClick={load}>
          读取已发布日记
        </button>
        {entries.length > 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await api(
                  "editDiary",
                  { day: selected, body: text.trim() },
                  pet,
                );
                setEntries(
                  entries.map((v) =>
                    v.day === selected ? { ...v, body: text.trim() } : v,
                  ),
                );
                notify(selected + " 日记已更新");
              });
            }}
          >
            <label>
              日记日期
              <select
                value={selected}
                onChange={(e) =>
                  select(entries.find((r) => r.day === e.target.value))
                }
              >
                {entries.map((r) => (
                  <option key={r.day}>{r.day}</option>
                ))}
              </select>
            </label>
            <label>
              日记正文
              <textarea
                rows={6}
                value={text}
                required
                maxLength={150}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <button disabled={busy || !text.trim()}>保存复核结果</button>
          </form>
        )}
      </details>
      <details>
        <summary>记录住户里程碑</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = e.currentTarget,
              form = new FormData(f);
            const at = new Date(String(form.get("at"))).getTime();
            void run(async () => {
              const response = await api(
                "recordMilestone",
                {
                  kind,
                  at_ms: at,
                  ...(kind === "weigh_in"
                    ? { grams: Number(form.get("grams")) }
                    : {}),
                },
                pet,
              );
              if (response.id) {
                notify("里程碑已记录");
                f.reset();
                choose("weigh_in");
              }
            });
          }}
        >
          <label>
            事件
            <select value={kind} onChange={(e) => choose(e.target.value)}>
              <option value="weigh_in">称重</option>
              <option value="arrival">入园</option>
              <option value="first_climb">第一次攀爬</option>
              <option value="new_home">换新家</option>
            </select>
          </label>
          <label>
            当地时间
            <input type="datetime-local" name="at" required />
          </label>
          {kind === "weigh_in" && (
            <label>
              体重（克）
              <input
                type="number"
                min={1}
                max={1000000}
                step={1}
                name="grams"
                required
              />
            </label>
          )}
          <button disabled={busy}>确认记录</button>
        </form>
      </details>
      {message && <p role="status">{message}</p>}
    </>
  );
}
