import React, { useState } from "react";
import { Modal } from "./SupportCommon";
import { useChange } from "./ResidentCommon";
import {
  stages,
  directions,
  modes,
  percentage,
  type Overview,
  type FarmProps,
  type FarmRule,
  type Mode,
  type Stage,
} from "./FarmData";
import "./FarmStages.css";

const ordered = Object.keys(stages) as Stage[];
export function BatchGrades({ overview: s }: { overview: Overview }) {
  return (
    <div className="farm-gradeboard stack tight" aria-label="批次评级与去向">
      <div className="farm-outcomes">
        {(
          Object.entries({ ...directions, sold: "已售", lost: "死亡" }) as [
            keyof Overview["dispositions"],
            string,
          ][]
        ).map(([id, title]) => (
          <div key={id}>
            <span>{title}</span>
            <strong>{s.dispositions[id]}</strong>
          </div>
        ))}
      </div>
      <details>
        <summary>分阶段精品率与统计口径</summary>
        <div
          className="farm-stage-table"
          role="table"
          aria-label="分阶段精品率"
        >
          <div role="row">
            {["阶段", "到达", "精品 / 已评", "精品率", "未评"].map((x) => (
              <strong role="columnheader" key={x}>
                {x}
              </strong>
            ))}
          </div>
          {ordered.map((id) => {
            const r = s.stages.find((v) => v.stage === id) ?? {
              count: 0,
              graded: 0,
              premium: 0,
              ungraded: 0,
              sold: 0,
              early_sold: 0,
              lost: 0,
              breeding: 0,
            };
            return (
              <div role="row" key={id} data-stage={id}>
                <span role="rowheader">{stages[id]}</span>
                <span role="cell">{r.count}</span>
                <span role="cell">
                  {r.premium} / {r.graded}
                </span>
                <strong role="cell">{percentage(r.premium, r.graded)}</strong>
                <span role="cell">{r.ungraded}</span>
                <small className="stage-detail" role="cell">
                  <span>
                    入批产出率 {percentage(r.premium, s.count)}（{r.premium} /{" "}
                    {s.count}）
                  </span>
                  <span>
                    已售 {r.sold}（早售 {r.early_sold}）
                  </span>
                  <span>死亡 {r.lost}</span>
                  <span>留种 {r.breeding}</span>
                </small>
              </div>
            );
          })}
        </div>
        <p>
          按标准 v{s.standard_version}
          ，批次取每只最近一次有效人工评级。每个阶段内同一个体只计一次，各阶段数量不能相加。AI
          建议、更正前的旧结论均不计入。
        </p>
        <small>
          已售、死亡和留种仍保留原阶段记录。各阶段精品产出率均以全部入批个体为分母，未评数单列。没有已评个体时，精品率显示为
          —。
        </small>
      </details>
    </div>
  );
}

export function SpeciesRule({
  desk,
  mode,
  rule,
  updated,
}: {
  desk: FarmProps;
  mode: Mode;
  rule: FarmRule;
  updated: () => void;
}) {
  const [open, show] = useState(false);
  return (
    <div className="flow between farm-policy">
      <div>
        <span>{rule.species} · 可售阶段</span>{" "}
        <strong>
          {ordered
            .filter((id) => rule.sale_stages.includes(id))
            .map((id) => stages[id])
            .join("、") || "暂停销售"}
        </strong>
        <small>
          评级标准 v{rule.standard_version} ·{" "}
          {rule.version
            ? "第 " +
              rule.version +
              " 版" +
              (rule.source ? " · " + rule.source : "")
            : "默认规则"}
        </small>
      </div>
      {["admin", "vet"].includes(desk.role) && (
        <button onClick={() => show(true)}>物种销售规则</button>
      )}
      {open && (
        <RuleEditor
          desk={desk}
          mode={mode}
          rule={rule}
          close={() => show(false)}
          done={() => {
            show(false);
            updated();
          }}
        />
      )}
    </div>
  );
}
function RuleEditor({
  desk,
  mode,
  rule,
  close,
  done,
}: {
  desk: FarmProps;
  mode: Mode;
  rule: FarmRule;
  close: () => void;
  done: () => void;
}) {
  const { save, feedback } = useChange(desk, done, {
    FARM_STANDARD_VERSION: "新标准版本不得低于当前版本。",
    FARM_RULE_VERSION: "规则已更新。请关闭窗口并刷新后重新核对。",
    FARM_RULE_STAGES: "请选择有效的成长阶段。",
  });
  const [selected, change] = useState(rule.sale_stages),
    [enabled, enable] = useState(rule.stages);
  return (
    <Modal title="物种销售规则" close={close} busy={desk.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const source = String(fields.get("source") ?? "").trim();
          save(
            "saveFarmRule",
            {
              mode,
              species: rule.species,
              stages: ordered.filter((id) => enabled.includes(id)),
              standard_version: Number(fields.get("standard")),
              sale_stages: ordered.filter((id) => selected.includes(id)),
              version: rule.version,
              source,
            },
            undefined,
            true,
          );
        }}
      >
        <div className="note">
          {modes[mode]} · {rule.species} · 所有同物种批次
        </div>
        <label>
          评级标准版本
          <input
            name="standard"
            required
            type="number"
            min={rule.standard_version}
            max={2147483647}
            defaultValue={rule.standard_version}
          />
        </label>
        <small>
          标准版本只能保持或升高。升级后按新标准统计，可在报表中回看旧版评级。
        </small>
        <fieldset className="farm-targets">
          <legend>适用成长阶段</legend>
          {ordered.map((id) => (
            <label key={id} className="tick">
              <input
                type="checkbox"
                disabled={id === "hatchling"}
                checked={enabled.includes(id)}
                onChange={(e) => {
                  enable(
                    e.target.checked
                      ? [...enabled, id]
                      : enabled.filter((v) => v !== id),
                  );
                  if (!e.target.checked)
                    change(selected.filter((v) => v !== id));
                }}
              />
              {stages[id]}
            </label>
          ))}
        </fieldset>
        <fieldset className="farm-targets">
          <legend>允许销售的阶段</legend>
          {ordered.map((id) => (
            <label key={id} className="tick">
              <input
                type="checkbox"
                disabled={!enabled.includes(id)}
                checked={selected.includes(id)}
                onChange={(e) =>
                  change(
                    e.target.checked
                      ? [...selected, id]
                      : selected.filter((v) => v !== id),
                  )
                }
              />
              {stages[id]}
            </label>
          ))}
        </fieldset>
        <p>
          {selected.length
            ? "个体仍须在当前阶段完成人工评级，再由管理员转入待售。"
            : "未勾选任何阶段，将暂停该物种销售。"}
        </p>
        <label>
          记录来源
          <input
            required
            name="source"
            maxLength={160}
            placeholder="审批记录或物种规则编号"
          />
        </label>
        <label className="tick">
          <input type="checkbox" required />
          已核对适用物种及所有关联批次
        </label>
        {feedback}
        <button className="major" type="submit" disabled={desk.busy}>
          保存记录
        </button>
      </form>
    </Modal>
  );
}
