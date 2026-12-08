import React, { useState } from "react";
import { type Row, Modal } from "./SupportCommon";
import { species, useChange } from "./ResidentCommon";
import {
  type DialogProps,
  type FeedData,
  Breakdown,
  Code,
  codeOK,
  errors,
  grantFor,
  historical,
  preparations,
  sortMeals,
} from "./FeedingCommon";

type VetForm = DialogProps & { pet: Row; data: FeedData };
const dayAfter = (date: string, days: number) =>
  new Date(Date.parse(date + "T00:00:00Z") + days * 86400000)
    .toISOString()
    .slice(0, 10);
export const timeline = (data: FeedData, id: string) =>
  data.bindings
    .filter((b) => b.pet === id)
    .sort((a, b) => b.effective_day.localeCompare(a.effective_day));
export function limits(data: FeedData, pet: Row) {
  const last = timeline(data, pet.id)[0]?.effective_day;
  return {
    start: last
      ? [dayAfter(last, 1), data.earliest_day].sort()[1]
      : data.earliest_day,
    end: dayAfter(data.today, 90),
  };
}
export function missing(data: FeedData, pet: Row, template: Row) {
  const products = [
    ...new Set<string>(template.meals.map((x: Row) => x.product_id)),
  ];
  return products.flatMap((id) => {
    const p = data.products.find((x) => x.id === id);
    return !p?.listed || p.kind !== "meal" || p.species !== pet.species
      ? [{ name: p?.name ?? id, why: "不可排期" }]
      : grantFor(data, pet.id, id)?.allowed
        ? []
        : [{ name: p.name, why: "未授权" }];
  });
}
export function Permission({
  desk,
  data,
  pet,
  product: p,
  close,
  done,
}: VetForm & { product: Row }) {
  const grant = grantFor(data, pet.id, p.id),
    revoking = !!grant?.allowed;
  const [checked, confirm] = useState(false);
  const { save, feedback } = useChange(
    desk,
    () =>
      done(
        pet.name + " · " + p.name + (revoking ? " 已撤销授权。" : " 已授权。"),
      ),
    errors,
  );
  return (
    <Modal
      title={revoking ? "撤销饲料授权" : "授权饲料"}
      close={close}
      busy={desk.busy}
    >
      <h3>
        {pet.name} · {p.name}
      </h3>
      <small>
        {species(p.species)} · 编号 {p.id}
      </small>
      {revoking ? (
        <p className="note bad">
          撤销后，这只住户将无法继续使用该饲料。请核对已排餐次和离线计划，及时安排替代饲料。
        </p>
      ) : (
        <p className="note">
          仅为 {pet.name}{" "}
          授权。请核对个体饮食限制、过敏情况和处方要求。实际执行仍取决于餐表、福利策略和小屋状态。
        </p>
      )}
      <label className="tick">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => confirm(e.target.checked)}
        />
        已核对住户、饲料和影响
      </label>
      {feedback}
      <button
        className={revoking ? "danger" : "major"}
        disabled={
          !checked ||
          desk.busy ||
          p.kind !== "meal" ||
          (!revoking && p.species !== pet.species)
        }
        onClick={() =>
          save(
            "authorizeFeedProduct",
            {
              product_id: p.id,
              version: grant?.version ?? 0,
              allowed: !revoking,
            },
            pet.id,
            true,
          )
        }
      >
        {revoking ? "确认撤销" : "确认授权"}
      </button>
    </Modal>
  );
}
export function Bind({
  desk,
  data,
  pet,
  template: r,
  close,
  done,
}: VetForm & { template: Row }) {
  const { start, end } = limits(data, pet);
  const [chosen, pick] = useState(start),
    [checked, check] = useState(false);
  const { save, feedback } = useChange(
    desk,
    () => done(pet.name + " 已安排「" + r.name + "」，" + chosen + " 起生效。"),
    errors,
  );
  const valid =
    !historical(r) &&
    r.species === pet.species &&
    chosen >= start &&
    chosen <= end &&
    checked &&
    !missing(data, pet, r).length;
  return (
    <Modal title="安排餐表" close={close} busy={desk.busy}>
      <h3>
        {pet.name} · {r.name}
      </h3>
      <Breakdown template={r} data={data} />
      <label>
        生效日（UTC）
        <input
          type="date"
          required
          min={start}
          max={end}
          value={chosen}
          onChange={(e) => {
            pick(e.target.value);
            check(false);
          }}
        />
      </label>
      <small>
        可选 {start} 至 {end}。从生效日起每日使用此模板，直至下一份餐表生效。
      </small>
      <p className="note attn">
        不能覆盖已有执行记录、人工备餐和离线日程。若有冲突，请选择更晚的日期。
      </p>
      <label className="tick">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => check(e.target.checked)}
        />
        已核对住户、时间与整餐克数
      </label>
      {feedback}
      <button
        className="major"
        disabled={desk.busy || !valid}
        onClick={() =>
          save(
            "bindMealTemplate",
            { template_id: r.id, effective_day: chosen },
            pet.id,
            true,
          )
        }
      >
        确认安排
      </button>
    </Modal>
  );
}

const integer = (v: unknown, max: number) =>
  Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= max;
export function TemplateEditor({
  desk,
  data,
  pet,
  copy,
  close,
  done,
}: VetForm & { copy?: Row }) {
  const food = data.products.filter(
    (p) => p.kind === "meal" && p.listed && p.species === pet.species,
  );
  const meal = () => ({
    time: "",
    product_id: food.length === 1 ? food[0].id : "",
    grams: "",
    preparation: "automatic",
  });
  const [auto] = useState(() => "plan-" + crypto.randomUUID().slice(0, 12));
  const [name, rename] = useState<string>(""),
    [code, set] = useState(""),
    [meals, put] = useState<Row[]>(() =>
      copy
        ? copy.meals.map(({ time, product_id, grams, preparation }: Row) => ({
            time,
            product_id,
            grams,
            preparation: preparation ?? "automatic",
          }))
        : [meal()],
    );
  const id = code || auto;
  const { save, feedback } = useChange(
    desk,
    () =>
      done("已创建模板「" + name.trim() + "」。请在核对授权后安排生效日。", id),
    errors,
  );
  const repeatTime =
    new Set(meals.map((x) => x.time).filter(Boolean)).size !==
    meals.filter((x) => x.time).length;
  const ok =
    (!copy || !historical(copy)) &&
    codeOK(code) &&
    name.trim() &&
    !repeatTime &&
    meals.length >= 1 &&
    meals.length <= 6 &&
    meals.every(
      (m) =>
        food.some((p) => p.id === m.product_id) &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(m.time) &&
        integer(m.grams, 200) &&
        Object.hasOwn(preparations, m.preparation),
    );
  const total = meals.reduce((n, r) => n + Number(r.grams), 0);
  function line(r: Row, i: number) {
    const title = "第 " + (i + 1) + " 餐";
    function update(k: string, value: string) {
      put(meals.map((x, j) => (i === j ? { ...x, [k]: value } : x)));
    }
    return (
      <div
        className="panel-part stack feed-entry"
        key={title}
        role="group"
        aria-label={title}
      >
        <div className="flow between">
          <strong>{title}</strong>
          {meals.length > 1 && (
            <button
              type="button"
              className="flat"
              onClick={() => put(meals.filter((_, j) => j !== i))}
            >
              移除
            </button>
          )}
        </div>
        <label>
          饲料
          <select
            required
            value={food.some((p) => p.id === r.product_id) ? r.product_id : ""}
            onChange={(e) => update("product_id", e.target.value)}
          >
            <option value="">请选择可供排期的饲料</option>
            {food.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.id}
              </option>
            ))}
          </select>
        </label>
        <div className="feed-pair">
          <label>
            用餐时间（UTC）
            <input
              type="time"
              value={r.time}
              step={60}
              required
              onChange={(e) => update("time", e.target.value)}
            />
          </label>
          <label>
            备餐方式
            <select
              value={r.preparation ?? "automatic"}
              onChange={(e) => update("preparation", e.target.value)}
            >
              {Object.entries(preparations).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          整餐克数
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={200}
            step={1}
            required
            value={r.grams}
            onChange={(e) => update("grams", e.target.value)}
          />
        </label>
      </div>
    );
  }
  return (
    <Modal
      title={copy ? "复制为新模板" : "新增餐表模板"}
      close={close}
      busy={desk.busy}
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ok) return;
          save(
            "saveMealTemplate",
            {
              name: name.trim(),
              species: pet.species,
              meals: sortMeals(meals).map((x) => ({
                product_id: x.product_id,
                time: x.time,
                grams: Number(x.grams),
                preparation: x.preparation ?? "automatic",
              })),
              snacks: [],
            },
            id,
            true,
          );
        }}
      >
        <p className="note">
          适用于{species(pet.species)}
          。创建后模板不能修改，可复制后另存。保存模板不会自动分配给任何住户。
        </p>
        <label>
          模板名称
          <input
            type="text"
            required
            maxLength={80}
            value={name}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
        <Code code={code} set={set} generated={auto} />
        <h3>正餐安排 · UTC</h3>
        <small>
          每天 1 至 6 餐，每餐 1 至 200 克。请按住户的实际饮食需求设置。
        </small>
        {meals.map(line)}
        {repeatTime && <p role="alert">每餐时间不能重复。</p>}
        {meals.length < 6 && (
          <button type="button" onClick={() => put([...meals, meal()])}>
            添加一餐
          </button>
        )}
        <p className="note">
          每日正餐 {meals.length} 餐 · 合计 {total} 克
        </p>
        {feedback}
        <button className="major" disabled={desk.busy || !ok}>
          保存模板
        </button>
      </form>
    </Modal>
  );
}
