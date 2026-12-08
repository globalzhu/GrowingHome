import React, { useState } from "react";
import { type Row, Result, Tabs, useRead } from "./SupportCommon";
import { type HomeDesk, species, Selection } from "./ResidentCommon";
import {
  type FeedData,
  availableSpecies,
  Breakdown,
  grantFor,
  historical,
  ProductEditor,
} from "./FeedingCommon";
import {
  Bind,
  limits,
  missing,
  Permission,
  TemplateEditor,
  timeline,
} from "./FeedingForms";
import "./support.css";
import "./resident.css";
import "./feeding.css";

type Display = {
  desk: HomeDesk;
  data: FeedData;
  recent: string;
  show: (kind: Mode, row?: Row) => void;
};
type Mode = "product" | "authorize" | "template" | "bind";
function Products({ desk, data, recent, show }: Display) {
  const canEdit = desk.role !== "vet";
  const [group, select] = useState(""),
    [q, type] = useState("");
  const items = data.products
    .filter(
      (p) =>
        p.kind === "meal" &&
        (!group || p.species === group) &&
        [p.name, p.id].join(" ").toLowerCase().includes(q.trim().toLowerCase()),
    )
    .sort((a, b) => Number(b.id === recent) - Number(a.id === recent));
  return (
    <>
      <div className="feed-title stack">
        <div className="flow between">
          <h2>饲料管理</h2>
          {canEdit ? (
            <button onClick={() => show("product")}>＋ 新增饲料</button>
          ) : (
            <span>兽医只读</span>
          )}
        </div>
        <p>
          登记饲料和适用物种后，请到养护餐表逐只授权，设置用餐时间、克数和备餐方式。
        </p>
      </div>
      <div className="stack pane">
        <div className="feed-filter">
          <label>
            查找饲料
            <input
              type="search"
              value={q}
              onChange={(e) => type(e.target.value)}
              placeholder="名称或编号"
            />
          </label>
          <label>
            物种筛选
            <select value={group} onChange={(e) => select(e.target.value)}>
              <option value="">全部物种</option>
              {availableSpecies(data).map((s) => (
                <option key={s} value={s}>
                  {species(s)}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <div className="flow between">
        <small>共 {items.length} 项</small>
        <button
          className="flat"
          onClick={() => desk.go?.("养护餐表", desk.selectedId)}
        >
          前往养护餐表
        </button>
      </div>
      {!items.length && (
        <p className="empty">
          {!data.products.some((p) => p.kind === "meal")
            ? "尚未建立自定义饲料。标准餐表仍按住户福利策略运行。"
            : "没有符合条件的饲料。"}
        </p>
      )}
      <div className="feed-grid">
        {items.map((p) => (
          <article className="pane stack" key={p.id}>
            <div className="flow between">
              <div className="flow">
                <span className="pill neutral">{species(p.species)}</span>
                <span className={p.listed ? "pill" : "pill attn"}>
                  {p.listed ? "可供排期" : "暂停排期"}
                </span>
              </div>
            </div>
            <div className="stack tight">
              <h3>{p.name}</h3>
              <small>编号 {p.id}</small>
            </div>
            {canEdit && (
              <button onClick={() => show("product", p)}>编辑饲料</button>
            )}
          </article>
        ))}
      </div>
    </>
  );
}
function Grants({ desk, data, pet, show }: Display & { pet: Row }) {
  const available = data.products.filter(
    (p) =>
      p.kind === "meal" &&
      (p.species === pet.species || grantFor(data, pet.id, p.id)?.allowed),
  );
  return (
    <>
      <div className="flow between">
        <h2>饲料授权 · {pet.name}</h2>
        <button className="flat" onClick={() => desk.go?.("饲料管理", pet.id)}>
          查看饲料管理
        </button>
      </div>
      <p className="muted">
        请核对住户的饮食限制。只有已授权且可供排期的饲料能加入新餐表。执行时仍需满足休养和福利限制。
      </p>
      {!available.length && (
        <p className="empty">这个物种尚未配置饲料，请先由运营或管理员添加。</p>
      )}
      <div className="feed-grid">
        {available.map((p) => {
          const enabled = grantFor(data, pet.id, p.id)?.allowed;
          return (
            <article key={p.id} className="stack pane">
              <div className="flow between">
                <strong>{species(p.species)}</strong>
                <div className="flow">
                  {p.species !== pet.species && (
                    <span className="pill bad">物种已变更</span>
                  )}
                  {!p.listed && <span className="pill attn">暂停排期</span>}
                  <span className={enabled ? "pill" : "pill neutral"}>
                    {enabled ? "已授权" : "未授权"}
                  </span>
                </div>
              </div>
              <div className="stack tight">
                <h3>{p.name}</h3>
                <small>编号 {p.id}</small>
              </div>
              {desk.role !== "operations" && pet.health !== "departed" && (
                <button
                  className={enabled ? "" : "major"}
                  onClick={() => show("authorize", p)}
                >
                  {enabled ? "撤销授权" : "授权使用"}
                </button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
function Templates({ desk, data, pet, show, recent }: Display & { pet: Row }) {
  const editor = desk.role !== "operations",
    editable = editor && pet.health !== "departed";
  const meals = data.products.some(
    (p) => p.kind === "meal" && p.listed && p.species === pet.species,
  );
  const templates = data.templates
    .filter((t) => t.species === pet.species)
    .sort((a, b) => Number(b.id === recent) - Number(a.id === recent));
  const { start, end } = limits(data, pet);
  return (
    <>
      <div className="flow between">
        <h2>{species(pet.species)} · 每日模板</h2>
        {editor && (
          <button
            className="major"
            disabled={!meals}
            onClick={() => show("template")}
          >
            新增餐表模板
          </button>
        )}
      </div>
      <small>每天按 UTC 时间执行，湿粮和鲜食在餐前 30 分钟转为现场任务。</small>
      {editor && !meals && (
        <p className="note attn">
          请先由运营或管理员为该物种启用可供排期的饲料。
        </p>
      )}
      {!templates.length && <p className="empty">尚无适用于该物种的模板。</p>}
      {editor && start > end && (
        <p className="note attn">
          未来 90 天已排至最后可选日期，暂时不能新增排期。
        </p>
      )}
      <div className="feed-grid">
        {templates.map((t) => {
          const archive = historical(t);
          const gaps = archive ? [] : missing(data, pet, t);
          return (
            <article key={t.id} className="stack pane">
              <div className="stack tight">
                <h3>{t.name}</h3>
                <small>
                  {t.id} · 每日 {t.meals.length} 餐 · 合计{" "}
                  {t.meals.reduce((n: number, r: Row) => n + r.grams, 0)} 克
                </small>
              </div>
              <Breakdown data={data} template={t} />
              {gaps.length > 0 && (
                <p className="note attn">
                  {gaps.map((g) => g.name + "（" + g.why + "）").join("、")}
                </p>
              )}
              {editor && !archive && (
                <div className="actions flow">
                  <button disabled={!meals} onClick={() => show("template", t)}>
                    复制为新模板
                  </button>
                  {editable && (
                    <button
                      className="major"
                      disabled={!!gaps.length || start > end}
                      onClick={() => show("bind", t)}
                    >
                      安排餐表
                    </button>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
function Schedule({
  desk,
  data,
  pet,
  section,
}: Display & { pet: Row; section: (k: string) => void }) {
  const history = timeline(data, pet.id);
  const now = history.find((b) => b.effective_day <= data.today);
  const current = history
    .filter((b) => b.effective_day > data.today || b === now)
    .reverse();
  const previous = history.filter(
    (b) => b.effective_day <= data.today && b !== now,
  );
  const name = (b: Row) => data.templates.find((t) => t.id === b.template_id);
  return (
    <>
      <div className="flow between">
        <h2>{pet.name} · 生效安排</h2>
        <small>今天 {data.today} UTC</small>
      </div>
      {!now && (
        <p className="note">
          当前沿用标准餐表，实际执行取决于住户状态和福利策略。
        </p>
      )}
      <div className="feed-grid">
        {current.map((b) => {
          const t = name(b);
          return (
            <article key={b.id} className="pane stack">
              <div className="flow between">
                <span className={b === now ? "pill" : "pill attn"}>
                  {b === now ? "当前生效" : "待生效"}
                </span>
                <small>{b.effective_day} 起 · UTC</small>
              </div>
              <h3>{t?.name ?? b.template_id}</h3>
              {t && (
                <>
                  <Breakdown template={t} data={data} />
                  {!historical(t) && missing(data, pet, t).length > 0 && (
                    <p className="note attn">
                      部分饲料暂停排期或未授权，请复核饲料授权和备餐安排。
                    </p>
                  )}
                </>
              )}
            </article>
          );
        })}
      </div>
      {!!previous.length && (
        <details className="pane">
          <summary>历史排期 · {previous.length} 条</summary>
          {previous.map((b) => (
            <p key={b.id}>
              {b.effective_day} · {name(b)?.name ?? b.template_id}
              {name(b) && historical(name(b)!) && " · 仅历史"}
            </p>
          ))}
        </details>
      )}
      <div className="flow actions">
        <button onClick={() => section("templates")}>查看同物种模板</button>
        {desk.role !== "operations" && (
          <button onClick={() => desk.go?.("正餐安排", pet.id)}>
            查看正餐安排
          </button>
        )}
      </div>
    </>
  );
}
function Page({ desk }: { desk: HomeDesk }) {
  const source = useRead(desk, "feedingDesk");
  const [target, pick] = useState(desk.selectedId ?? ""),
    [area, section] = useState("grants"),
    [notice, tell] = useState(""),
    [recent, pin] = useState(""),
    [form, open] = useState<{ mode: Mode; row?: Row }>();
  const data = source.data as FeedData | undefined;
  const pet =
    data?.pets.find((r) => r.id === target) ??
    data?.pets.find((r) => r.health !== "departed") ??
    data?.pets[0];
  const show = (mode: Mode, row?: Row) => open({ mode, row });
  const close = () => open(undefined);
  const done = (text: string, id?: string) => {
    if (form?.mode === "bind") section("schedule");
    if (id) pin(id);
    tell(text);
    close();
    source.again();
  };
  const common = { desk, data: data!, recent, show },
    props = { desk, data: data!, close, done };
  return (
    <>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source}>
        {data &&
          (desk.tab === "饲料管理" ? (
            <Products {...common} />
          ) : pet ? (
            <>
              <Selection
                items={data.pets}
                row={pet}
                choose={(v) => {
                  pick(v);
                  tell("");
                }}
              />
              <div className="flow between">
                <small>
                  {desk.role === "operations"
                    ? "运营只读"
                    : pet.health === "departed"
                      ? "住户已离园，仅供查阅"
                      : "当前仅调整 " + pet.name + " 的授权和排期"}
                </small>
                {desk.role !== "operations" && (
                  <button
                    className="flat"
                    onClick={() => desk.go?.("福利管理", pet.id)}
                  >
                    查看福利预算
                  </button>
                )}
              </div>
              <Tabs
                items={{
                  grants: "饲料授权",
                  templates: "餐表模板",
                  schedule: "生效安排",
                }}
                label="养护餐表"
                selected={area}
                onSelect={(v) => {
                  section(v);
                  tell("");
                }}
              />
              {area === "grants" ? (
                <Grants {...common} pet={pet} />
              ) : area === "templates" ? (
                <Templates {...common} pet={pet} />
              ) : (
                <Schedule {...common} pet={pet} section={section} />
              )}
            </>
          ) : (
            <p className="empty">请先在住户档案中登记住户。</p>
          ))}
      </Result>
      {form &&
        data &&
        (form.mode === "product" ? (
          <ProductEditor {...props} row={form.row} />
        ) : (
          pet &&
          (form.mode === "template" ? (
            <TemplateEditor {...props} pet={pet} copy={form.row} />
          ) : form.mode === "authorize" ? (
            <Permission {...props} pet={pet} product={form.row!} />
          ) : (
            <Bind {...props} pet={pet} template={form.row!} />
          ))
        ))}
    </>
  );
}
export function FeedingDesk(desk: HomeDesk) {
  return (
    <div className="support residents feeding stack">
      {["admin", "vet", "operations"].includes(desk.role) ? (
        <Page desk={desk} />
      ) : (
        <p role="alert">当前角色不能访问餐表。</p>
      )}
    </div>
  );
}
