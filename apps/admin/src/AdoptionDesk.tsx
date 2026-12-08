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
type Agreement = {
  pet: string;
  user_id: string;
  nickname: string;
  certificate: string;
  active: boolean;
  started: number;
  ended_ms: number | null;
  end_reason: string | null;
  reason: string | null;
  agreement_version: string;
};
const date = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    dateStyle: "medium",
    timeStyle: "short",
  });
function Policy({ row, role, busy, api, run, refresh }: Props) {
  const [draft, edit] = useState<string | null>(null);
  const maximum = Number(draft ?? row.maximum);
  return (
    <>
      <p className="label">全园认养规则</p>
      <h2>每人最多认养 {row.maximum} 只</h2>
      <p>每位住户的家人人数不限。离园后保留原证书，不占用认养名额。</p>
      {role === "admin" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api("setAdoptionLimit", { maximum });
              await refresh();
              edit(null);
            });
          }}
        >
          <label>
            每人同时认养上限
            <input
              type="number"
              required
              min={1}
              max={2147483647}
              step={1}
              value={draft ?? String(row.maximum)}
              onChange={(e) => edit(e.target.value)}
              disabled={busy}
            />
          </label>
          <small>调低上限不会解除已有认养。达到上限时不能新签约。</small>
          <div>
            <button
              disabled={
                busy ||
                !Number.isInteger(maximum) ||
                maximum < 1 ||
                maximum === row.maximum
              }
            >
              保存认养上限
            </button>
          </div>
        </form>
      )}
    </>
  );
}
export function AdoptionDesk(props: Props) {
  const { row, role, busy, api, run, refresh } = props;
  const [query, search] = useState(""),
    [showPast, history] = useState(false),
    [selected, select] = useState(""),
    [reason, edit] = useState(""),
    [confirm, review] = useState(false);
  if (row.type === "policy") return <Policy {...props} />;
  const records = (row.periods as Agreement[]).filter(
    (a) =>
      (showPast || a.active) &&
      [a.nickname, a.user_id, a.certificate].some((value) =>
        value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
      ),
  );
  const reset = (id = "") => {
    select(id);
    edit("");
    review(false);
  };
  const release = (a: Agreement) =>
    run(async () => {
      try {
        await api("releaseAdoption", { reason: reason.trim() }, a.certificate);
      } catch (error) {
        if (
          error instanceof Error &&
          ["AGREEMENT_ENDED", "RESIDENT_DEPARTED"].includes(error.message)
        ) {
          await refresh();
          reset();
          throw Error("认养关系或住户状态已变化，请刷新后确认。");
        }
        throw error;
      }
      reset();
      await refresh();
    });
  return (
    <>
      <p className="label">
        {row.family_count} 位家人{row.health === "departed" ? " · 已离园" : ""}
      </p>
      <h2>{row.name}</h2>
      <label>
        筛选认养人或证书
        <input
          type="search"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            reset();
          }}
          placeholder="昵称、用户编号、证书编号"
          disabled={busy}
        />
      </label>
      <label>
        <input
          type="checkbox"
          style={{ display: "inline", marginRight: 8 }}
          checked={showPast}
          onChange={(e) => history(e.target.checked)}
        />
        包含历史认养
      </label>
      {records.length === 0 && <p>暂无符合条件的认养记录。</p>}
      {records.map((a) => (
        <div className="dispatch" key={a.certificate}>
          <strong>{a.nickname}</strong> ·{" "}
          {a.active
            ? "认养中"
            : a.end_reason === "staff"
              ? "后台解除"
              : "家人解除"}
          <p>
            <small>用户编号 {a.user_id}</small>
          </p>
          <p>证书 {a.certificate}</p>
          <small>
            {date(a.started)} 签约 · {a.agreement_version}
          </small>
          {a.ended_ms != null && (
            <p>
              <small>{date(a.ended_ms)} 解除</small>
            </p>
          )}
          {a.reason && <p>解除说明 · {a.reason}</p>}
          {a.active &&
            row.health !== "departed" &&
            ["admin", "operations"].includes(role) &&
            (selected === a.certificate ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!confirm) review(true);
                  else void release(a);
                }}
              >
                <label>
                  发送给认养人的说明
                  <textarea
                    rows={3}
                    maxLength={300}
                    value={reason}
                    onChange={(e) => {
                      edit(e.target.value);
                      review(false);
                    }}
                    required
                    disabled={busy || confirm}
                  />
                </label>
                {confirm ? (
                  <p role="status">
                    确认解除 {a.nickname} 对 {row.name}{" "}
                    的认养？证书分享会失效，历史记录和亲密度将保留。
                  </p>
                ) : (
                  <small>
                    仅处理已核实的违规行为。请勿填写联系方式或其他家人的个人信息。
                  </small>
                )}
                <div>
                  <button disabled={busy || !reason.trim()}>
                    {confirm ? "确认解除并通知" : "核对说明"}
                  </button>{" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => (confirm ? review(false) : reset())}
                  >
                    {confirm ? "返回修改" : "取消"}
                  </button>
                </div>
              </form>
            ) : (
              <div>
                <button disabled={busy} onClick={() => reset(a.certificate)}>
                  解除认养
                </button>
              </div>
            ))}
        </div>
      ))}
    </>
  );
}
