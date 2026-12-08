import React, { useEffect, useRef, useState } from "react";
import {
  type Desk,
  type Row,
  money,
  Result,
  Tabs,
  useRead,
} from "./SupportCommon";
import { Adjust, Editor, History, Listing } from "./CatalogueForms";
import "./support.css";
import "./catalogue.css";
type Mode = "edit" | "listing" | "adjust" | "history";
type Props = Desk & { go: (tab: string) => void };
const states: Record<string, string> = {
  funded: "已筹满",
  ordered: "已采购",
  arrived: "已到货",
  opened: "已开箱",
  closed: "已结束",
};
function Kind({ wish }: { wish: boolean }) {
  return (
    <div className={"cat-symbol " + (wish ? "wish" : "")} aria-hidden="true">
      <svg
        viewBox="0 0 36 36"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {wish ? (
          <>
            <path d="M6 17v13h24V17M4 12h28v5H4zM18 12v18" />
            <path d="M18 12C13-1 5 6 9 10c2 2 6 2 9 2ZM18 12c5-13 13-6 9-2-2 2-6 2-9 2Z" />
          </>
        ) : (
          <>
            <path d="m5 11 13-7 13 7v15l-13 7-13-7zM5 11l13 7 13-7M18 18v15M12 7l13 7v5" />
            <path d="m9 22 4 2" />
          </>
        )}
      </svg>
    </div>
  );
}
function GoodCard({
  r,
  pet,
  edit,
  choose,
}: {
  r: Row;
  pet?: Row;
  edit: boolean;
  choose: (mode: Mode) => void;
}) {
  const wish = r.kind === "wish",
    open = r.state === "open",
    modifiable = edit && open && (!wish || pet?.health !== "departed"),
    locked = wish && (r.reserved > 0 || r.funded > 0 || r.sold > 0);
  const badge = !open
    ? states[r.state]
    : !r.listed
      ? "已下架"
      : r.stock === 0
        ? "已售罄"
        : "已上架";
  const unit = wish ? "份" : "件";
  return (
    <article className="pane stack cat-card">
      <div className="flow">
        <Kind wish={wish} />
        <div className="stack tight stretch">
          <div className="flow between">
            <small>
              {wish ? (pet?.name ?? r.pet) + " 的心愿" : "实物商品"}
            </small>
            <span
              className={
                "pill " +
                (open && r.listed ? (r.stock ? "" : "attn") : "neutral")
              }
            >
              {badge}
            </span>
          </div>
          <h3>{r.name}</h3>
        </div>
      </div>
      <div className="flow between">
        <strong className="cat-price">
          {money(r.price)} <small>/ {unit}</small>
        </strong>
        <small>{r.id}</small>
      </div>
      {wish && (
        <div className="stack tight">
          <div className="flow between">
            <span>已筹 {money(r.funded)}</span>
            <small>目标 {money(r.target)}</small>
          </div>
          <progress
            aria-label="心愿筹集进度"
            max={Math.max(1, r.target)}
            value={r.funded}
          />
        </div>
      )}
      <div className="cat-counts">
        {(["可用", "待支付预留", "已支付"] as const).map((label, i) => (
          <div key={label}>
            <small>{label}</small>
            <strong>
              {[r.stock, r.reserved, r.sold][i]} {unit}
            </strong>
          </div>
        ))}
      </div>
      {modifiable && locked && (
        <small>已有预留或出资，名称和价格已锁定。</small>
      )}
      <div className="cat-tools">
        {modifiable && !locked && (
          <button onClick={() => choose("edit")}>编辑与调价</button>
        )}
        {modifiable && !wish && (
          <button onClick={() => choose("adjust")}>调整库存</button>
        )}
        <button onClick={() => choose("history")}>库存流水</button>
        {modifiable && (
          <button
            className={r.listed ? "" : "major"}
            onClick={() => choose("listing")}
          >
            {r.listed ? "下架" : "上架"}
          </button>
        )}
      </div>
    </article>
  );
}

function Goods({ desk }: { desk: Props }) {
  const source = useRead(desk, "catalogueDesk");
  const [filter, select] = useState("all"),
    [term, search] = useState(""),
    [form, show] = useState<{ mode: Mode; row: Row }>(),
    [notice, message] = useState(""),
    [recent, highlight] = useState("");
  const data: Row[] = source.data?.items ?? [],
    pets: Row[] = source.data?.pets ?? [];
  const edit = ["operations", "admin"].includes(desk.role);
  const pet = (r: Row) => pets.find((p) => p.id === r.pet);
  const rows = data
    .filter(
      (r) =>
        (filter === "all" ||
          r.kind === filter ||
          (filter === "unlisted" && !r.listed && r.state === "open")) &&
        [r.name, r.id, pet(r)?.name]
          .join(" ")
          .toLowerCase()
          .includes(term.trim().toLowerCase()),
    )
    .sort((a, b) => Number(b.id === recent) - Number(a.id === recent));
  const done = (r: Row, text: string) => {
    show(undefined);
    message(r.name + " · " + text);
    highlight(r.id);
    search("");
    if (
      (filter === "unlisted" && r.listed) ||
      (filter !== "all" && filter !== "unlisted" && filter !== r.kind)
    )
      select("all");
    source.again();
  };
  const props = form && {
    desk,
    r: form.row,
    done,
    close: () => show(undefined),
  };
  return (
    <>
      <div className="cat-head stack">
        <div className="flow between">
          <div className="stack tight">
            <h2>实物与心愿</h2>
            <span>价格以美元计，预留量已从可用库存扣除。</span>
          </div>
          {!edit && <strong>财务只读</strong>}
        </div>
        {edit && (
          <div className="cat-tools">
            <button
              disabled={!source.data}
              onClick={() => show({ mode: "edit", row: { kind: "physical" } })}
            >
              ＋ 新增实物
            </button>
            <button
              disabled={!source.data}
              onClick={() => show({ mode: "edit", row: { kind: "wish" } })}
            >
              ＋ 新增心愿
            </button>
          </div>
        )}
      </div>
      <div className="stack cat-filters">
        <input
          aria-label="查找商品"
          type="search"
          value={term}
          placeholder="查找商品、编号或住户"
          onChange={(e) => {
            search(e.target.value);
            message("");
          }}
        />
        <Tabs
          label="商品筛选"
          selected={filter}
          items={{
            all: "全部",
            physical: "实物",
            wish: "心愿",
            unlisted: "已下架",
          }}
          onSelect={(value) => {
            select(value);
            message("");
          }}
        />
      </div>
      <div className="flow between">
        <small>共 {rows.length} 项</small>
        {edit && (
          <div className="flow">
            <button className="flat" onClick={() => desk.go("实物履约")}>
              前往实物履约
            </button>
            <button className="flat" onClick={() => desk.go("心愿开箱")}>
              前往心愿开箱
            </button>
          </div>
        )}
      </div>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source} empty="暂未创建商品。">
        {data.length > 0 && !rows.length && (
          <p className="empty">没有匹配的商品。</p>
        )}
        <div className="cat-grid">
          {rows.map((r) => (
            <GoodCard
              r={r}
              pet={pet(r)}
              key={r.id}
              edit={edit}
              choose={(mode) => show({ mode, row: r })}
            />
          ))}
        </div>
      </Result>
      {props &&
        form &&
        (form.mode === "history" ? (
          <History {...props} />
        ) : (
          edit &&
          (form.mode === "edit" ? (
            <Editor {...props} pets={pets} />
          ) : form.mode === "adjust" ? (
            <Adjust {...props} />
          ) : (
            <Listing {...props} />
          ))
        ))}
    </>
  );
}
export function CatalogueDesk(desk: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const nav = ref.current?.closest("main")?.querySelector("nav");
    const tab = nav?.querySelector('button[aria-pressed="true"]');
    if (!nav || !tab) return;
    const b = tab.getBoundingClientRect(),
      n = nav.getBoundingClientRect();
    nav.scrollLeft += b.left - n.left + (b.width - n.width) / 2;
  }, [desk.reload]);
  return (
    <div className="support catalogue stack" ref={ref}>
      {["operations", "finance", "admin"].includes(desk.role) ? (
        <Goods desk={desk} />
      ) : (
        <p role="alert">当前角色无权查看商品管理。</p>
      )}
    </div>
  );
}
