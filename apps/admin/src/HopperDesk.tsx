import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
import { CarePhoto, CarePhotoInput } from "./CarePhoto";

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

const when = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }) + " UTC";

const messages: Record<string, string> = {
  HOPPER_CHANGED: "料仓读数刚刚更新。请核对余量后重新填写。",
  REFILL_COMPLETED: "同事已完成这次补料，无需再次提交。",
  REFILL_PROOF_REQUIRED: "补料需要称重和现场照片。请在补料任务中提交。",
  REFILL_TOO_SMALL: "补料后余量需达到容量的 20%。",
  HOPPER_OVERFLOW: "补料后不能超过料仓容量。",
  RESIDENT_DEPARTED: "住户已离园，这个料仓已停用。",
};

export function HopperDesk(props: Props) {
  // Do not reuse an old scale reading or photograph after a stock change.
  return (
    <HopperCard key={props.row.pet + ":" + props.row.version} {...props} />
  );
}

function HopperCard({ row, role, api, run, busy, refresh }: Props) {
  const [weight, weigh] = useState(""),
    [photo, capture] = useState(""),
    [capacity, resize] = useState(String(row.capacity_g)),
    [amount, adjust] = useState(String(row.remaining_g));
  const open = row.task_state === "open",
    task = row.type === "refill",
    min = Math.max(1, Math.ceil(row.capacity_g / 5) - row.remaining_g),
    max = row.capacity_g - row.remaining_g,
    grams = Number(weight),
    upper = Math.min(row.remaining_g, Number(capacity)),
    validReading =
      Number.isInteger(Number(capacity)) &&
      Number(capacity) >= 100 &&
      Number(capacity) <= 100000 &&
      amount !== "" &&
      Number.isInteger(Number(amount)) &&
      Number(amount) >= 0 &&
      Number(amount) <= upper &&
      (!open || Number(amount) * 5 < Number(capacity));
  const save = (write: () => Promise<unknown>) =>
    run(async () => {
      try {
        await write();
      } catch (error) {
        if (!(error instanceof Error) || !messages[error.message]) throw error;
        if (
          ["HOPPER_CHANGED", "REFILL_COMPLETED", "RESIDENT_DEPARTED"].includes(
            error.message,
          )
        )
          await refresh();
        throw new Error(messages[error.message]);
      }
      await refresh();
    });
  const percent = Math.floor((row.remaining_g * 100) / row.capacity_g);
  return (
    <>
      <p className="label">
        {task ? "今日任务 · 补料" : "模拟料仓"} · {row.habitat}
      </p>
      <h2>
        {row.name} · 余量 {percent}%
      </h2>
      <meter
        aria-label="料仓余量"
        style={{ width: "100%" }}
        value={row.remaining_g}
        min={0}
        max={row.capacity_g}
        low={row.capacity_g / 5}
        optimum={row.capacity_g}
      />
      <p>
        剩余 {row.remaining_g} 克，容量 {row.capacity_g} 克
      </p>
      {!task && (
        <p className="muted">
          {row.device_id ? "设备 " + row.device_id : "尚未绑定料仓"} ·{" "}
          {{
            estimate: "按已确认出粮估算",
            simulation: "手动模拟读数",
            refill: "现场补料登记",
            scale: "称重读数",
          }[String(row.stock_source)] ?? "待核对"}
          {row.observed_ms != null && (
            <>
              <br />
              最近模拟上报 {when(row.observed_ms)}
            </>
          )}
        </p>
      )}
      {open && (
        <>
          <p>
            <span className="signal">
              {row.overdue ? "已逾期" : "低于 20%"}
            </span>
            请于 {when(row.due_ms)} 前补料
          </p>
          {["keeper", "admin"].includes(role) && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (
                  !photo ||
                  !Number.isInteger(grams) ||
                  grams < min ||
                  grams > max
                )
                  return;
                void save(() =>
                  api(
                    "refillHopper",
                    { version: row.version, grams, photo_base64: photo },
                    row.task_id,
                  ),
                );
              }}
            >
              <label>
                本次补料净重（克）
                <input
                  type="number"
                  inputMode="numeric"
                  step="1"
                  min={min}
                  max={max}
                  required
                  disabled={busy}
                  value={weight}
                  onChange={(event) => weigh(event.target.value)}
                />
              </label>
              <small>
                请称重后填写 {min}–{max} 克，补至 20% 以上且不超过容量。
              </small>
              <CarePhotoInput onChange={capture} disabled={busy} />
              <button
                disabled={
                  busy ||
                  !photo ||
                  !Number.isInteger(grams) ||
                  grams < min ||
                  grams > max
                }
              >
                确认补料
              </button>
            </form>
          )}
        </>
      )}
      {!task && (
        <>
          <dl>
            <dt>模拟设备</dt>
            <dd>
              {(
                { offline: "离线", jam: "卡粮", leak: "漏水告警" } as Record<
                  string,
                  string
                >
              )[row.fault] ?? "在线"}{" "}
              · 主粮每份 20 克，零食每份 5 克
            </dd>
            <dt>最近出粮</dt>
            <dd>
              {row.last_job ? (
                <>
                  {row.last_dispense_g} 克 · {when(row.last_dispense_ms)}
                  <br />
                  <small>指令 {row.last_job}</small>
                </>
              ) : (
                "暂无出粮记录"
              )}
            </dd>
            <dt>最近补料</dt>
            <dd>
              {row.completed_ms == null ? (
                "暂无补料记录"
              ) : (
                <>
                  {row.refill_g} 克 · {when(row.completed_ms)}
                </>
              )}
            </dd>
          </dl>
          {row.photo_id && role !== "operations" && (
            <CarePhoto id={row.photo_id} />
          )}
          {role === "admin" && (
            <details>
              <summary>调整模拟容量和余量</summary>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!validReading) return;
                  void save(() =>
                    api(
                      "setHopper",
                      {
                        capacity_g: Number(capacity),
                        remaining_g: Number(amount),
                        version: row.version,
                      },
                      row.pet,
                    ),
                  );
                }}
              >
                <label>
                  料仓容量（克）
                  <input
                    type="number"
                    min="100"
                    max="100000"
                    required
                    value={capacity}
                    disabled={busy}
                    onChange={(event) => resize(event.target.value)}
                  />
                </label>
                <label>
                  模拟剩余克数
                  <input
                    type="number"
                    required
                    min={0}
                    max={upper}
                    value={amount}
                    disabled={busy}
                    onChange={(event) => adjust(event.target.value)}
                  />
                </label>
                <p>
                  <small>
                    余量只能调低。低于容量的 20%
                    时自动派发补料任务，已派发的任务需现场核实后完成。
                  </small>
                </p>
                <button
                  disabled={
                    busy ||
                    !validReading ||
                    (Number(capacity) === row.capacity_g &&
                      Number(amount) === row.remaining_g)
                  }
                >
                  保存模拟读数
                </button>
              </form>
            </details>
          )}
        </>
      )}
    </>
  );
}
