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
type Application = {
  id: string;
  state: string;
  nickname: string;
  guardian: boolean;
  valid: boolean;
  ts: number;
  reason?: string;
};
const states: Record<string, string> = {
  submitted: "待受理",
  approved: "待交接",
  declined: "未通过",
  withdrawn: "已撤回",
  completed: "已完成",
};
const reasons: Record<string, string> = {
  GUARDIAN_PENDING: "请先处理守护家人的申请。",
  PLACEMENT_RESERVED: "已有一份申请获批，请先处理交接。",
  PLACEMENT_RELATIONSHIP_CHANGED: "原认养关系已改变，不能继续受理这份申请。",
  FEATURE_CLOSED: "演示开关已关闭。",
  PLACEMENT_INELIGIBLE: "请核对住户物种、救助来源和可领养状态。",
  PET_UNAVAILABLE: "住户暂不适合办理交接。",
  STAY_IN_PROGRESS: "住户仍在小住期间，暂时不能办理交接。",
  INVALID_TRANSITION: "申请状态已变化，请刷新后核对。",
};
type Act = (
  op: keyof typeof operations,
  body: object,
  id?: string,
) => Promise<void>;
function Review({
  a,
  row,
  busy,
  act,
}: {
  a: Application;
  row: Props["row"];
  busy: boolean;
  act: Act;
}) {
  const [checked, check] = useState(false),
    [name, confirm] = useState(""),
    [reason, edit] = useState("");
  const pending = a.state === "submitted",
    approved = a.state === "approved";
  const priority =
    pending &&
    !a.guardian &&
    row.applications.some(
      (x: Application) => x.state === "submitted" && x.valid && x.guardian,
    );
  const ready =
    a.valid && row.eligible && !priority && (!pending || !row.reserved);
  return (
    <div className="dispatch">
      <strong>{a.nickname}</strong> · {states[a.state] ?? a.state}
      {a.guardian && <p className="label">守护家人 · 优先受理</p>}
      <p>
        <small>
          {new Date(a.ts).toLocaleString("zh-CN")} · {a.id}
        </small>
      </p>
      {a.reason && <p>{a.reason}</p>}
      {(pending || approved) && row.simulation && (
        <>
          {!ready && (
            <p>
              {!a.valid
                ? "申请时的认养资格已失效。"
                : priority
                  ? "请先处理守护家人的申请。"
                  : row.reserved && pending
                    ? "已有申请获批。"
                    : "当前暂停受理及交接。"}
            </p>
          )}
          {ready && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!checked || (approved && name.trim() !== row.name)) return;
                void act(
                  "moveApplication",
                  pending
                    ? { state: "approved", local_reviewed: true }
                    : {
                        state: "completed",
                        handoff_verified: true,
                        confirm_name: name.trim(),
                      },
                  a.id,
                );
              }}
            >
              {approved && (
                <>
                  <p>
                    确认后，本地模拟住户将永久离园，其他申请会结束，并停止后续互动。
                  </p>
                  <label>
                    输入住户名字确认交接
                    <input
                      required
                      value={name}
                      onChange={(e) => confirm(e.target.value)}
                    />
                  </label>
                </>
              )}
              <label>
                <input
                  type="checkbox"
                  required
                  style={{ display: "inline" }}
                  checked={checked}
                  onChange={(e) => check(e.target.checked)}
                />{" "}
                {pending
                  ? "已在演示中核对当地领养流程与申请资格"
                  : "已在演示中核实领养手续和现场交接"}
              </label>
              <button
                disabled={
                  busy || !checked || (approved && name.trim() !== row.name)
                }
              >
                {pending ? "通过模拟审核" : "确认模拟交接并办理离园"}
              </button>
            </form>
          )}
          <details>
            <summary>不予通过</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(
                  "moveApplication",
                  { state: "declined", reason: reason.trim() },
                  a.id,
                );
              }}
            >
              <label>
                给申请人的说明
                <textarea
                  required
                  maxLength={300}
                  value={reason}
                  onChange={(e) => edit(e.target.value)}
                />
              </label>
              <button disabled={busy || !reason.trim()}>确认拒绝并通知</button>
            </form>
          </details>
        </>
      )}
    </div>
  );
}
export function PlacementDesk({ row, role, api, busy, run, refresh }: Props) {
  const [qualified, check] = useState(false),
    [draft, edit] = useState<string | null>(null);
  const act: Act = (op, body, id) =>
    run(async () => {
      try {
        await api(op, body, id);
      } catch (error) {
        if (error instanceof Error && reasons[error.message]) {
          await refresh();
          throw Error(reasons[error.message]);
        }
        throw error;
      }
      check(false);
      edit(null);
      await refresh();
    });
  if (row.type === "access")
    return (
      <>
        <p className="label">仅限本地演示</p>
        <h2>真正领养 · {row.enabled ? "模拟已开" : "已关闭"}</h2>
        <p>
          仅演示救助来源的猫狗。守护家人优先受理。不会联系真实机构，也不会提交真实领养手续。
        </p>
        {role === "admin" && row.simulation && (
          <>
            {!row.enabled && (
              <label>
                <input
                  type="checkbox"
                  style={{ display: "inline" }}
                  checked={qualified}
                  onChange={(e) => check(e.target.checked)}
                />{" "}
                模拟场地已通过领养资质核验
              </label>
            )}
            <button
              disabled={busy || (!row.enabled && !qualified)}
              onClick={() =>
                void act("placementAccess", {
                  enabled: !row.enabled,
                  qualified: !row.enabled && qualified,
                })
              }
            >
              {row.enabled ? "关闭领养演示" : "开启领养演示"}
            </button>
          </>
        )}
      </>
    );
  const current = row.adoptable ? "open" : row.rescue ? "rescue" : "unknown",
    value = draft ?? current;
  return (
    <>
      <p className="label">
        {row.species === "dog" ? "犬" : row.species === "cat" ? "猫" : "不适用"}{" "}
        ·{" "}
        {row.health === "departed"
          ? "已离园"
          : row.eligible
            ? "可受理"
            : "暂不受理"}
      </p>
      <h2>{row.name}</h2>
      {row.simulation &&
        ["dog", "cat"].includes(row.species) &&
        row.health !== "departed" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(
                "setPlacementProfile",
                { rescue: value !== "unknown", adoptable: value === "open" },
                row.id,
              );
            }}
          >
            <label>
              模拟来源与资格
              <select
                value={value}
                disabled={busy}
                onChange={(e) => edit(e.target.value)}
              >
                <option value="unknown">未确认救助来源</option>
                <option value="rescue">已确认救助来源 · 暂不可领养</option>
                <option value="open">已确认救助来源 · 可领养</option>
              </select>
            </label>
            <button disabled={busy || value === current}>保存领养资格</button>
          </form>
        )}
      <h3>领养申请</h3>
      {!row.applications.length && <p>暂无申请。</p>}
      {row.applications.map((a: Application) => (
        <Review
          key={a.id + "/" + a.state}
          a={a}
          row={row}
          busy={busy}
          act={act}
        />
      ))}
    </>
  );
}
