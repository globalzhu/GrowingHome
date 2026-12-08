import React, { useRef, useState } from "react";
import { Modal, Result, stamp, useRead } from "./SupportCommon";
import {
  directions,
  expenses,
  modes,
  percentage,
  stages,
  yuan,
  type FarmProps,
  type Mode,
} from "./FarmData";
import type { AquaticSnapshot } from "../../../packages/contracts/aquatic";
import "./aquatic.css";

type Tank = AquaticSnapshot["tanks"][number];
type Group = AquaticSnapshot["groups"][number];
const actions = {
  shared: "分摊支出",
  census: "盘点",
  reverse: "冲正末笔",
  tank: "建缸",
  intake: "外购入批",
  move: "拆群或转缸",
  merge: "合群",
  promote: "提为个体",
  grade: "人工评级",
  direction: "调整去向",
  sale: "登记成交",
  loss: "登记损耗",
  brood: "自繁入批",
  cost: "记录成本",
  stage: "更新阶段",
  turtle: "关联龟个体",
};
type Kind = keyof typeof actions;
type Editor = { kind: Kind; tank?: Tank; group?: Group; event?: EventRow };
type Launch = (
  kind: Kind,
  tank?: Tank,
  group?: Group,
  event?: EventRow,
) => void;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 19);
const timestamp = (value: string) => Date.parse(value + "Z");
const fen = (text: string) => {
  const [major, minor = ""] = text.split(".");
  return Number(major) * 100 + Number(minor.padEnd(2, "0"));
};
function Name({ title }: { title: string }) {
  return (
    <label>
      {title}
      <input name="name" maxLength={100} required />
    </label>
  );
}
function Amount({
  title,
  optional = false,
}: {
  title: string;
  optional?: boolean;
}) {
  return (
    <label>
      {title}（元{optional ? "，选填" : ""}）
      <input
        name="amount"
        inputMode="decimal"
        pattern="[0-9]+([.][0-9]{1,2})?"
        maxLength={12}
        required={!optional}
      />
      {optional && <small>未知请留空，仅在凭证明确为零时填 0。</small>}
    </label>
  );
}
function Quantity({
  max,
  title = "数量（尾）",
  allowAll = false,
  keepOne = false,
}: {
  max?: number;
  title?: string;
  allowAll?: boolean;
  keepOne?: boolean;
}) {
  const [raw, set] = useState("");
  return (
    <div className="stack tight">
      <label>
        {title}
        <input
          value={raw}
          onChange={(e) => set(e.target.value)}
          name="quantity"
          type="number"
          min={1}
          max={max == null ? 1000000 : max - (keepOne ? 1 : 0)}
          inputMode="numeric"
          required
        />
      </label>
      {max != null && (
        <div className="flow between">
          <small>
            现有 {max} 尾
            {Number(raw) > 0 && Number(raw) <= max
              ? "，操作后剩余 " + (max - Number(raw)) + " 尾"
              : ""}
          </small>
          {allowAll && (
            <button type="button" onClick={() => set(String(max))}>
              全部转缸
            </button>
          )}
        </div>
      )}
    </div>
  );
}
function Stage({ current }: { current?: string }) {
  return (
    <label>
      成长阶段
      <select required name="stage" defaultValue="">
        <option value="" disabled>
          请选择阶段
        </option>
        {Object.entries(stages).map(([k, label]) => (
          <option
            key={k}
            disabled={
              !!current &&
              Object.keys(stages).indexOf(k) <=
                Object.keys(stages).indexOf(current)
            }
            value={k}
          >
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}
function Facts({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl className="aq-totals">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
function rate(n: number, d: number) {
  return d ? (
    <>
      {percentage(n, d)}{" "}
      <small>
        ({n}/{d})
      </small>
    </>
  ) : (
    <small>暂无数据 (0/0)</small>
  );
}
function payload(kind: Kind, form: HTMLFormElement, editor: Editor) {
  const values = new FormData(form);
  const value = (key: string) => String(values.get(key) ?? "").trim();
  const name = value("name"),
    tank_id = value("tank_id") || editor.tank?.id,
    group_id = editor.group?.id,
    quantity = Number(value("quantity")),
    amount_minor = value("amount") ? fen(value("amount")) : undefined;
  const body = () => {
    switch (kind) {
      case "reverse":
        return { event_id: editor.event?.id };
      case "census":
        return {
          group_id,
          quantity,
          sample_size: Number(value("sample_size")),
          distribution: value("distribution"),
          evidence: value("evidence"),
          reviewed: value("reviewed") === "yes",
        };
      case "shared":
        return {
          category: value("category"),
          basis: value("basis"),
          amount_minor,
          minutes: value("minutes") ? Number(value("minutes")) : undefined,
          method: value("method"),
          shares: values
            .getAll("targets")
            .map(String)
            .map((id) => ({
              group_id: id,
              weight: Number(value("weight:" + id)),
            })),
        };
      case "tank":
        return {
          name,
          animal_kind: value("animal_kind"),
          species: value("species"),
          stage: value("stage"),
          habitat_id: value("habitat_id") || undefined,
        };
      case "intake":
        return { name, tank_id, quantity, amount_minor };
      case "brood":
        return {
          name,
          tank_id,
          quantity,
          amount_minor,
          parents: values.getAll("parents").map(String),
          unknown: value("unknown") || undefined,
        };
      case "move":
        return { group_id, tank_id, quantity };
      case "merge":
        return { group_id, other_id: value("other_id") };
      case "promote":
        return { group_id, tag: value("tag") };
      case "grade":
        return {
          group_id,
          standard: value("standard"),
          assessed: Number(value("assessed")),
          premium: Number(value("premium")),
          sample: value("scope") === "sample",
        };
      case "direction":
        return { group_id, disposition: value("disposition") };
      case "sale":
        return { group_id, quantity, amount_minor };
      case "loss":
        return { group_id, quantity };
      case "cost":
        return {
          group_id,
          category: value("category"),
          basis: value("basis"),
          amount_minor,
          minutes: value("minutes") ? Number(value("minutes")) : undefined,
        };
      case "stage":
        return { tank_id, stage: value("stage") };
      case "turtle":
        return { tank_id, animal_id: value("animal_id") };
    }
  };
  return {
    kind,
    source: value("source"),
    at_ms: value("when") ? timestamp(value("when")) : undefined,
    ...body(),
  };
}

const kinds = { fish: "观赏鱼", turtle: "龟类" };
const display = (g: Group) => g.tag || g.name;
const lotName = (s: AquaticSnapshot, id: string) =>
  s.lots.find((l) => l.id === id)?.name ?? id.slice(0, 8);
const lineage = (s: AquaticSnapshot, g: Group) =>
  g.lot_ids.map((id) => lotName(s, id)).join("、");
const groupLabel = (g: Group) =>
  display(g) + " · " + g.quantity + " 尾 · " + g.id.slice(0, 8);
const active = (s: AquaticSnapshot) => s.groups.filter((g) => g.quantity > 0);

const methods = { fish_days: "尾日", tank_days: "缸日", measured: "实测用量" };
function Shares({ data }: { data: AquaticSnapshot }) {
  const groups = active(data);
  const [method, change] = useState<keyof typeof methods>("fish_days");
  const [chosen, set] = useState<string[]>([]);
  const [days, edit] = useState("");
  const [tank, select] = useState("");
  const visible = groups.filter((g) => !tank || g.tank_id === tank);
  return (
    <>
      <label>
        分摊依据
        <select
          name="method"
          value={method}
          onChange={(e) => {
            change(e.target.value as keyof typeof methods);
            set([]);
            edit("");
          }}
        >
          {Object.entries(methods).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="split">
        <label>
          按缸选择
          <select
            value={tank}
            onChange={(e) => {
              select(e.target.value);
              set([]);
            }}
          >
            <option value="">全部在养鱼群</option>
            {data.tanks
              .filter((t) => t.kind === "fish" && t.quantity > 0)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </select>
        </label>
        {method === "fish_days" && (
          <label>
            同量持续天数（选填）
            <input
              value={days}
              type="number"
              min={1}
              max={1000000}
              inputMode="numeric"
              onChange={(e) => edit(e.target.value)}
            />
          </label>
        )}
      </div>
      <div className="flow between">
        <small>已选 {chosen.length} 组 · 每笔最多 200 组</small>
        <button
          type="button"
          disabled={visible.length > 200}
          onClick={() =>
            set(
              chosen.length === visible.length ? [] : visible.map((g) => g.id),
            )
          }
        >
          {chosen.length === visible.length ? "取消全选" : "选择全部"}
        </button>
      </div>
      <fieldset className="aq-checks">
        <legend>分摊对象与权重</legend>
        {visible.map((g) => (
          <div key={g.id}>
            <label className="tick">
              <input
                name="targets"
                type="checkbox"
                value={g.id}
                checked={chosen.includes(g.id)}
                onChange={(e) =>
                  set(
                    e.target.checked
                      ? [...chosen, g.id]
                      : chosen.filter((id) => id !== g.id),
                  )
                }
              />
              {data.tanks.find((t) => t.id === g.tank_id)?.name} ·{" "}
              {groupLabel(g)}
            </label>
            {chosen.includes(g.id) && (
              <label>
                {display(g)} · {methods[method]}权重
                <input
                  key={days}
                  name={"weight:" + g.id}
                  type="number"
                  required
                  inputMode="numeric"
                  min={1}
                  max={1000000}
                  defaultValue={days ? Number(days) * g.quantity : ""}
                />
              </label>
            )}
          </div>
        ))}
      </fieldset>
      <small>
        使用相同单位的整数权重。仅在每组数量均未变化时，用尾数和天数批量填入。更换缸位或分摊依据会清空选择。
      </small>
    </>
  );
}
function Fields({ data, editor }: { data: AquaticSnapshot; editor: Editor }) {
  const { kind, tank, group: g } = editor;
  const [type, setType] = useState<"fish" | "turtle">("fish");
  const [category, setCategory] = useState("");
  const [scope, assign] = useState("full");
  const [count, assess] = useState("");
  const [parents, choose] = useState<string[]>([]);
  const [direction, setDirection] = useState("");
  const [destination, setDestination] = useState("");
  const groups = active(data);
  if (kind === "tank") {
    return (
      <>
        <Name title="缸名" />
        <div className="aq-pair">
          <label>
            品类
            <select
              name="animal_kind"
              value={type}
              onChange={(e) => setType(e.target.value as typeof type)}
            >
              {Object.entries(kinds).map(([v, name]) => (
                <option key={v} value={v}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <Stage />
        </div>
        <label>
          实际物种
          <input required name="species" maxLength={100} />
          <small>名称须与物种规则和原始档案一致。</small>
        </label>
        <label>
          关联现场小屋（选填）
          <select key={type} name="habitat_id" defaultValue="">
            <option value="">暂不关联</option>
            {data.habitats
              .filter(
                (h) =>
                  h.kind === type &&
                  !data.tanks.some((t) => t.habitat_id === h.id),
              )
              .map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} · {h.id}
                </option>
              ))}
          </select>
        </label>
        <small>建缸只登记位置。设备接入与养护授权另行核对。</small>
      </>
    );
  }
  if (kind === "cost" || kind === "shared")
    return (
      <>
        <div className="aq-pair">
          <label>
            费用类别
            <select
              name="category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              required
            >
              <option value="" disabled>
                请选择
              </option>
              {Object.entries(expenses)
                .filter(
                  ([k]) => kind === "cost" || !["stock", "loss"].includes(k),
                )
                .map(([k, name]) => (
                  <option key={k} value={k}>
                    {name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            记账口径
            <select name="basis" defaultValue="actual">
              <option value="actual">实际发生</option>
              <option value="budget">预算</option>
            </select>
          </label>
        </div>
        <Amount title="本笔金额" />
        {kind === "shared" && <Shares data={data} />}
        {category === "labor" && (
          <label>
            人工分钟
            <input
              name="minutes"
              required
              type="number"
              min={0}
              inputMode="numeric"
            />
          </label>
        )}
        {category === "loss" && (
          <small>只记新增支出，不重复记入死亡个体的既有成本。</small>
        )}
      </>
    );
  if (kind === "reverse")
    return (
      <p className="note attn">
        冲正 {editor.event?.data.source}
        ，保留原凭证和本次操作记录。请在下方填写冲正依据。
      </p>
    );
  if (!tank) return null;
  if (kind === "turtle") {
    const options = data.turtles.filter(
      (a) =>
        a.species === tank.species &&
        a.stage === tank.stage &&
        a.tank_id !== tank.id,
    );
    return (
      <>
        <label>
          选择龟个体
          <select name="animal_id" defaultValue="" required>
            <option value="" disabled>
              请选择已有档案
            </option>
            {options.map((a) => (
              <option key={a.id} value={a.id}>
                {a.tag} ·{" "}
                {data.tanks.find((t) => t.id === a.tank_id)?.name ?? "未关联"} ·{" "}
                {a.id.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <small>
          {!options.length
            ? "没有同物种、同阶段可选档案。请先到龟个体档案建档或核对阶段。"
            : "换缸保留原始身份和历史账目。"}
        </small>
      </>
    );
  }
  if (kind === "stage")
    return (
      <>
        <Stage current={tank.stage} />
        <small>变更影响这缸的在养对象。历史评级保留，新阶段需重新核对。</small>
      </>
    );
  if (kind === "intake" || kind === "brood") {
    const possible = groups.filter(
      (row) => row.species === tank.species && row.disposition === "breeding",
    );
    return (
      <>
        <Name title="来源批名称" />
        <Quantity max={undefined} />
        {kind === "brood" && (
          <>
            {possible.length > 0 && (
              <fieldset className="aq-checks">
                <legend>已知亲本或亲本群</legend>
                {possible.map((p) => (
                  <label className="tick" key={p.id}>
                    <input
                      type="checkbox"
                      name="parents"
                      value={p.id}
                      checked={parents.includes(p.id)}
                      disabled={parents.length >= 8 && !parents.includes(p.id)}
                      onChange={(e) =>
                        choose(
                          e.target.checked
                            ? [...parents, p.id]
                            : parents.filter((id) => id !== p.id),
                        )
                      }
                    />
                    {data.tanks.find((t) => t.id === p.tank_id)?.name} ·{" "}
                    {groupLabel(p)}
                  </label>
                ))}
              </fieldset>
            )}
            <label>
              未知亲本说明{parents.length >= 2 ? "（如有）" : ""}
              <input
                required={parents.length < 2}
                name="unknown"
                maxLength={100}
              />
            </label>
            <small>
              只按原始记录选择。已知亲本保留在原账，费用不重复转入。
            </small>
          </>
        )}
        <Amount
          optional
          title={kind === "brood" ? "本批繁殖投入" : "本批购入总额"}
        />
      </>
    );
  }
  if (!g) return null;
  if (kind === "census")
    return (
      <>
        <div className="aq-pair">
          <label>
            实盘尾数
            <input
              name="quantity"
              required
              type="number"
              min={1}
              max={1000000}
              inputMode="numeric"
            />
          </label>
          <label>
            样本尾数
            <input
              name="sample_size"
              required
              type="number"
              min={0}
              max={g.quantity}
              inputMode="numeric"
            />
          </label>
        </div>
        <small>
          盘点不自动调整库存。与账面 {g.quantity} 尾不符时请先核对原因。
        </small>
        <label>
          规格分布
          <input name="distribution" required maxLength={100} />
        </label>
        <label>
          影像编号
          <input name="evidence" required maxLength={100} />
        </label>
        <label>
          复核状态
          <select name="reviewed" defaultValue="no">
            <option value="no">待复核</option>
            <option value="yes">已复核</option>
          </select>
        </label>
      </>
    );
  if (kind === "move") {
    const targets = data.tanks.filter(
      (t) =>
        (t.id !== tank.id || g.quantity > 1) &&
        t.kind === "fish" &&
        t.species === tank.species &&
        t.stage === tank.stage,
    );
    return (
      <>
        <label>
          目标缸
          <select
            required
            name="tank_id"
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
          >
            <option value="" disabled>
              请选择同物种同阶段的缸
            </option>
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ·{" "}
                {t.id === tank.id ? "原缸拆群" : "现有 " + t.quantity + " 尾"}
              </option>
            ))}
          </select>
        </label>
        {!targets.length && <small>请先建立可接收的目标缸。</small>}
        <Quantity
          max={g.quantity}
          keepOne={destination === tank.id}
          allowAll={Boolean(destination) && destination !== tank.id}
        />
        <small>
          部分转出会拆为两群。评级归属无法核实的尾数将单列为待确认。
        </small>
      </>
    );
  }
  if (kind === "merge") {
    const targets = groups.filter(
      (r) =>
        r.id !== g.id &&
        r.tank_id === g.tank_id &&
        !r.tag &&
        r.disposition === "growing",
    );
    return (
      <>
        <label>
          同缸合并对象
          <select name="other_id" required defaultValue="">
            <option value="" disabled>
              请选择继续养的鱼群
            </option>
            {targets.map((r) => (
              <option key={r.id} value={r.id}>
                {groupLabel(r)} · {lineage(data, r)}
              </option>
            ))}
          </select>
        </label>
        <small>
          合群保留各来源记录。不同来源混养后，无法核实的分批去向将显示为未确认。
        </small>
      </>
    );
  }
  if (kind === "promote")
    return (
      <>
        <label>
          独立编号
          <input name="tag" required maxLength={100} />
        </label>
        <small>
          从本群转出 1 尾和对应成本。单列前只有群体记录，不能据此确认个体经历。
        </small>
      </>
    );
  if (kind === "grade")
    return (
      <>
        <label>
          评级标准及版本
          <input name="standard" required maxLength={100} />
        </label>
        <label>
          评级范围
          <select
            name="scope"
            value={scope}
            onChange={(e) => assign(e.target.value)}
          >
            <option value="full">
              {g.tag ? "人工个体评级" : "全群逐尾评级"}
            </option>
            {!g.tag && <option value="sample">抽样观察</option>}
          </select>
        </label>
        <div className="aq-pair" key={scope}>
          <label>
            {scope === "full" ? "已评尾数" : "抽样尾数"}
            <input
              type="number"
              name="assessed"
              min={1}
              max={g.quantity}
              value={scope === "full" ? g.quantity : count}
              readOnly={scope === "full"}
              onChange={(e) => assess(e.target.value)}
              inputMode="numeric"
              required
            />
          </label>
          <label>
            精品尾数
            <input
              type="number"
              name="premium"
              min={0}
              max={scope === "full" ? g.quantity : Number(count)}
              inputMode="numeric"
              required
            />
          </label>
        </div>
        <small>
          {scope === "full"
            ? "同阶段、同标准以最新有效人工评级为准。留种状态保留，其他去向在全评后转为继续养。"
            : "抽样结果单列，不作为全批精品率或产出率。"}
        </small>
      </>
    );
  if (kind === "direction")
    return (
      <>
        <label>
          经营去向
          <select
            name="disposition"
            value={direction}
            onChange={(e) => setDirection(e.target.value)}
            required
          >
            <option value="" disabled>
              请选择新去向
            </option>
            {Object.entries(directions).map(([value, label]) => (
              <option
                key={value}
                value={value}
                disabled={
                  value === g.disposition ||
                  (g.disposition === "breeding" && value !== "growing") ||
                  (value !== "growing" && !g.assessed) ||
                  (value === "premium_hold" && g.premium !== g.quantity) ||
                  (value === "breeding" && g.stage !== "adult")
                }
              >
                {label}
              </option>
            ))}
          </select>
        </label>
        <small>
          {!g.assessed
            ? "须先完成本阶段全评，再选择待售、保留精品或留种。"
            : g.disposition === "breeding"
              ? "解除留种后回到继续养，方可重新审批待售。"
              : direction === "breeding"
                ? "留种继续照护和记账，不确认收入。"
                : "待售须满足物种阶段规则和人工评级，仅在实际成交后确认收入。"}
        </small>
      </>
    );
  return (
    <>
      <Quantity
        max={g.quantity}
        title={kind === "sale" ? "本次成交尾数" : "本次损耗尾数"}
      />
      {kind === "sale" ? (
        <Amount title="本次成交总额" />
      ) : (
        <small>损耗会减少在养数量，留存既有投入，不新增销售收入。</small>
      )}
    </>
  );
}
const issues: Record<string, string> = {
  AQUATIC_REVERSE: "仅可冲正最后一笔有效鱼群操作。请刷新后核对原始凭证。",
  AQUATIC_COST: "请核对支出类别、金额及人工分钟。",
  AQUATIC_LIMIT: "数量或金额超出范围，请核对凭证。",
  AQUATIC_STALE: "台账刚刚更新。请关闭窗口并刷新，再核对当前数量。",
  AQUATIC_TIME: "发生时间须在相关对象上次记录之后，且不能晚于现在。",
  AQUATIC_TANK: "请检查缸名及关联小屋是否可用。",
  AQUATIC_SPECIES: "请核对物种、品类和目标缸。",
  AQUATIC_QUANTITY: "请核对数量和可用余额。同缸拆群时须保留部分尾数。",
  AQUATIC_GROUP: "对象已变更或不符合此次操作条件，请核对在养记录。",
  AQUATIC_GRADE: "请核对人工评级范围和精品尾数。",
  AQUATIC_STAGE: "请核对当前阶段和适用的物种规则。",
  AQUATIC_DIRECTION: "请核对人工全评、当前去向和本阶段的销售规则。",
  AQUATIC_PARENT: "请核对同物种留种亲本或补充未知亲本说明。",
  AQUATIC_DUPLICATE: "名称、编号或凭证可能已登记，请查看流水。",
  AQUATIC_STOP_REQUIRED: "须先撤销相关养护授权并确认本地停用。",
  IDEMPOTENCY_CONFLICT: "该次提交已被处理，请刷新核对凭证。",
};
function Entry({
  desk,
  editor,
  data,
  close,
  done,
}: {
  desk: FarmProps;
  editor: Editor;
  data: AquaticSnapshot;
  close: () => void;
  done: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, fail] = useState("");
  const retry = useRef({ body: "", id: "" });
  const { kind, tank, group } = editor;
  const terminal = kind === "loss" || kind === "sale" || kind === "reverse";
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    if (
      kind === "shared" &&
      !new FormData(e.currentTarget).getAll("targets").length
    )
      return fail("请选择需要分摊的鱼群或单列个体。");
    const fields = payload(kind, e.currentTarget, editor);
    const body = {
      ...fields,
      mode: data.mode,
      revision: data.revision,
      at_ms: fields.at_ms ?? data.as_of_ms,
    };
    const fingerprint = JSON.stringify(body);
    if (retry.current.body !== fingerprint)
      retry.current = { body: fingerprint, id: crypto.randomUUID() };
    setBusy(true);
    fail("");
    try {
      await desk.api("recordAquaticEvent", {
        ...body,
        request_id: retry.current.id,
      });
      done();
    } catch (e) {
      const code = (e as Error).message;
      fail(
        issues[code] ??
          (/\p{Script=Han}/u.test(code)
            ? code
            : "提交未确认，请检查网络并使用原内容重试。"),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={actions[kind]} busy={busy} close={close}>
      <form className="stack aq-form" onSubmit={submit}>
        <small className="aq-source">
          {modes[data.mode]}
          {tank &&
            " · " +
              tank.name +
              " · " +
              tank.species +
              " · " +
              stages[tank.stage]}
          {group && " · " + groupLabel(group)}
        </small>
        <Fields editor={editor} data={data} />
        <label>
          来源或凭证编号
          <input required name="source" maxLength={100} autoComplete="off" />
        </label>
        <details>
          <summary>发生时间 · 默认 {stamp(data.as_of_ms)}</summary>
          <label>
            指定发生时间（UTC）
            <input
              type="datetime-local"
              name="when"
              max={date(data.as_of_ms)}
              step="1"
            />
          </label>
        </details>
        {(terminal ||
          kind === "merge" ||
          kind === "direction" ||
          kind === "stage" ||
          kind === "turtle") && (
          <label className="tick">
            <input type="checkbox" required />
            已核对本次{actions[kind]}的对象和凭证
          </label>
        )}
        {error && (
          <p className="note bad" role="alert">
            {error}
          </p>
        )}
        <button
          type="submit"
          className={terminal ? "danger" : "major"}
          disabled={busy}
        >
          {busy ? "正在保存…" : "确认" + actions[kind]}
        </button>
      </form>
    </Modal>
  );
}
const actionsFor = (g: Group, rows: Group[]): Kind[] => {
  const result: Kind[] = ["census", "grade", "direction", "move"];
  if (!g.tag) result.push("promote");
  if (
    !g.tag &&
    g.disposition === "growing" &&
    rows.some((r) => r.id !== g.id && !r.tag && r.disposition === "growing")
  )
    result.push("merge");
  result.push("cost");
  if (g.disposition === "for_sale") result.push("sale");
  result.push("loss");
  return result;
};
function Tanks({
  data,
  open,
  desk,
  selected,
  set,
}: {
  data: AquaticSnapshot;
  open?: Launch;
  desk: FarmProps;
  selected: string;
  set: (id: string) => void;
}) {
  const tank = data.tanks.find((t) => t.id === selected) ?? data.tanks[0];
  if (!tank)
    return (
      <div className="pane stack aq-empty">
        <h2>还没有缸位</h2>
        <small>
          龟按个体关联已有档案。观赏鱼按来源批和尾数登记，可在需要时单列个体。
        </small>
      </div>
    );
  const rows = active(data).filter((g) => g.tank_id === tank.id);
  const turtles = data.turtles.filter((a) => a.tank_id === tank.id);
  return (
    <div className="aq-board">
      <div className="aq-tanks stack tight" role="group" aria-label="切换缸位">
        {data.tanks.map((t) => (
          <button
            key={t.id}
            aria-pressed={tank.id === t.id}
            onClick={() => set(t.id)}
          >
            <span className="stack">
              <strong>{t.name}</strong>
              <small>
                {t.species} · {stages[t.stage]}
              </small>
            </span>
            <b>
              {t.quantity} {t.kind === "fish" ? "尾" : "只"}
            </b>
          </button>
        ))}
      </div>
      <label className="aq-tank-select">
        当前缸位
        <select value={tank.id} onChange={(e) => set(e.target.value)}>
          {data.tanks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} · {t.species} · {t.quantity}{" "}
              {t.kind === "fish" ? "尾" : "只"}
            </option>
          ))}
        </select>
      </label>
      <section className="stack aq-compact">
        <div className="flow between">
          <div className="stack tight">
            <small>
              {kinds[tank.kind]} · {tank.species} · {stages[tank.stage]}
            </small>
            <h2>
              {tank.name} · {tank.quantity} {tank.kind === "fish" ? "尾" : "只"}
            </h2>
            {tank.habitat_id && <small>小屋 {tank.habitat_id}</small>}
          </div>
          {open && (
            <div className="flow aq-actions">
              {tank.kind === "fish" ? (
                <>
                  <button
                    className="major"
                    onClick={() => open("intake", tank)}
                  >
                    外购入批
                  </button>
                  {tank.stage === "hatchling" && (
                    <button onClick={() => open("brood", tank)}>
                      自繁入批
                    </button>
                  )}
                </>
              ) : (
                <button className="major" onClick={() => open("turtle", tank)}>
                  关联龟个体
                </button>
              )}
              {tank.kind === "fish" && tank.stage !== "adult" && (
                <button onClick={() => open("stage", tank)}>更新阶段</button>
              )}
            </div>
          )}
        </div>
        {tank.kind === "fish" ? (
          !rows.length ? (
            <small>本缸暂无在养鱼群，可入批或从其他缸转入。</small>
          ) : (
            rows.map((g) => (
              <article
                key={g.id}
                className="aq-row stack tight"
                aria-label={display(g)}
              >
                <div className="flow between">
                  <h3>
                    {display(g)} · {g.quantity} 尾
                  </h3>
                  <span className="aq-status">
                    {g.tag ? "单列个体" : "鱼群"} · {directions[g.disposition]}
                  </span>
                </div>
                <small>
                  编号 {g.id.slice(0, 8)} · 来源 {lineage(data, g)}
                </small>
                {g.mixed && (
                  <small className="aq-status aq-caution">
                    混群后只确认群体事实，分批去向未确认。
                  </small>
                )}
                {g.tag && <small>独立编号之前的记录仅代表原鱼群。</small>}
                <div className="flow">
                  <small>
                    {g.standard ? "标准 " + g.standard + " · " : ""}
                    {g.assessed
                      ? g.premium == null
                        ? "精品归属未确认"
                        : "精品 " + g.premium + "/" + g.assessed
                      : "尚未全评"}
                  </small>
                  <small>
                    已记投入 {yuan(g.actual_minor)}
                    {g.missing.length ? " · 有缺项" : ""}
                  </small>
                </div>
                {open && (
                  <div className="flow aq-actions">
                    {actionsFor(g, rows).map((kind) => (
                      <button
                        key={kind}
                        className={
                          kind === "loss"
                            ? "aq-warning"
                            : kind === "sale"
                              ? "major"
                              : ""
                        }
                        onClick={() => open(kind, tank, g)}
                      >
                        {actions[kind]}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            ))
          )
        ) : (
          <>
            {!turtles.length && (
              <small>
                本缸暂无已关联的龟。成长、评级、费用和成交沿用原个体档案。
              </small>
            )}
            {turtles.map((a) => (
              <button
                key={a.id}
                onClick={() => desk.go("养殖经营", data.mode + ":" + a.id)}
              >
                {a.tag} · {a.species} · {stages[a.stage]} · 查看档案
              </button>
            ))}
          </>
        )}
      </section>
    </div>
  );
}
function Quality({ data }: { data: AquaticSnapshot }) {
  const [stage, setStage] = useState(""),
    [standard, setStandard] = useState("");
  const rows = data.quality.filter(
    (r) =>
      (!stage || r.stage === stage) && (!standard || r.standard === standard),
  );
  return (
    <>
      <div className="split">
        <label>
          筛选成长阶段
          <select value={stage} onChange={(e) => setStage(e.target.value)}>
            <option value="">全部阶段</option>
            {Object.entries(stages).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          筛选评级标准
          <select
            value={standard}
            onChange={(e) => setStandard(e.target.value)}
          >
            <option value="">全部标准</option>
            {Array.from(new Set(data.quality.map((r) => r.standard))).map(
              (s) => (
                <option key={s}>{s}</option>
              ),
            )}
          </select>
        </label>
      </div>
      <small>
        同阶段、同标准单独统计。抽样不代表整批表现。精品产出率始终以初始入批尾数为分母。
      </small>
      {!data.lots.length && <small>尚无观赏鱼来源批。</small>}
      {data.lots.map((l) => {
        const q = rows.filter((r) => r.lot_id === l.id);
        return (
          <section className="stack aq-compact" key={l.id}>
            <div className="flow between">
              <h2>{l.name}</h2>
              <small>
                {l.species} · 初始 {l.initial} 尾 · {stamp(l.started_ms)}
              </small>
            </div>
            {(l.parents.length > 0 || l.unknown) && (
              <small>
                自繁亲本 ·{" "}
                {l.parents
                  .map((id) => {
                    const g = data.groups.find((g) => g.id === id);
                    return g
                      ? display(g) + " " + id.slice(0, 8)
                      : id.slice(0, 8);
                  })
                  .join("、")}
                {l.unknown && " · 未知说明 " + l.unknown}
              </small>
            )}
            <small>
              {l.mixed
                ? "含混群，来源去向未确认。原批评级仅统计混群前已核实的记录和仍可区分的分组。"
                : "在养 " +
                  l.active +
                  " · 已售 " +
                  l.sold +
                  " · 损耗 " +
                  l.lost}
              {l.lost != null && (
                <> · 成活率 {rate(l.initial - l.lost, l.initial)}</>
              )}
            </small>
            <small>
              已记投入 {yuan(l.actual_minor, "未确认")} · 成交{" "}
              {yuan(l.revenue_minor, "未确认")} · 已实现损益{" "}
              {yuan(l.realized_profit_minor, "暂无数据")} · 人工{" "}
              {l.minutes == null ? "未确认" : l.minutes + " 分钟"}
            </small>
            {l.missing.length > 0 && (
              <small>实际投入待补 · {missingText(l.missing)}</small>
            )}
            {!q.length && <small>当前筛选下没有评级记录。</small>}
            {q.map((r, i) => (
              <div className="stack tight aq-row" key={i}>
                <strong>
                  {stages[r.stage]} · {r.standard}
                </strong>
                <Facts
                  items={[
                    [
                      "精品率",
                      r.premium == null
                        ? r.unknown
                          ? "未确认"
                          : "暂无数据"
                        : rate(r.premium, r.assessed),
                    ],
                    [
                      "精品产出率",
                      r.premium == null
                        ? r.unknown
                          ? "未确认"
                          : "暂无数据"
                        : r.assessed
                          ? rate(r.premium, r.initial)
                          : "暂无数据",
                    ],
                    ["已评 / 初始", r.assessed + " / " + r.initial],
                    ["未评", r.ungraded + " 尾"],
                    ["未确认", r.unknown + " 尾"],
                  ]}
                />
                {r.sampled > 0 && (
                  <small>
                    仅抽样 · 精品 {r.sample_premium} / 样本 {r.sampled} 尾
                  </small>
                )}
              </div>
            ))}
          </section>
        );
      })}
      {rows
        .filter((r) => !r.lot_id)
        .map((r, i) => (
          <section key={i} className="stack tight aq-compact">
            <strong>
              {r.species} · 来源未能拆分 · {stages[r.stage]} · {r.standard}
            </strong>
            <small>
              已评 {r.assessed} · 精品 {r.premium ?? "未确认"} · 抽样{" "}
              {r.sample_premium}/{r.sampled}
            </small>
          </section>
        ))}
    </>
  );
}
const missingText = (missing: string[]) =>
  missing.map((k) => expenses[k as keyof typeof expenses] ?? k).join("、");
function Accounts({ data }: { data: AquaticSnapshot }) {
  const s = data.summary;
  return (
    <section className="stack aq-compact">
      <h2>观赏鱼收支 · 人民币</h2>
      <Facts
        items={[
          ["已记实际投入", yuan(s.actual_minor)],
          ["已记预算", yuan(s.budget_minor)],
          ["成交收入", yuan(s.revenue_minor)],
          ["已实现损益", yuan(s.realized_profit_minor, "暂无数据")],
          ["在养鱼群 · " + s.grouped + " 尾", yuan(s.group_minor)],
          ["单列在养 · " + s.individuals + " 尾", yuan(s.individual_minor)],
          ["售出成本 · " + s.sold + " 尾", yuan(s.sold_minor)],
          ["损耗成本 · " + s.lost + " 尾", yuan(s.lost_minor)],
          ["每尾单位成本", yuan(s.unit_cost_minor, "暂无数据")],
          ["剩余每尾保本价", yuan(s.break_even_minor, "暂无数据")],
          ["已记人工", s.minutes + " 分钟"],
          ["成活率", rate(s.active + s.sold, s.initial)],
          ["提前售出", s.early_sold + " 尾"],
          ["在养留种", s.breeding + " 尾"],
          ["在养已记成本", yuan(s.group_minor + s.individual_minor)],
        ]}
      />
      {s.missing.length > 0 && (
        <small className="aq-status aq-caution">
          尚缺实际凭证 · {missingText(s.missing)}。已记金额仅为现有凭证合计。
        </small>
      )}
      <small>成活率按在养加已售尾数除以初始入批数。龟类另按个体核算。</small>
    </section>
  );
}
type EventRow = AquaticSnapshot["events"][number];
function Journal({ data, open }: { data: AquaticSnapshot; open?: Launch }) {
  const [query, filter] = useState("");
  const events = data.events
    .slice()
    .sort((a, b) => b.data.revision - a.data.revision);
  const reverted = new Set(
    events.flatMap((e) => (e.data.kind === "reverse" ? [e.data.event_id] : [])),
  );
  const latest = events.find(
    (e) => e.data.kind !== "reverse" && !reverted.has(e.id),
  );
  return (
    <>
      <div className="flow between">
        <h2>凭证流水</h2>
        <label>
          搜索来源或凭证
          <input
            type="search"
            value={query}
            onChange={(e) => filter(e.target.value)}
          />
        </label>
      </div>
      {events
        .filter((e) => e.data.source.includes(query.trim()))
        .map((e) => {
          const v = e.data;
          const g =
            "group_id" in v
              ? data.groups.find((g) => g.id === v.group_id)
              : undefined;
          const t =
            "tank_id" in v
              ? data.tanks.find((t) => t.id === v.tank_id)
              : undefined;
          const summary = [
            "name" in v ? v.name : null,
            g
              ? display(g) + " · " + g.id.slice(0, 8)
              : "group_id" in v
                ? v.group_id.slice(0, 8)
                : null,
            t ? t.name : null,
            "quantity" in v ? v.quantity + " 尾" : null,
            "tag" in v ? v.tag : null,
            "standard" in v
              ? (v.sample ? "抽样" : "全评") +
                " " +
                v.premium +
                "/" +
                v.assessed +
                " · " +
                v.standard
              : null,
            "disposition" in v ? directions[v.disposition] : null,
            "stage" in v ? stages[v.stage] : null,
            "category" in v
              ? expenses[v.category] +
                " · " +
                (v.basis === "budget" ? "预算" : "实际")
              : null,
            "amount_minor" in v && v.amount_minor != null
              ? yuan(v.amount_minor)
              : null,
            "minutes" in v && v.minutes != null ? v.minutes + " 分钟" : null,
            e.allocated_minor != null
              ? "结转 " + yuan(e.allocated_minor)
              : null,
          ].filter(Boolean);
          return (
            <article
              className="pane stack tight aq-compact"
              key={e.id}
              aria-label={v.source}
            >
              <div className="flow between">
                <h3>
                  {e.turtle_effect
                    ? e.turtle_effect === "exit"
                      ? "龟个体离场"
                      : "龟个体阶段更新"
                    : actions[v.kind]}{" "}
                  · {v.source}
                </h3>
                {reverted.has(e.id) && (
                  <span className="aq-status aq-caution">已冲正</span>
                )}
                {open &&
                  latest?.id === e.id &&
                  v.kind !== "tank" &&
                  v.kind !== "turtle" && (
                    <button
                      onClick={() => open("reverse", undefined, undefined, e)}
                    >
                      冲正末笔
                    </button>
                  )}
              </div>
              <p>{summary.join(" · ")}</p>
              {e.contributions?.map((part) => (
                <small key={part.group_id}>
                  合群前 ·{" "}
                  {part.lot_ids
                    .map(
                      (id) =>
                        data.lots.find((l) => l.id === id)?.name ??
                        id.slice(0, 8),
                    )
                    .join("、")}{" "}
                  · {part.quantity} 尾 · 已记 {yuan(part.actual_minor)} ·{" "}
                  {part.minutes} 分钟
                </small>
              ))}
              {v.kind === "reverse" && (
                <small>
                  原凭证{" "}
                  {events.find((o) => o.id === v.event_id)?.data.source ??
                    v.event_id}
                </small>
              )}
              {v.kind === "census" && (
                <small>
                  样本 {v.sample_size} 尾 · {v.distribution} · 影像 {v.evidence}{" "}
                  · {v.reviewed ? "已复核" : "待复核"}
                </small>
              )}
              {v.kind === "shared" && (
                <small>
                  {methods[v.method]} ·{" "}
                  {v.shares
                    .map((p) => p.group_id.slice(0, 8) + " × " + p.weight)
                    .join("、")}
                </small>
              )}
              <small>
                {stamp(v.at_ms)} 发生 · {stamp(e.recorded_ms)} 记账 · {e.actor}
              </small>
              {e.lot_ids.length > 0 && (
                <small>
                  来源批 · {e.lot_ids.map((id) => lotName(data, id)).join("、")}
                </small>
              )}
            </article>
          );
        })}
    </>
  );
}
const tabs = ["缸与鱼群", "来源与评级", "收支与凭证"];
export function AquaticDesk(desk: FarmProps) {
  const [mode, change] = useState<Mode>("simulation");
  return (
    <div className="support aquatic stack">
      <div className="flow aq-controls">
        <div className="flow">
          {(["simulation", "real"] as const).map((m) => (
            <button key={m} aria-pressed={m === mode} onClick={() => change(m)}>
              {modes[m]}
            </button>
          ))}
        </div>
        <div className="flow">
          <button onClick={() => desk.go("养殖经营", mode + ":")}>
            龟个体与物种规则
          </button>
          <button onClick={() => desk.go("种源与繁殖", mode + ":")}>
            龟种源与繁殖
          </button>
        </div>
      </div>
      <Workspace key={mode} desk={desk} mode={mode} />
    </div>
  );
}
function Workspace({ desk, mode }: { desk: FarmProps; mode: Mode }) {
  const [asOf, until] = useState(""),
    [tab, setTab] = useState(0),
    [selected, set] = useState(""),
    [editor, edit] = useState<Editor>(),
    [message, tell] = useState("");
  const source = useRead(
    desk,
    "aquaticDesk",
    asOf ? { mode, as_of_ms: asOf } : { mode },
  );
  const data = source.data as AquaticSnapshot | undefined;
  const open: Launch | undefined =
    desk.role === "admin" && !asOf
      ? (kind, tank, group, event) => edit({ kind, tank, group, event })
      : undefined;
  return (
    <Result source={source}>
      {data && (
        <>
          <div className="aq-header">
            <div className="stack tight">
              <small>
                {modes[mode]} · {data.tanks.length} 缸 · {data.lots.length} 鱼批
              </small>
              <h2>观赏鱼在养 {data.summary.active} 尾</h2>
              <small>单列鱼已计入在养总数。龟按只单独建档。</small>
            </div>
            <dl>
              {[
                ["鱼群", data.summary.grouped],
                ["单列", data.summary.individuals],
                ["留种", data.summary.breeding],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>
                    {v} <small>尾</small>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="flow between">
            <details key={asOf}>
              <summary>
                {asOf ? "历史只读" : "统计时点"} · {stamp(data.as_of_ms)}
              </summary>
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const iso = String(new FormData(e.currentTarget).get("asOf"));
                  until(String(timestamp(iso)));
                  tell("");
                }}
              >
                <label>
                  截至时间（UTC）
                  <input
                    type="datetime-local"
                    step="1"
                    name="asOf"
                    max={date(Date.now())}
                    required
                  />
                </label>
                <button>查看历史</button>
              </form>
            </details>
            {asOf && <button onClick={() => until("")}>回到当前</button>}
            {open && (
              <div className="flow aq-actions">
                <button className="major" onClick={() => open("tank")}>
                  建缸
                </button>
                {data.summary.active > 0 && (
                  <button onClick={() => open("shared")}>分摊支出</button>
                )}
              </div>
            )}
          </div>
          <div className="flow aq-tabs" role="group" aria-label="水族经营视图">
            {tabs.map((t, i) => (
              <button
                key={t}
                aria-pressed={i === tab}
                onClick={() => {
                  setTab(i);
                  tell("");
                }}
              >
                {t}
              </button>
            ))}
          </div>
          {message && (
            <p className="note" role="status">
              {message}
            </p>
          )}
          {tab === 0 ? (
            <Tanks
              data={data}
              desk={desk}
              open={open}
              selected={selected}
              set={set}
            />
          ) : tab === 1 ? (
            <Quality data={data} />
          ) : (
            <>
              <Accounts data={data} />
              <Journal data={data} open={open} />
            </>
          )}
          {editor && open && (
            <Entry
              data={data}
              desk={desk}
              editor={editor}
              close={() => edit(undefined)}
              done={() => {
                tell(actions[editor.kind] + "已保存。");
                edit(undefined);
                source.again();
              }}
            />
          )}
        </>
      )}
    </Result>
  );
}
