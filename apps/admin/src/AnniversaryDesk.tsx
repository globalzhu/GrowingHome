import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";

type Dates = { birthday: string | null; arrival: string | null; today: string };
export function AnniversaryDesk({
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
  const [dates, setDates] = useState<Dates>(),
    [draft, setDraft] = useState(""),
    [message, setMessage] = useState("");
  const update = (data: Dates) => {
    setDates(data);
    setDraft(data.birthday ?? "");
  };
  function load() {
    return run(async () => {
      setMessage("");
      update(await api("anniversaryDates", undefined, pet));
    });
  }
  return (
    <details>
      <summary>生日和入园周年</summary>
      <p>
        只登记有记录的出生日期。入园日期取自住户里程碑，纪念日按 UTC 日期计算。
      </p>
      <button disabled={busy} onClick={load}>
        {dates ? "刷新登记日期" : "查看登记日期"}
      </button>
      {dates && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const birthday = draft || null;
            if (
              !birthday &&
              !window.confirm("清除生日后，将停止生成生日卡片。确认清除？")
            )
              return;
            void run(async () => {
              setMessage("");
              update(await api("setResidentBirthday", { birthday }, pet));
              setMessage(birthday ? "出生日期已保存。" : "已清除出生日期。");
            });
          }}
        >
          <p>入园日期 · {dates.arrival ?? "尚未登记"}</p>
          <label>
            出生日期（未知请留空）
            <input
              type="date"
              value={draft}
              disabled={busy}
              max={dates.arrival ?? dates.today}
              min="1000-01-01"
              onChange={(event) => {
                setDraft(event.target.value);
                setMessage("");
              }}
            />
          </label>
          <button disabled={busy || draft === (dates.birthday ?? "")}>
            {draft || !dates.birthday ? "保存出生日期" : "清除出生日期"}
          </button>
        </form>
      )}
      {message && <p role="status">{message}</p>}
    </details>
  );
}
