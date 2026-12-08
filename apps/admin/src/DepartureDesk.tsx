import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
type Props = {
  row: Record<string, any>;
  role: string;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const reasons: Record<string, string> = {
  retired: "已退休",
  adopted: "已被领养",
  died: "已离世",
  unknown: "已离园",
};
export function DepartureDesk({ row, role, busy, api, run, refresh }: Props) {
  const [reason, choose] = useState(""),
    [name, setName] = useState(""),
    [text, edit] = useState(""),
    [confirm, review] = useState(false);
  const ready = reason && text.trim() && name.trim() === row.name;
  return (
    <>
      <p className="label">住户档案 · {reasons[row.reason] ?? "在园"}</p>
      <h2>{row.name}</h2>
      {row.health === "departed" ? (
        <>
          {row.departed_ms && (
            <p>{new Date(row.departed_ms).toLocaleDateString("zh-CN")} 离园</p>
          )}
          <p>{row.tribute || "未登记寄语"}</p>
          <p>已关闭小屋互动与后续订阅。原证书和已发布的日记继续保留。</p>
        </>
      ) : (
        <>
          <p>
            家人 {row.family_count} 位 · 历史待处理 {row.paid_count} 单
          </p>
          <details>
            <summary>登记永久离园</summary>
            <p>
              完成真正领养交接后，系统会自动登记离园。临时外出、休养和维护无需在此登记。
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!ready || busy) return;
                if (!confirm) {
                  review(true);
                  return;
                }
                void run(async () => {
                  await api(
                    "departResident",
                    { reason, confirm_name: name.trim(), tribute: text.trim() },
                    row.id,
                  );
                  review(false);
                  await refresh();
                });
              }}
            >
              <label>
                离园原因
                <select
                  required
                  disabled={confirm}
                  value={reason}
                  onChange={(e) => choose(e.target.value)}
                >
                  <option value="">请选择</option>
                  {role !== "vet" && <option value="retired">退休</option>}
                  {role !== "operations" && <option value="died">离世</option>}
                </select>
              </label>
              <label>
                公开寄语
                <textarea
                  disabled={confirm}
                  rows={4}
                  maxLength={300}
                  required
                  value={text}
                  onChange={(e) => edit(e.target.value)}
                />
              </label>
              <p>寄语将在 App 和官网展示。请勿填写联系方式或家庭资料。</p>
              <label>
                输入住户名字以核对
                <input
                  required
                  disabled={confirm}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              {confirm && (
                <p role="alert">
                  此操作不可撤回。将为 {row.name}{" "}
                  生成纪念页、通知家人并停止互动。历史订单按原权益处理。
                </p>
              )}
              <button disabled={!ready || busy}>
                {confirm ? "确认永久离园" : "核对离园信息"}
              </button>{" "}
              {confirm && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => review(false)}
                >
                  返回修改
                </button>
              )}
            </form>
          </details>
        </>
      )}
    </>
  );
}
