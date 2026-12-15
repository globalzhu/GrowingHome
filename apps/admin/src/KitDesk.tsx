import { UnitAdvice } from "./UnitAdvice";
import { KeeperPlan } from "./KeeperPlan";
import { UnitPower } from "./UnitPower";
import { UnitWater } from "./UnitWater";
import { UnitLive } from "./UnitLive";
import React, { useState } from "react";
import type { Kit } from "../../../packages/contracts/kits";
import type { EquipmentSnapshot as Stock } from "../../../packages/contracts/equipment";
import { type Desk, Modal } from "./SupportCommon";
import { CatalogPager, useCatalogPage } from "./CatalogPager";
import "./kits.css";
type Asset = Stock["assets"][number];
type Order = Stock["orders"][number];
const roles = { use: "选用", spare: "备用", tool: "工具 / 配件" };
const habitats = {
  auto: "按物种识别",
  water: "水龟",
  aquatic: "其他水生",
  fish: "观赏鱼",
  dry: "陆生 / 爬宠",
  other: "其他",
};
const phases = {
  draft: "方案草稿",
  issued: "已下发",
  active: "已启用",
  paused: "已暂停",
};
const errors: Record<string, string> = {
  KIT_STATE: "请先核对当前阶段及未完成采购单。",
  KIT_CONTAINER: "请选用未被其他单元占用的容器。",
  KIT_NAME: "单元名称已存在。",
  KIT_ASSET: "设备不可用或已分配给其他单元。",
  KIT_PLAN: "请先核实库存、待入库项和暂缓计划。",
  KIT_STOCK: "还有可复用的实物，请先核对资产。",
  KIT_BLOCKED: "启用条件未满足，请重新检查。",
  KIT_STALE: "内容已更新，请刷新后再操作。",
  KIT_ORDER: "请核实剩余数量或待入库记录。",
};
export function KitDesk({
  desk,
  stock,
  selected,
  select,
  reload,
  inspect,
}: {
  desk: Desk;
  stock: Stock;
  selected: string;
  select: (id: string) => void;
  reload: () => void;
  inspect: (a: Asset) => void;
}) {
  const page = useCatalogPage(desk, "kitList", "units", selected ? { selected } : {}),
    read = page.read,
    kits = (read.data?.items ?? []) as Kit[];
  const [action, show] = useState(""),
    [busy, wait] = useState(false),
    [notice, tell] = useState(""),
    [error, fail] = useState("");
  const k: Kit | undefined =
    kits.find((x) => x.id === selected) ?? read.data?.selected ?? kits[0];
  const assets = stock.assets.filter(
    (a) =>
      !["disabled", "retired", "returned", "maintenance"].includes(a.state),
  );
  const containers = assets.filter(
    (a) =>
      (["GH-002", "GH-031"].includes(a.plan_id) ||
        stock.plans.some((p) => p.id === a.plan_id && p.zone === "饲养容器")) &&
      a.inventory?.in_stock !== false,
  );
  const unit = action === "new" ? undefined : k?.unit;
  const get = (id: string) => stock.assets.find((x) => x.id === id);
  const plan = (id: string) => stock.plans.find((x) => x.id === id);
  const item = (id: string) => stock.orders.find((o) => o.id === id);
  const order = item(action);
  const orders = k
    ? [...k.pending, ...k.issued].map(item).filter((o): o is Order => !!o)
    : [];
  const issued = k?.phase === "issued",
    draft = k?.phase === "draft";
  function open(name: string) {
    fail("");
    tell("");
    show(name);
  }
  async function send(kind: string, fields: object = {}) {
    if (busy) return;
    const target =
      action === "new"
        ? { id: crypto.randomUUID(), revision: 0 }
        : k && { id: k.id, revision: k.revision };
    if (!target) {
      fail("请重新选择要管理的饲养单元。");
      return;
    }
    wait(true);
    fail("");
    tell("");
    try {
      const r = await desk.api("kitChange", {
        kind,
        request_id: crypto.randomUUID(),
        ...target,
        ...fields,
      });
      select(r.id);
      show("");
      tell(
        (
          {
            generate: "已生成套装草稿，请复核选用设备和采购缺口。",
            revise: "已保存配置。",
            issue: "已下发内部任务，未对外下单。",
            receive: "已入库并生成资产编号。",
            activate: "已登记启用，未向设备发送控制指令。",
            pause: "已暂停，原记录保留。",
          } as Record<string, string>
        )[kind],
      );
      read.again();
      reload();
    } catch (e) {
      fail(
        errors[(e as Error).message] ??
          "未能保存，请核对内容或刷新查看最新记录。",
      );
    } finally {
      wait(false);
    }
  }
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget),
      val = (key: string) => String(f.get(key) ?? "").trim();
    if (action === "catalog") {
      wait(true);
      fail("");
      void desk
        .api("kitCatalog", {
          name: val("name"),
          container: val("type") === "container",
          request_id: crypto.randomUUID(),
        })
        .then(() => {
          show("");
          reload();
        })
        .catch(() => fail("请使用未重复的名称并核对实物。"))
        .finally(() => wait(false));
      return;
    }
    if (action === "new" || action === "edit")
      return send("generate", {
        unit: Object.fromEntries(
          [
            "name",
            "species",
            "age",
            "count",
            "container",
            "length",
            "width",
            "height",
            "purpose",
            "habitat",
          ].map((x) => [
            x,
            ["count", "length", "width", "height"].includes(x)
              ? Number(val(x))
              : val(x),
          ]),
        ),
      });
    if (action === "revise" && k)
      return send("revise", {
        parts: assets.flatMap((a) =>
          val(a.id) ? [{ asset: a.id, role: val(a.id) }] : [],
        ),
        needs: stock.plans.flatMap((p) =>
          Number(val(p.id)) > 0
            ? [
                {
                  plan: p.id,
                  qty: Number(val(p.id)),
                  why:
                    k.needs.find((n) => n.plan === p.id)?.why ?? "管理员补充",
                },
              ]
            : [],
        ),
        pending: f.getAll("pending"),
      });
    if (order)
      return send("receive", {
        order: order.id,
        qty: Number(val("qty")),
        paid_minor: Math.round(Number(val("paid")) * 100),
        model: val("model"),
      });
    return send(action, action === "activate" ? { confirmed: true } : {});
  }
  const condition = (a?: Asset) =>
    !a
      ? "未找到"
      : a.inventory?.in_stock === false
        ? "待入库"
        : ["disabled", "retired", "returned", "maintenance"].includes(
              a.state,
            ) || a.inventory?.condition === "fault"
          ? "不可用"
          : a.maintenance_due_now
            ? "需维护"
            : a.online === false
              ? "离线"
              : a.inventory?.condition === "normal"
                ? "正常"
                : "待检测";
  const line = (id: string, label: string) => {
    const a = get(id);
    return (
      <div key={id} className="kit-line">
        <div>
          <b>{a?.model ?? id}</b>
          <small>{id}</small>
        </div>
        <span>{label}</span>
        <span>{condition(a)}</span>
        {a && (
          <button disabled={busy} onClick={() => inspect(a)}>
            {condition(a) === "待入库" ? "确认入库" : "核验"}
          </button>
        )}
      </div>
    );
  };
  return (
    <section className="kit-desk stack" aria-label="饲养单元与硬件套装">
      <div className="flow between">
        <div>
          <h2>饲养单元</h2>
          <small>按物种、年龄、数量和容器规划设备</small>
        </div>
        <button disabled={busy} onClick={() => open("catalog")}>
          添加容器或硬件品类
        </button>
        <button className="major" disabled={busy} onClick={() => open("new")}>
          新建饲养单元
        </button>
      </div>
      <CatalogPager page={page} label="饲养单元" />
      {read.failure && (
        <p role="alert">
          读取失败 <button onClick={read.again}>重新读取</button>
        </p>
      )}
      {notice && (
        <p role="status" className="note">
          {notice}
        </p>
      )}
      {read.waiting && !k && <p>正在读取饲养单元…</p>}
      {read.data && !kits.length && page.filter && <p>没有匹配的饲养单元。</p>}
      {read.data && !k && !page.filter && (
        <p className="note">先为已有容器和硬件编号，再新建一个饲养单元。</p>
      )}
      {k && (
        <>
          <div className="flow">
            {kits.map((x) => (
              <button
                aria-pressed={x.id === k.id}
                key={x.id}
                onClick={() => {
                  select(x.id);
                  tell("");
                }}
              >
                {x.unit.name}
              </button>
            ))}
          </div>
          <KeeperPlan key={"keeper-" + k.id} desk={desk} unit={k.id} />
          <UnitAdvice key={"advice-"+k.id} desk={desk} unit={k.id} />
          <UnitPower key={"power-"+k.id} desk={desk} unit={k.id} />
          {["water", "aquatic", "fish"].includes(k.profile) && (
            <UnitWater
              key={"water-" + k.id}
              desk={desk}
              unit={k.id}
              name={k.unit.name}
            />
          )}
          <UnitLive key={k.id} desk={desk} unit={k.id} />
          <div className="kit-banner">
            <div>
              <small>
                {k.unit.purpose === "occupied"
                  ? "当前饲养中"
                  : k.unit.purpose === "living"
                    ? "正式饲养规划"
                    : "空缸联调"}{" "}
                · {phases[k.phase]} · 第 {k.revision} 版
              </small>
              <h2>
                {k.unit.species} · {k.unit.age} · {k.unit.count} 只
              </h2>
              <p>
                {k.unit.container} · {k.unit.length} × {k.unit.width} ×{" "}
                {k.unit.height} cm
              </p>
            </div>
            <div>
              <div className="kit-tally">
                <span>
                  <b>{k.parts.length}</b> 件关联硬件
                </span>
                <span>
                  <b>
                    {k.parts.filter(
                      (p) => get(p.asset)?.inventory?.in_stock === false,
                    ).length + orders.reduce((n, o) => n + o.in_transit, 0)}
                  </b>{" "}
                  件待入库
                </span>
                {draft && (
                  <span>
                    <b>{k.needs.reduce((s, x) => s + x.qty, 0)}</b> 件建议增购
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="kit-columns">
            <div className="kit-card">
              <h3>
                套装建议 ·{" "}
                {habitats[k.profile as keyof typeof habitats] ?? "需人工确认"}
              </h3>
              <small>本地 AI 分类与配置规则 · 管理员复核</small>
              {k.advice.map((x) => (
                <p key={x}>{x}</p>
              ))}
            </div>
            <div className="kit-card kit-warn">
              <h3>{k.blocks.length ? "启用前需处理" : "启用检查"}</h3>
              {k.blocks.map((x) => (
                <p key={x}>{x}</p>
              ))}
              {!k.blocks.length && (
                <p>仍需现场核对空间、供电、安装与实际读数。</p>
              )}
              <small>登记启用只更新台账，不自动通电或投喂。</small>
            </div>
          </div>
          <div className="flow">
            {(draft || k.phase === "paused") && (
              <button onClick={() => open("edit")}>修改单元并重新生成</button>
            )}
            {draft && (
              <>
                <button onClick={() => open("revise")}>调整套装与采购项</button>
                <button className="major" onClick={() => open("issue")}>
                  {k.needs.length ? "下发采购单" : "确认复用方案"}
                </button>
              </>
            )}
            {(issued || k.phase === "paused") && (
              <button
                disabled={!!k.blocks.length}
                className="major"
                onClick={() => open("activate")}
              >
                启用套装
              </button>
            )}
            {(k.phase === "active" ||
              (issued && orders.every((o) => !o.in_transit))) && (
              <button onClick={() => open("pause")}>暂停套装</button>
            )}
          </div>
          <div className="kit-card">
            <h3>采购与入库</h3>
            {draft && (
              <small>
                下列为建议，尚未下发。先确认已有的饲养用品，再按最终容器尺寸调整规格。
              </small>
            )}
            {!k.needs.length && !orders.length && <p>没有待采购项。</p>}
            {draft &&
              k.needs.map((n) => (
                <div className="flow between" key={n.plan}>
                  <b>
                    {plan(n.plan)?.name} × {n.qty}
                  </b>
                  <span>{n.why}</span>
                </div>
              ))}
            {orders.map((o) => (
              <div className="flow between" key={o.id}>
                <span>
                  {k.issued.includes(o.id)
                    ? plan(o.plan_id)?.name
                    : o.reference}{" "}
                  · 已入库 {o.received} / {o.quantity}
                  {o.cancelled ? " · 已取消 " + o.cancelled : ""}
                </span>
                {issued && o.in_transit > 0 && (
                  <button onClick={() => open(o.id)}>登记入库</button>
                )}
              </div>
            ))}
            <small>
              采购单只在 GH
              内流转。已购待入库的实物在下方逐件核实，无需重复购买。
            </small>
          </div>
          <div className="kit-card">
            <h3>容器与硬件</h3>
            {line(k.unit.container, "容器")}
            {k.parts.map((p) => line(p.asset, roles[p.role]))}
          </div>
        </>
      )}
      {action && (
        <Modal
          title={
            order
              ? "登记入库"
              : (
                  {
                    catalog: "添加容器或硬件品类",
                    new: "新建饲养单元",
                    edit: "修改饲养单元",
                    revise: "调整硬件套装",
                    activate: "确认启用",
                    pause: "暂停套装",
                    issue: "复核内部采购单",
                  } as Record<string, string>
                )[action]
          }
          close={() => show("")}
          busy={busy}
        >
          <form className="stack kit-form" onSubmit={submit}>
            {action === "catalog" && (
              <>
                <label>
                  类别
                  <select name="type">
                    <option value="container">
                      已拥有的容器，登记一件实物
                    </option>
                    <option value="part">硬件品类，仅加入采购目录</option>
                  </select>
                </label>
                <label>
                  唯一名称与规格
                  <input
                    required
                    name="name"
                    maxLength={100}
                    placeholder="如二号饲养箱 120 × 60 × 50 cm"
                  />
                </label>
                <small>
                  已编号的容器可直接关联，请勿重复登记。新硬件品类可在调整套装时选择。
                </small>
              </>
            )}
            {["new", "edit"].includes(action) && (
              <>
                <label>
                  单元名称
                  <input
                    required
                    maxLength={100}
                    name="name"
                    defaultValue={unit?.name}
                  />
                </label>
                <div className="eq-duo">
                  <label>
                    物种或宠物类型
                    <input
                      required
                      maxLength={100}
                      name="species"
                      placeholder="例如东部锦龟"
                      defaultValue={unit?.species}
                    />
                  </label>
                  <label>
                    年龄或阶段
                    <input
                      name="age"
                      required
                      maxLength={100}
                      placeholder="成年、幼体或具体年龄"
                      defaultValue={unit?.age}
                    />
                  </label>
                  <label>
                    数量
                    <input
                      required
                      name="count"
                      type="number"
                      min={1}
                      max={500}
                      defaultValue={unit?.count ?? 1}
                    />
                  </label>
                  <label>
                    用途
                    <select
                      name="purpose"
                      defaultValue={unit?.purpose ?? "bench"}
                    >
                      <option value="bench">空缸联调</option>
                      <option value="living">正式饲养规划</option>
                      <option value="occupied">当前饲养中</option>
                    </select>
                  </label>
                </div>
                <label>
                  关联现有容器
                  <select
                    name="container"
                    required
                    defaultValue={unit?.container ?? ""}
                  >
                    <option value="">请先在设备台账编号</option>
                    {containers.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.model} · {a.id}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="kit-size">
                  {["长", "宽", "高"].map((v, i) => {
                    const name = (["length", "width", "height"] as const)[i];
                    return (
                      <label key={name}>
                        {v}（cm）
                        <input
                          type="number"
                          step="0.1"
                          name={name}
                          required
                          min={0.1}
                          max={100000}
                          defaultValue={unit?.[name]}
                        />
                      </label>
                    );
                  })}
                </div>
                <label>
                  环境类别
                  <select name="habitat" defaultValue={unit?.habitat ?? "auto"}>
                    {Object.entries(habitats).map(([key, v]) => (
                      <option key={key} value={key}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <small>
                  本地分类器根据物种名称匹配环境，结合年龄、数量和已有硬件生成建议。重新生成会覆盖草稿中的人工调整。
                </small>
              </>
            )}
            {action === "revise" && k && (
              <>
                <h3>选用、备用与工具</h3>
                {assets
                  .filter((a) => a.id !== k.unit.container)
                  .map((a) => (
                    <label className="flow between" key={a.id}>
                      {a.model} · {a.id}
                      <select
                        name={a.id}
                        defaultValue={
                          k.parts.find((p) => p.asset === a.id)?.role ?? ""
                        }
                      >
                        <option value="">不关联</option>
                        {Object.entries(roles).map(([v, l]) => (
                          <option key={v} value={v}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                <h3>关联已购记录</h3>
                {stock.orders
                  .filter((o) => o.in_transit)
                  .map((o) => (
                    <label className="tick" key={o.id}>
                      <input
                        type="checkbox"
                        name="pending"
                        value={o.id}
                        defaultChecked={k.pending.includes(o.id)}
                      />
                      {o.reference}
                    </label>
                  ))}
                <h3>增购数量</h3>
                {stock.plans
                  .filter((p) => !p.deferred)
                  .map((p) => (
                    <label className="flow between" key={p.id}>
                      {p.name}
                      <input
                        type="number"
                        name={p.id}
                        min={0}
                        max={500}
                        defaultValue={
                          k.needs.find((x) => x.plan === p.id)?.qty ?? 0
                        }
                      />
                    </label>
                  ))}
              </>
            )}
            {order && k && (
              <>
                <label>
                  实际型号
                  <input
                    required
                    maxLength={100}
                    name="model"
                    defaultValue={
                      k.pending.includes(order.id)
                        ? order.reference
                        : plan(order.plan_id)?.name
                    }
                  />
                </label>
                <label>
                  本次入库量
                  <input
                    type="number"
                    required
                    name="qty"
                    min={1}
                    max={order.in_transit}
                    defaultValue={order.in_transit}
                  />
                </label>
                <label>
                  本次合计实付（元）
                  <input
                    type="number"
                    name="paid"
                    min={0}
                    step=".01"
                    required
                  />
                </label>
              </>
            )}
            {action === "issue" && k && (
              <>
                <p>只下发以下内部采购任务，不会付款或启用设备。</p>
                {k.needs.map((n) => (
                  <b key={n.plan}>
                    {plan(n.plan)?.name} × {n.qty}
                  </b>
                ))}
                {!k.needs.length && <p>全部复用，无新增采购。</p>}
                <label className="tick">
                  <input type="checkbox" required />
                  已清点可复用库存并核实采购数量
                </label>
              </>
            )}
            {action === "activate" && (
              <label className="tick">
                <input required type="checkbox" />
                已核实饲养空间和实物。将从今天登记选用设备和容器的首次启用或领用日期。
              </label>
            )}
            {action === "pause" && (
              <p>暂停台账中的套装，现场设备需单独处理。</p>
            )}
            {error && (
              <p className="note bad" role="alert">
                {error}
              </p>
            )}
            <button className="major" disabled={busy}>
              {busy
                ? "正在保存…"
                : ["new", "edit"].includes(action)
                  ? "生成硬件套装"
                  : "确认保存"}
            </button>
          </form>
        </Modal>
      )}
    </section>
  );
}
