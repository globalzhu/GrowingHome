import React, { useRef, useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
import { CarePhoto, CarePhotoInput } from "./CarePhoto";

type Props = {
  focused?: boolean;
  row: Record<string, any>;
  role: string;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (action: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const fields = [
  ["water", "饮水和水具"],
  ["food", "食物和食具"],
  ["environment", "小屋清洁与设施"],
  ["resident", "住户状态"],
] as const;
const states: Record<string, string> = {
  open: "待认领",
  claimed: "已认领",
  closed: "已结案",
};
const failures: Record<string, string> = {
  INSPECTION_ALREADY_DONE: "这一班已有同事完成巡检。",
  INSPECTION_EXPIRED: "本次巡检已过期，请查看当前班次。",
  INSPECTION_NOT_STARTED: "本次巡检还未开始。",
  REPORT_REQUEST_REUSED: "提交的内容已变化，请重新核对。",
  REPORT_CONFLICT: "其他同事刚提交了记录，请刷新查看。",
  INCIDENT_NOTE_REQUIRED: "请说明观察到的异常。",
  CASE_CLAIMED: "其他同事已认领这条待办。",
  CASE_CLOSED: "这条待办已结案。",
  CLAIM_EXPIRED: "认领已过期，重新认领后再结案。",
  CLAIM_REQUIRED: "请先认领这条待办。",
  PET_UNAVAILABLE: "住户的状态已更新，请刷新清单。",
};
function stamp(at: number) {
  return (
    new Date(at).toLocaleString("zh-CN", {
      timeZone: "UTC",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }) + " UTC"
  );
}
function round(shift: string) {
  return shift === "am" ? "上午巡检" : "下午巡检";
}
function checklist(record: Record<string, string>) {
  return (
    <ul>
      {fields.map(([id, label]) => (
        <li key={id}>
          {label} ·{" "}
          {record?.[id] === "issue" ? (
            <strong>异常</strong>
          ) : record?.[id] === "ok" ? (
            "正常"
          ) : (
            "未记录"
          )}
        </li>
      ))}
    </ul>
  );
}
async function action(props: Props, work: () => Promise<void>) {
  await props.run(async () => {
    try {
      await work();
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (failures[code]) {
        await props.refresh();
        throw new Error(failures[code]);
      }
      throw error;
    }
    await props.refresh();
  });
}
function Report({ props, scheduled }: { props: Props; scheduled: boolean }) {
  const { row, api, busy } = props;
  const [checks, setChecks] = useState<Record<string, string>>({});
  const [note, setNote] = useState(""),
    [photo, setPhoto] = useState("");
  const [submitted, setSubmitted] = useState(0);
  const request = useRef<{
    id: string;
    note: string;
    photo: string;
    checks: Record<string, string>;
  } | null>(null);
  const issue = !scheduled || Object.values(checks).includes("issue");
  const ready =
    photo &&
    (!issue || note.trim()) &&
    (!scheduled || fields.every(([id]) => checks[id]));
  return (
    <details
      className="inspection-report"
      open={scheduled && props.focused ? true : undefined}
    >
      <summary>{scheduled ? "开始巡检" : "立即上报异常"}</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || busy) return;
          const prior = request.current;
          if (
            !prior ||
            prior.note !== note ||
            prior.photo !== photo ||
            prior.checks !== checks
          ) {
            request.current = {
              id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
                n.toString(16).padStart(2, "0"),
              ).join(""),
              note,
              photo,
              checks,
            };
          }
          const body = {
            request_id: request.current!.id,
            note: note.trim(),
            photo_base64: photo,
            ...(scheduled ? { day: row.day, shift: row.shift, checks } : {}),
          };
          void action(props, async () => {
            await api(
              scheduled ? "submitInspection" : "reportIncident",
              body,
              row.pet,
            );
            request.current = null;
            setSubmitted((n) => n + 1);
            setPhoto("");
            setNote("");
            setChecks({});
          });
        }}
      >
        {scheduled && (
          <>
            <p className="inspection-progress" role="status">
              <span>
                已核对 {Object.keys(checks).length} / {fields.length} 项
              </span>
              <span>{photo ? "已添加现场照片" : "现场照片必填"}</span>
            </p>
            {fields.map(([id, label]) => (
              <div
                className="inspection-line"
                role="group"
                key={id}
                aria-labelledby={row.id + "-" + id + "-title"}
              >
                <span id={row.id + "-" + id + "-title"}>{label}</span>
                <div className="inspection-choices">
                  {["ok", "issue"].map((value) => (
                    <label
                      key={value}
                      className={
                        checks[id] === value ? "picked " + value : undefined
                      }
                    >
                      <input
                        type="radio"
                        disabled={busy}
                        required
                        name={row.id + "-" + id}
                        value={value}
                        checked={checks[id] === value}
                        onChange={() =>
                          setChecks((prev) => ({ ...prev, [id]: value }))
                        }
                      />
                      {value === "ok" ? "正常" : "异常"}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </>
        )}
        <label>
          {issue ? "异常情况（必填）" : "巡检备注（选填）"}
          <textarea
            rows={3}
            maxLength={500}
            required={issue}
            disabled={busy}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={issue ? "请描述时间、地点和观察到的情况" : undefined}
          />
        </label>
        <CarePhotoInput key={submitted} onChange={setPhoto} disabled={busy} />
        {issue && <p>提交后将立即加入兽医待办。请勿拍到人员面部或联系方式。</p>}
        <button disabled={busy || !ready}>
          {scheduled
            ? issue
              ? "提交巡检并通知兽医"
              : "完成巡检"
            : "上报并通知兽医"}
        </button>
        {submitted > 0 && !scheduled && (
          <p role="status">异常已上报，兽医待办已建立。</p>
        )}
      </form>
    </details>
  );
}
function VetCase(props: Props) {
  const { row, api, busy } = props;
  const [resolution, edit] = useState("");
  return (
    <>
      <p className="label">
        兽医待办 · {states[row.state]} ·{" "}
        {row.shift ? round(row.shift) : "现场上报"}
      </p>
      <h2>{row.name}</h2>
      <p>{stamp(row.created_ms)}</p>
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {row.note}
      </p>
      {row.checks && checklist(row.checks)}
      <CarePhoto id={row.photo_id} />
      {row.state === "closed" ? (
        <>
          <p>结案时间 · {stamp(row.closed_ms)}</p>
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {row.resolution}
          </p>
        </>
      ) : row.state === "open" ? (
        <>
          <p>认领有效期为 30 分钟，退出登录后会提前释放。</p>
          <button
            disabled={busy}
            onClick={() =>
              void action(props, async () => {
                await api("claimIncident", {}, row.id);
              })
            }
          >
            认领待办
          </button>
        </>
      ) : (
        <>
          <p>
            {row.mine ? "你已认领" : "其他同事已认领"} · 有效至{" "}
            {stamp(row.claim_until_ms)}
          </p>
          {row.mine && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!resolution.trim() || busy) return;
                void action(props, async () => {
                  await api(
                    "closeIncident",
                    { resolution: resolution.trim() },
                    row.id,
                  );
                });
              }}
            >
              <label>
                结案记录
                <textarea
                  required
                  rows={4}
                  maxLength={500}
                  disabled={busy}
                  value={resolution}
                  onChange={(e) => edit(e.target.value)}
                />
              </label>
              <button disabled={busy || !resolution.trim()}>确认结案</button>
            </form>
          )}
        </>
      )}
    </>
  );
}
export function InspectionDesk(props: Props) {
  const { row, role } = props;
  if (row.kind === "vet_case") {
    return role === "vet" || role === "admin" ? (
      <VetCase key={row.id} {...props} />
    ) : null;
  }
  if (role !== "keeper" && role !== "admin") return null;
  if (row.kind === "incident")
    return (
      <>
        {!props.focused && (
          <>
            <p className="label">异常上报 · 随时</p>
            <h2>{row.name}</h2>
          </>
        )}
        <Report key={row.id} props={props} scheduled={false} />
        {!!row.recent?.length && (
          <details>
            <summary>近期上报记录（{row.recent.length}）</summary>
            {row.recent.map((r: Record<string, any>) => (
              <p key={r.id}>
                {stamp(r.created_ms)} · {states[r.state]}
              </p>
            ))}
          </details>
        )}
      </>
    );
  if (row.kind !== "inspection" || row.type !== "inspection") return null;
  const statuses: Record<string, string> = {
    open: "待巡检",
    done: "已完成",
    expired: "已过期",
    upcoming: "未开始",
  };
  return (
    <>
      <p className="label">日常巡检 · {statuses[row.state]}</p>
      <h2>
        {row.name} · {round(row.shift)}
      </h2>
      <p>
        {row.day} · {row.shift === "am" ? "00:00–12:00" : "12:00–24:00"} UTC
      </p>
      {row.state === "open" && <Report key={row.id} props={props} scheduled />}
      {row.state === "expired" && (
        <p>已过当班时限。如发现异常，可随时单独上报。</p>
      )}
      {row.state === "done" && (
        <details open={props.focused || undefined}>
          <summary>查看巡检凭证</summary>
          <p>{stamp(row.completed_ms)} 已完成</p>
          {checklist(row.checks)}
          {row.note && (
            <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {row.note}
            </p>
          )}
          {row.case_state && <p>兽医待办 · {states[row.case_state]}</p>}
          <CarePhoto id={row.photo_id} />
        </details>
      )}
    </>
  );
}
