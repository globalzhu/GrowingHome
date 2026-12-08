import React, { useEffect, useState } from "react";
import type { operations } from "../../../packages/contracts/operations";

type Row = Record<string, any>;
type Props = {
  row: Row;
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
const kinds: Record<string, string> = {
  cleaning: "清洁维护",
  checkup: "称重和体检",
};
const states: Record<string, string> = {
  scheduled: "待开始",
  in_progress: "处理中",
  completed: "已完成",
  cancelled: "已取消",
};
const actors: Record<string, string> = {
  admin: "管理员",
  vet: "兽医",
  keeper: "饲养员",
  operations: "运营",
  system: "系统",
};
const issues: Record<string, string> = {
  CARE_ALREADY_SCHEDULED: "当天已安排这项任务。",
  CARE_DATE_PAST: "排期不能早于今天，请重新选择日期。",
  CARE_IN_PROGRESS: "请先完成该住户正在进行的照护任务。",
  CARE_NOT_DUE: "还未到计划日期。",
  CARE_STATE_CHANGED: "任务已更新，请以最新记录为准。",
  CARE_CHECK_REQUIRED: "请勾选清洁确认。",
  CARE_WEIGHT_REQUIRED: "请填写本次实测体重。",
  PET_UNAVAILABLE: "住户当前状态不允许开始这项任务。",
  RESIDENT_DEPARTED: "住户已离园，任务已停止。",
  MILESTONE_EXISTS: "同一时刻已有称重记录，请核对后再提交。",
};
function stamp(value: number) {
  return new Date(value).toISOString().slice(0, 16).replace("T", " ");
}

export function CareSchedule(props: Props) {
  if (props.row.type === "cleaning" || props.row.type === "checkup") {
    return <Task key={props.row.id} {...props} standalone />;
  }
  return <ResidentSchedule key={props.row.id} {...props} />;
}

function ResidentSchedule(props: Props) {
  const { row, role, busy, api, run, refresh } = props;
  const [schedule, setSchedule] = useState<Row>();
  const [failure, setFailure] = useState(false);
  const [reload, retry] = useState(0);
  const [kind, setKind] = useState("cleaning");
  const [day, setDay] = useState("");
  useEffect(() => {
    let mounted = true;
    setFailure(false);
    setSchedule(undefined);
    void api("careSchedule", undefined, row.id)
      .then((res) => {
        if (!mounted) return;
        setSchedule(res);
        setDay((value) => (value < res.today ? res.today : value));
      })
      .catch(() => {
        if (mounted) setFailure(true);
      });
    return () => {
      mounted = false;
    };
  }, [row, role, reload]);
  if (!schedule)
    return (
      <>
        <h2>{row.name}</h2>
        {failure ? (
          <>
            <p role="alert">排期暂时无法读取。</p>
            <button disabled={busy} onClick={() => retry(reload + 1)}>
              重试
            </button>
          </>
        ) : (
          <p role="status">正在读取排期…</p>
        )}
      </>
    );
  const departed = schedule.health === "departed";
  return (
    <>
      <p className="label">
        {departed ? "已离园" : schedule.maintenance ? "清洁维护中" : "照护排期"}{" "}
        · UTC
      </p>
      <h2>{schedule.name}</h2>
      {!departed && (role === "admin" || role === "vet") && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run(() =>
              submit(
                () => api("scheduleCare", { pet: row.id, kind, day }),
                refresh,
              ),
            );
          }}
        >
          <label>
            照护项目
            <select
              disabled={busy}
              value={kind}
              onChange={(e) => setKind(e.target.value)}
            >
              {Object.entries(kinds).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            计划日期（UTC）
            <input
              type="date"
              min={schedule.today}
              value={day}
              required
              disabled={busy}
              onChange={(e) => setDay(e.target.value)}
            />
          </label>
          <button disabled={busy || !day}>添加排期</button>
        </form>
      )}
      {!schedule.items.length && <p>暂无照护排期或记录。</p>}
      {schedule.items.map((entry: Row) => (
        <div className="dispatch" key={entry.id}>
          <Task {...props} row={entry} today={schedule.today} />
        </div>
      ))}
    </>
  );
}

async function submit(
  write: () => Promise<unknown>,
  refresh: Props["refresh"],
) {
  try {
    await write();
  } catch (error) {
    if (error instanceof Error && issues[error.message]) {
      await refresh();
      throw new Error(issues[error.message]);
    }
    throw error;
  }
  await refresh();
}

function Task({
  row,
  busy,
  api,
  run,
  refresh,
  today,
  standalone,
}: Props & { today?: string; standalone?: boolean }) {
  const [checked, setChecked] = useState(false);
  const [weight, setWeight] = useState("");
  const cleaning = row.type === "cleaning";
  const planned = row.state === "scheduled";
  const started = row.state === "in_progress";
  const overdue =
    (planned || started) && (today ? row.day < today : row.overdue);
  const early = !!today && today < row.day;
  const unavailable =
    row.maintenance ||
    (row.health !== "active" && (cleaning || row.health !== "resting"));
  return (
    <>
      {standalone && <h2>{row.name}</h2>}
      <p className="label">
        {row.day} UTC · {states[row.state]}
        {overdue ? " · 已逾期" : ""}
      </p>
      <h3>{kinds[row.type]}</h3>
      {planned && (
        <>
          {early ? (
            <p>计划当天可开始。</p>
          ) : unavailable ? (
            <p>住户暂停服务或小屋正在维护，暂时无法开始。</p>
          ) : (
            cleaning && <p>开始后小屋将显示维护中，当前互动和排队会结束。</p>
          )}
          <button
            disabled={busy || early || unavailable}
            onClick={() =>
              void run(() =>
                submit(() => api("startCare", {}, row.id), refresh),
              )
            }
          >
            开始{kinds[row.type]}
          </button>
        </>
      )}
      {started && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              submit(
                () =>
                  api(
                    "finishCare",
                    cleaning ? { checked: true } : { grams: Number(weight) },
                    row.id,
                  ),
                refresh,
              ),
            );
          }}
        >
          {cleaning ? (
            <label>
              <input
                type="checkbox"
                required
                checked={checked}
                disabled={busy}
                onChange={(e) => setChecked(e.target.checked)}
              />{" "}
              已完成清洁并检查小屋
            </label>
          ) : (
            <label>
              实测体重（克）
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={1000000}
                step={1}
                value={weight}
                required
                disabled={busy}
                onChange={(e) => setWeight(e.target.value)}
              />
            </label>
          )}
          <button disabled={busy || (cleaning ? !checked : !weight)}>
            完成{kinds[row.type]}
          </button>
        </form>
      )}
      {row.checked && <p>已确认完成清洁。</p>}
      {row.grams != null && <p>实测 {row.grams} 克 · 已录入成长记录</p>}
      {row.cancelled_ms != null && <p>住户已离园，任务自动取消。</p>}
      <details>
        <summary>操作记录（UTC）</summary>
        {(
          [
            ["scheduled", "排期"],
            ["started", "开始"],
            ["finished", "完成"],
            ["cancelled", "取消"],
          ] as const
        ).map(
          ([key, label]) =>
            row[key + "_ms"] != null && (
              <p key={key}>
                {stamp(row[key + "_ms"])} ·{" "}
                {actors[row[key + "_by"]] ?? row[key + "_by"]} · {label}
              </p>
            ),
        )}
      </details>
    </>
  );
}
