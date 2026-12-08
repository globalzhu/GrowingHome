import React, { useState } from "react";
import { Result, stamp, useRead } from "./SupportCommon";
import {
  actions,
  stages,
  directions,
  percentage,
  ruleFor,
  grades,
  modes,
  states,
  type Action,
  type Animal,
  type Event,
  type FarmProps,
  type Mode,
  type Snapshot,
} from "./FarmData";
import { FarmForm } from "./FarmForms";
import { BatchGrades, SpeciesRule } from "./FarmStages";
import { FarmPassport } from "./FarmPassport";
import { FarmReport } from "./FarmReport";
import "./support.css";
import "./farm.css";

const readings: Record<string, string> = {
  temperature_c: "温度（℃）",
  humidity_percent: "湿度（%）",
  remaining_g: "剩余（克）",
  capacity_g: "容量（克）",
  leak: "漏水",
  low_water: "低水位",
  interlock: "联锁",
  stream_online: "视频在线",
};
const actors: Record<string, string> = {
  keeper: "饲养员",
  vet: "兽医",
  admin: "管理员",
  finance: "财务",
};
function Timeline({
  animal: a,
  correct,
}: {
  animal: Animal;
  correct?: (e: Event) => void;
}) {
  return (
    <details>
      <summary>个体档案与记录 · {a.events.length} 条</summary>
      <div className="stack">
        <div className="stack tight">
          <strong>建档 · {stamp(a.started_ms)}</strong>
          {a.source && <p>来源 · {a.source}</p>}
          <small>个体编号 {a.id}</small>
          {a.ended_ms != null && (
            <p>
              实际离场 {stamp(a.ended_ms)} · 系统登记 {stamp(a.departed_ms)}
            </p>
          )}
        </div>
        {a.events.map((e: Event) => (
          <div
            className="stack tight rule farm-events"
            id={"record-" + e.id}
            key={e.id}
          >
            <div className="farm-grade-trace">
              <span
                className={
                  "pill " + (e.classification === "ai" ? "ai" : "neutral")
                }
              >
                {e.classification === "ai" ? "AI 建议" : "人工记录"}
              </span>
              <span>{stages[e.stage]}</span>
              {e.superseded_by && <span className="pill neutral">已更正</span>}
              {e.id === a.grade_event_id && (
                <span className="pill">本阶段最新人工评级</span>
              )}
            </div>
            <strong>
              {actions[e.kind]}
              {e.weight_g != null && " · " + e.weight_g + " 克"}
              {e.carapace_mm != null && " · 背甲长 " + e.carapace_mm + " 毫米"}
              {e.scale_mm != null && " · 影像标尺 " + e.scale_mm + " 毫米"}
              {e.grade && " · " + grades[e.grade]}
              {e.disposition && " · " + directions[e.disposition]}
            </strong>
            <small>
              {stamp(e.at_ms)} · {e.source}
            </small>
            <p>{e.note}</p>
            {e.kind === "grade" && (
              <small>评级标准 v{e.standard_version}</small>
            )}
            {e.model_version && <small>模型版本 · {e.model_version}</small>}
            {e.evidence_ref && <small>影像或材料编号 · {e.evidence_ref}</small>}
            <small>记录号 {e.id}</small>
            {e.corrects && (
              <a href={"#record-" + e.corrects}>查看原记录 · {e.corrects}</a>
            )}
            {e.superseded_by && (
              <a href={"#record-" + e.superseded_by}>
                查看更正记录 · {e.superseded_by}
              </a>
            )}
            {e.habitat_id && <small>小屋 {e.habitat_id}</small>}
            {e.device_id && (
              <>
                <small>
                  网关 {e.gateway_id} · 设备 {e.device_id} · 采集于{" "}
                  {stamp(e.observed_ms)}
                </small>
                <div className="flow">
                  {Object.entries(e.readings ?? {}).map(([key, v]) => (
                    <span key={key} className="pill neutral">
                      {readings[key] ?? key}{" "}
                      {typeof v === "boolean" ? (v ? "是" : "否") : v}
                    </span>
                  ))}
                </div>
              </>
            )}
            <small>
              登记于{" "}
              {new Date(e.recorded_ms)
                .toISOString()
                .replace("T", " ")
                .replace("Z", " UTC")}{" "}
              · {actors[e.actor] ?? e.actor}
            </small>
            {correct &&
              !e.superseded_by &&
              ["grade", "growth", "observation"].includes(e.kind) && (
                <button onClick={() => correct(e)}>更正记录</button>
              )}
          </div>
        ))}
      </div>
    </details>
  );
}
type Editor = { action: Action; animal?: Animal; previous?: Event };
export function FarmDesk(desk: FarmProps) {
  const [mode, set] = useState<Mode>(
    desk.selectedId?.startsWith("real:") ? "real" : "simulation",
  );
  return (
    <div className="support stack farm-root">
      <div className="flow between farm-mode">
        <div className="flow" role="group" aria-label="数据环境">
          {(Object.keys(modes) as Mode[]).map((m) => (
            <button key={m} aria-pressed={mode === m} onClick={() => set(m)}>
              {modes[m]}
            </button>
          ))}
        </div>
        <small>
          {mode === "simulation"
            ? "本地演练，不计入真实经营。"
            : "仅登记有凭据的实际经营资料。"}
        </small>
      </div>
      <Register key={mode} desk={desk} mode={mode} />
    </div>
  );
}
function Register({ desk, mode }: { desk: FarmProps; mode: Mode }) {
  const source = useRead(desk, "farmingDesk", { mode });
  const data = source.data as Snapshot | undefined;
  const [selected, select] = useState(""),
    [notice, tell] = useState(""),
    [editor, edit] = useState<Editor>(),
    [query, search] = useState(""),
    [stage, filter] = useState(""),
    [phase, byPhase] = useState(""),
    [direction, byDirection] = useState(""),
    [report, show] = useState(desk.role === "finance" && !desk.selectedId),
    [focus, scope] = useState("");
  const admin = desk.role === "admin",
    business = admin || desk.role === "finance",
    observer = desk.role !== "finance";
  const target = desk.selectedId
    ? data?.animals.find(
        (a) =>
          a.pet === desk.selectedId || mode + ":" + a.id === desk.selectedId,
      )
    : undefined;
  const batch =
    data?.batches.find((b) => b.id === (selected || target?.batch_id)) ??
    data?.batches[0];
  const rows = data?.animals.filter((a) => a.batch_id === batch?.id) ?? [];
  const rule = batch && data ? ruleFor(data, batch.species) : null;
  const visible = rows
    .filter(
      (a) =>
        (!stage || stage === a.state) &&
        (!phase || phase === a.stage) &&
        (!direction || (a.state === "active" && direction === a.disposition)) &&
        a.tag.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => Number(b.id === target?.id) - Number(a.id === target?.id));
  const pets = new Map(data?.pets.map((p) => [p.id, p]));
  function change(id: string) {
    select(id);
    scope("");
    search("");
    filter("");
    byPhase("");
    byDirection("");
    tell("");
  }
  function start(action: Action, animal?: Animal, previous?: Event) {
    tell("");
    edit({ action, animal, previous });
  }
  function done(id: string) {
    if (!editor) return;
    if (editor.action === "batch") {
      change(id);
      show(false);
    }
    if (editor.action === "animal") {
      search("");
      filter("");
      byPhase("");
      byDirection("");
      show(false);
    }
    tell((editor.previous ? "更正记录" : actions[editor.action]) + "已保存");
    edit(undefined);
    source.again();
  }
  return (
    <Result source={source}>
      {data && (
        <>
          {notice && (
            <p className="note" role="status">
              {notice}
            </p>
          )}
          {!batch ? (
            <section className="stack farm-empty">
              <h2>
                {mode === "simulation" ? "暂无模拟批次" : "暂无真实经营批次"}
              </h2>
              <p>
                {admin
                  ? "先填写物种和来源，再按个体登记成长、费用及离场记录。"
                  : "管理员完成批次建档后，记录会显示在这里。"}
              </p>
              {admin && (
                <button className="major" onClick={() => start("batch")}>
                  新建批次
                </button>
              )}
            </section>
          ) : (
            <>
              <div className="farm-banner">
                <div className="stack tight">
                  <div className="flow">
                    <span>{modes[mode]}</span>
                    <span>{batch.species} · 当前批次</span>
                  </div>
                  <h2>{batch.name}</h2>
                  <small>建档于 {stamp(batch.started_ms)}</small>
                </div>
                {business && batch.overview ? (
                  <dl className="farm-main-kpis" aria-label="批次核心指标">
                    <div>
                      <dt>精品率</dt>
                      <dd>
                        {percentage(
                          batch.overview.premium,
                          batch.overview.graded,
                        )}
                      </dd>
                      <small>
                        精品 / 已评 · {batch.overview.premium} /{" "}
                        {batch.overview.graded}
                      </small>
                    </div>
                    <div>
                      <dt>入批精品产出率</dt>
                      <dd>
                        {percentage(
                          batch.overview.premium_yield_count,
                          batch.overview.count,
                        )}
                      </dd>
                      <small>
                        精品 / 入批 · {batch.overview.premium_yield_count} /{" "}
                        {batch.overview.count}
                      </small>
                    </div>
                    <div>
                      <dt>未评</dt>
                      <dd>{batch.overview.ungraded}</dd>
                      <small>评级标准 v{batch.overview.standard_version}</small>
                    </div>
                    <div>
                      <dt>在养</dt>
                      <dd>{rows.filter((a) => a.state === "active").length}</dd>
                      <small>早售 {batch.overview.early_sold} 只</small>
                    </div>
                  </dl>
                ) : (
                  <dl>
                    <div>
                      <dt>在养</dt>
                      <dd>{rows.length}</dd>
                    </div>
                    <div>
                      <dt>本阶段已评</dt>
                      <dd>{rows.filter((a) => a.grade).length}</dd>
                    </div>
                  </dl>
                )}
              </div>
              {business && batch.overview && (
                <BatchGrades overview={batch.overview} />
              )}
              <div className="flow between farm-tools">
                <label className="stretch">
                  <span>选择批次</span>
                  <select
                    value={batch.id}
                    onChange={(e) => change(e.target.value)}
                  >
                    {data.batches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} · {b.species}
                      </option>
                    ))}
                  </select>
                </label>
                {admin && (
                  <div className="flow">
                    <button onClick={() => start("batch")}>新建批次</button>
                    {batch.brood ? (
                      <small>
                        自繁批次已按出生记录锁定，新增子代请另建繁殖批次。
                      </small>
                    ) : (
                      <button onClick={() => start("animal")}>登记个体</button>
                    )}
                    {rows.length > 0 && (
                      <button className="major" onClick={() => start("cost")}>
                        记录成本
                      </button>
                    )}
                  </div>
                )}
              </div>
              {batch.source && <small>批次来源 · {batch.source}</small>}
              {rule && (
                <SpeciesRule
                  desk={desk}
                  mode={mode}
                  rule={rule}
                  key={batch.id}
                  updated={() => {
                    tell("物种规则已保存");
                    source.again();
                  }}
                />
              )}
              {business && rows.length > 0 && (
                <div
                  className="flow farm-switch"
                  role="group"
                  aria-label="经营视图"
                >
                  <button aria-pressed={!report} onClick={() => show(false)}>
                    个体档案
                  </button>
                  <button
                    aria-pressed={report}
                    onClick={() => {
                      scope("");
                      show(true);
                    }}
                  >
                    经营报表
                  </button>
                </div>
              )}
              {!rows.length ? (
                <section className="stack">
                  <h2>{business ? "批次中还没有个体" : "没有在养个体"}</h2>
                  <p>
                    {admin
                      ? "登记个体后即可录入成长和成本。"
                      : "请核对批次或联系管理员登记个体。"}
                  </p>
                </section>
              ) : report && business ? (
                <FarmReport
                  desk={desk}
                  key={batch.id}
                  id={batch.id}
                  focus={focus}
                  choose={scope}
                />
              ) : (
                <>
                  <div className="flow farm-search">
                    <label className="stretch">
                      <input
                        type="search"
                        aria-label="搜索个体标记"
                        placeholder="搜索个体标记"
                        value={query}
                        onChange={(e) => search(e.target.value)}
                      />
                    </label>
                    <label>
                      <select
                        aria-label="成长阶段"
                        value={phase}
                        onChange={(e) => byPhase(e.target.value)}
                      >
                        <option value="">全部阶段</option>
                        {Object.entries(stages).map(([id, name]) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {business && (
                      <label>
                        <select
                          aria-label="经营去向"
                          value={direction}
                          onChange={(e) => {
                            byDirection(e.target.value);
                            filter("");
                          }}
                        >
                          <option value="">全部去向</option>
                          {Object.entries(directions).map(([id, name]) => (
                            <option key={id} value={id}>
                              {name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {business && (
                      <label>
                        <select
                          aria-label="在养状态"
                          value={stage}
                          onChange={(e) => {
                            filter(e.target.value);
                            byDirection("");
                          }}
                        >
                          <option value="">全部状态</option>
                          {Object.entries(states).map(([id, name]) => (
                            <option key={id} value={id}>
                              {name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  {!visible.length && (
                    <p className="empty">未找到匹配的个体，请更换搜索条件。</p>
                  )}
                  <div className="farm-list">
                    {visible.map((a) => {
                      const pet = a.pet ? pets.get(a.pet) : undefined;
                      const gradeVersion = a.events.find(
                        (e) => e.id === a.grade_event_id,
                      )?.standard_version;
                      const needsReview =
                        !!a.grade &&
                        rule &&
                        gradeVersion !== rule.standard_version;
                      return (
                        <article
                          key={a.id}
                          aria-label={a.tag}
                          className="pane stack"
                        >
                          <div className="flow between">
                            <h3>{a.tag}</h3>
                            <span
                              className={
                                "pill " +
                                (a.state === "active" ? "" : "neutral")
                              }
                            >
                              {states[a.state]}
                            </span>
                          </div>
                          <div className="stack tight">
                            <p className="farm-identity">
                              {stages[a.stage]} ·{" "}
                              {a.grade ? grades[a.grade] : "本阶段未评"}
                              {a.state === "active" &&
                                a.disposition &&
                                " · " + directions[a.disposition]}
                            </p>
                            {a.id === target?.id && (
                              <span className="pill">当前定位</span>
                            )}
                            {a.grade && (
                              <small>
                                人工评级 v{gradeVersion} · {stamp(a.graded_ms)}
                              </small>
                            )}
                            {needsReview && a.state === "active" && (
                              <small>
                                按旧标准评定。调整经营去向或成交前，须按 v
                                {rule.standard_version} 重新评级。
                              </small>
                            )}
                            {a.state === "active" &&
                              a.disposition === "breeding" && (
                                <small>
                                  保留在养，继续记账。转待售前须先解除留种。
                                </small>
                              )}
                            {pet ? (
                              <small>
                                {pet.name} · 小屋 {pet.habitat} ·{" "}
                                {pet.devices.length} 台设备
                              </small>
                            ) : (
                              <small>
                                {a.pet ? "关联住户 " + a.pet : "未关联住户"}
                              </small>
                            )}
                          </div>
                          {observer && a.state === "active" && (
                            <div className="flow">
                              <button
                                className="major"
                                onClick={() => start("observation", a)}
                              >
                                记录观察
                              </button>
                              <button onClick={() => start("growth", a)}>
                                记录成长
                              </button>
                              {rule?.stages.some(
                                (id) =>
                                  Object.keys(stages).indexOf(id) >
                                  Object.keys(stages).indexOf(a.stage),
                              ) && (
                                <button onClick={() => start("stage", a)}>
                                  更新阶段
                                </button>
                              )}
                              <button onClick={() => start("grade", a)}>
                                阶段评级
                              </button>
                              {pet && (
                                <button
                                  onClick={() => desk.go("养护观测", pet.id)}
                                >
                                  查看养护观测
                                </button>
                              )}
                            </div>
                          )}
                          {observer && (
                            <button
                              className="flat"
                              onClick={() =>
                                desk.go("成长追溯", mode + ":" + a.id)
                              }
                            >
                              追溯照护记录
                            </button>
                          )}
                          <Timeline
                            animal={a}
                            correct={
                              observer ? (e) => start(e.kind, a, e) : undefined
                            }
                          />
                          {["vet", "admin"].includes(desk.role) && (
                            <FarmPassport desk={desk} animalId={a.id} />
                          )}
                          {["admin", "finance", "vet"].includes(desk.role) &&
                            (a.disposition === "breeding" ||
                              (desk.role === "vet" && a.stage === "adult")) && (
                              <button
                                onClick={() =>
                                  desk.go("种源与繁殖", mode + ":" + a.id)
                                }
                              >
                                查看种源与繁殖
                              </button>
                            )}
                          {business && (
                            <div className="flow rule">
                              <button
                                onClick={() => {
                                  scope(a.id);
                                  show(true);
                                  window.scrollTo(0, 0);
                                }}
                              >
                                个体核算
                              </button>
                              {admin && a.state === "active" && (
                                <>
                                  <button
                                    onClick={() => start("disposition", a)}
                                  >
                                    调整去向
                                  </button>
                                  {a.grade &&
                                    !needsReview &&
                                    a.disposition === "for_sale" &&
                                    rule?.sale_stages.includes(a.stage) && (
                                      <button onClick={() => start("sale", a)}>
                                        登记成交
                                      </button>
                                    )}
                                  <button
                                    className="flat farm-loss"
                                    onClick={() => start("loss", a)}
                                  >
                                    登记死亡
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                  {admin && (
                    <small>
                      销售须符合物种规则、当前阶段人工评级和待售审核。只有登记成交才计收入。留种和保留精品均继续在养。
                    </small>
                  )}
                </>
              )}
            </>
          )}
          {editor && (
            <FarmForm
              desk={desk}
              data={data}
              batch={batch}
              {...editor}
              close={() => edit(undefined)}
              done={done}
            />
          )}
        </>
      )}
    </Result>
  );
}
