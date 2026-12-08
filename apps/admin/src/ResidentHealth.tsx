import React, { useState } from "react";
import {
  Modal,
  Result,
  stamp,
  useRead,
  type Desk,
  type Row,
} from "./SupportCommon";
import { instant, parseUTC, useChange } from "./ResidentCommon";
const kinds: Record<string, string> = {
  weight: "体重",
  vaccine: "疫苗",
  deworming: "驱虫",
  visit: "就诊",
  medication: "用药",
};
const sources: Record<string, string> = {
  vet: "兽医记录",
  checkup: "排期体检",
  milestone: "历史称重",
};
const actors: Record<string, string> = {
  vet: "兽医",
  admin: "管理员",
  keeper: "饲养员",
  system: "系统",
  operations: "运营",
};
const summaries: Record<string, string> = {
  recorded: "已记录",
  completed: "已完成",
  follow_up: "需跟进",
};
type Mode = "new" | "edit" | "withdraw" | "history";
function Entry({ row: r }: { row: Row }) {
  return (
    <>
      <div className="flow between">
        <h3>
          {kinds[r.kind]}
          {r.grams != null ? " · " + r.grams + " 克" : ""}
        </h3>
        <span
          className={
            "pill " +
            (r.state === "withdrawn"
              ? "bad"
              : r.public_summary
                ? ""
                : "neutral")
          }
        >
          {r.state === "withdrawn"
            ? "已撤回"
            : r.visibility === "members"
              ? "会员可见"
              : r.public_summary
                ? "公开 · " + summaries[r.public_summary]
                : "仅内部"}
        </span>
      </div>
      <small>
        {stamp(r.at_ms)} · {sources[r.source] ?? "历史记录"} · 第 {r.version} 版
      </small>
      <p className="copy">{r.note || "未填写内部记录"}</p>
      {r.reason && <p className="copy note">变更原因 · {r.reason}</p>}
      <small className="tiny">
        {actors[r.recorded_by] ?? "工作人员"}于 {stamp(r.recorded_ms)} 登记
      </small>
    </>
  );
}
function History({
  desk,
  id,
  close,
}: {
  desk: Desk;
  id: string;
  close: () => void;
}) {
  const data = useRead(desk, "vetHistory", {}, id);
  return (
    <Modal title="版本记录" busy={desk.busy} close={close}>
      <Result source={data}>
        {data.data?.items.map((r: Row) => (
          <article key={r.version} className="stack tight panel-part">
            <Entry row={r} />
          </article>
        ))}
      </Result>
    </Modal>
  );
}
function Editor({
  desk,
  resident,
  mode,
  row: r,
  now,
  close,
  done,
}: {
  desk: Desk;
  resident: Row;
  mode: Mode;
  row?: Row;
  now: number;
  close: () => void;
  done: () => void;
}) {
  const withdrawal = mode === "withdraw";
  const [kind, select] = useState<string>(r?.kind ?? "weight"),
    [time, at] = useState(instant(r?.at_ms ?? now)),
    [grams, weigh] = useState(String(r?.grams ?? "")),
    [note, write] = useState<string>(r?.note ?? ""),
    [summary, publish] = useState<string>(r?.public_summary ?? ""),
    [reason, explain] = useState(""),
    [confirmed, confirm] = useState(false);
  const { save, feedback } = useChange(desk, done);
  // Preserve original millisecond timestamps when only the note or visibility changes.
  const ms = r && time === instant(r.at_ms) ? Number(r.at_ms) : parseUTC(time);
  const weight = Number(grams);
  const ok =
    (!r || reason.trim()) &&
    (withdrawal
      ? confirmed
      : note.trim() &&
        Number.isFinite(ms) &&
        ms <= now &&
        (kind !== "weight" ||
          (weight > 0 && weight <= 1000000 && Number.isInteger(weight))));
  return (
    <Modal
      title={withdrawal ? "撤回健康记录" : r ? "更正健康记录" : "新增健康记录"}
      close={close}
      busy={desk.busy}
    >
      <div className="flow between">
        <h3>{resident.name}</h3>
        {r && (
          <small>
            {kinds[r.kind]} · 第 {r.version} 版
          </small>
        )}
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ok) return;
          if (withdrawal && r) {
            save(
              "withdrawVetRecord",
              { version: r.version, reason: reason.trim() },
              r.id,
              true,
            );
            return;
          }
          save(
            "saveVetRecord",
            {
              kind,
              at_ms: ms,
              ...(kind === "weight" ? { grams: weight } : {}),
              note: note.trim(),
              public_summary: summary || null,
              ...(r
                ? { record_id: r.id, version: r.version, reason: reason.trim() }
                : {}),
            },
            resident.id,
            true,
          );
        }}
      >
        {withdrawal && r ? (
          <>
            <p className="note bad">
              撤回后这条记录将失效，并从公开档案中移除。仅需停止公开时，请更正为「仅内部」。
            </p>
            <small>
              {stamp(r.at_ms)} ·{" "}
              {r.grams != null ? r.grams + " 克" : kinds[r.kind]}
            </small>
          </>
        ) : (
          <>
            {!r && (
              <label>
                记录类型
                <select value={kind} onChange={(e) => select(e.target.value)}>
                  {Object.entries(kinds).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              发生时间（UTC）
              <input
                required
                type="datetime-local"
                value={time}
                max={instant(now)}
                onChange={(e) => at(e.target.value)}
              />
            </label>
            {kind === "weight" && (
              <label>
                体重（克）
                <input
                  required
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1000000}
                  value={grams}
                  onChange={(e) => weigh(e.target.value)}
                />
              </label>
            )}
            <label>
              内部记录
              <textarea
                maxLength={1500}
                value={note}
                required
                onChange={(e) => write(e.target.value)}
                placeholder="仅兽医和管理员可见"
              />
            </label>
            {r?.visibility === "members" && (
              <p className="note attn">
                此历史记录目前仅会员可见。保存后，选「仅内部」将停止向会员展示，选择预置摘要将向所有人公开。
              </p>
            )}
            <label>
              公开摘要
              <select value={summary} onChange={(e) => publish(e.target.value)}>
                <option value="">仅内部</option>
                {Object.entries(summaries).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            {summary && (
              <p className="note">
                公开预览 · {time.slice(0, 10)} · {kinds[kind]}
                {kind === "weight" && grams ? " · " + grams + " 克" : ""} ·{" "}
                {summaries[summary]}
              </p>
            )}
          </>
        )}
        {r && (
          <label>
            {withdrawal ? "撤回原因" : "更正原因"}
            <textarea
              required
              maxLength={300}
              value={reason}
              onChange={(e) => explain(e.target.value)}
            />
          </label>
        )}
        {kind === "weight" && (
          <small>
            最新有效体重会用于福利预算。超出目标范围时，零食上限减半并向下取整。
          </small>
        )}
        {withdrawal && (
          <label className="tick">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => confirm(e.target.checked)}
            />
            确认撤回这条记录
          </label>
        )}
        {feedback}
        <button
          className={withdrawal ? "danger" : "major"}
          disabled={desk.busy || !ok}
        >
          {withdrawal ? "撤回记录" : r ? "保存更正" : "保存记录"}
        </button>
      </form>
    </Modal>
  );
}
export function Health({ desk, resident }: { desk: Desk; resident: Row }) {
  const source = useRead(desk, "vetRecords", {}, resident.id);
  const [form, open] = useState<{ mode: Mode; row?: Row }>(),
    [notice, tell] = useState("");
  const close = () => open(undefined);
  return (
    <>
      <div className="flow between">
        <h2>健康记录 · {resident.name}</h2>
        {resident.health !== "departed" && (
          <button
            className="major"
            disabled={!source.data || desk.busy}
            onClick={() => open({ mode: "new" })}
          >
            新增记录
          </button>
        )}
      </div>
      <p className="muted">
        内部记录仅供兽医和管理员查看。对外只展示选择公开的日期、项目、体重与预置摘要。
        {resident.health === "departed" && "已离园住户仅可更正或撤回既有记录。"}
      </p>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source} empty="该住户还没有健康记录。">
        {source.data?.items.map((r: Row) => (
          <article key={r.id} className="stack pane">
            <Entry row={r} />
            <div className="flow rule actions">
              <button onClick={() => open({ mode: "history", row: r })}>
                版本记录
              </button>
              {r.state === "active" && (
                <>
                  <button onClick={() => open({ mode: "edit", row: r })}>
                    更正
                  </button>
                  <button
                    className="flat"
                    onClick={() => open({ mode: "withdraw", row: r })}
                  >
                    撤回
                  </button>
                </>
              )}
            </div>
          </article>
        ))}
      </Result>
      {form &&
        source.data &&
        (form.mode === "history" ? (
          <History desk={desk} id={form.row!.id} close={close} />
        ) : (
          <Editor
            desk={desk}
            mode={form.mode}
            row={form.row}
            resident={resident}
            now={Number(source.data.as_of_ms)}
            close={close}
            done={() => {
              tell(
                form.mode === "withdraw"
                  ? "已撤回记录。"
                  : form.mode === "edit"
                    ? "已保存更正。"
                    : "已保存健康记录。",
              );
              close();
              source.again();
            }}
          />
        ))}
    </>
  );
}
