import React, { useState } from "react";
import {
  type Desk,
  type Row,
  Fields,
  Modal,
  Result,
  money,
  stamp,
  useRead,
} from "./SupportCommon";
import { useChange } from "./ResidentCommon";
const errors: Record<string, string> = {
  GOOD_VERSION_CONFLICT:
    "商品、库存或上架状态已变化，请关闭后刷新再操作。新建时请检查编号是否重复。",
  INVALID_GOOD_ID:
    "编号须以小写字母开头，仅限小写字母、数字和短横线，共 2 至 48 位。",
  INVALID_GOOD_NAME: "请核对名称，避免填写联系方式、地址或隐私信息。",
  INVALID_WISH_TARGET: "请核对心愿份数和筹集目标。",
  WISH_COMMITTED: "心愿已有人预占或出资，不能改名或调价。",
  GOOD_LOCKED: "商品进度已更新，当前状态不能再修改。",
  RESIDENT_DEPARTED: "该住户已离园，无法新增或调整心愿。",
  STOCK_RANGE: "请核对库存。可用量与预留量合计不能超过 100 万件。",
  PHYSICAL_ONLY: "只有实物可以调整库存。",
  IDEMPOTENCY_CONFLICT: "请求内容已变化，请核对最新记录。",
};
type Done = (good: Row, message: string) => void;
type Base = { desk: Desk; close: () => void };
type Props = Base & { r: Row; done: Done };
function cents(value: string) {
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(value)) return 0;
  const [integer, fraction = ""] = value.split(".");
  return Number(integer) * 100 + Number(fraction.padEnd(2, "0"));
}

export function Editor({
  desk,
  r,
  close,
  done,
  pets,
}: { pets: Row[] } & Props) {
  const fresh = !r.id,
    wish = r.kind === "wish";
  const [auto] = useState(
    () => (wish ? "wish-" : "item-") + crypto.randomUUID().slice(0, 12),
  );
  const [code, identify] = useState<string>(r.id ?? ""),
    [name, rename] = useState<string>(r.name ?? ""),
    [pet, assign] = useState<string>(r.pet ?? ""),
    [raw, price] = useState(fresh ? "" : (r.price / 100).toFixed(2)),
    [count, setStock] = useState(fresh ? "" : String(r.stock)),
    [listed, list] = useState(false);
  const id = code.trim() || auto,
    minor = cents(raw),
    quantity = Number(count),
    target = minor * quantity;
  const validID = /^[a-z][a-z0-9-]{1,47}$/.test(id);
  const validPrice = minor >= 1 && minor <= 1000000;
  const validStock =
    count !== "" &&
    Number.isInteger(quantity) &&
    quantity >= (wish ? 1 : 0) &&
    quantity <= (wish ? 10000 : 1000000);
  const validTarget = !wish || target <= 2000000000;
  const ok =
    validID &&
    name.trim() &&
    validPrice &&
    validTarget &&
    (!fresh || validStock) &&
    (!wish || pet) &&
    (fresh || r.name !== name.trim() || r.price !== minor);
  const { save, feedback } = useChange(
    desk,
    (value) =>
      done(
        value,
        fresh
          ? listed
            ? "已创建并上架。"
            : "已创建，当前未上架。"
          : "已保存商品信息。",
      ),
    errors,
  );
  const title = (fresh ? "新增" : "编辑") + (wish ? "心愿" : "实物");
  return (
    <Modal title={title} close={close} busy={desk.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ok) return;
          save(
            "saveGood",
            {
              version: r.version ?? 0,
              name: name.trim(),
              price: minor,
              ...(fresh
                ? {
                    kind: r.kind,
                    stock: quantity,
                    listed,
                    ...(wish ? { pet } : {}),
                  }
                : {}),
            },
            id,
            true,
          );
        }}
      >
        {fresh && wish && (
          <label>
            所属住户
            <select
              required
              value={pet}
              onChange={(e) => assign(e.target.value)}
            >
              <option value="">选择未离园住户</option>
              {pets
                .filter((p) => p.health !== "departed")
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.id}
                  </option>
                ))}
            </select>
          </label>
        )}
        <label>
          {wish ? "心愿名称" : "商品名称"}
          <input
            type="text"
            required
            maxLength={80}
            value={name}
            onChange={(e) => rename(e.target.value)}
            placeholder={wish ? "如 小屋攀爬架" : "如 园区明信片"}
          />
        </label>
        <label>
          {wish ? "每份金额（美元）" : "单价（美元）"}
          <input
            required
            type="text"
            inputMode="decimal"
            placeholder="0.00"
            value={raw}
            onChange={(e) => price(e.target.value)}
          />
        </label>
        {raw && !validPrice && (
          <p role="alert">请输入 0.01 至 10,000 美元，最多两位小数。</p>
        )}
        {fresh ? (
          <label>
            {wish ? "目标份数" : "初始库存（件）"}
            <input
              type="number"
              inputMode="numeric"
              min={wish ? 1 : 0}
              max={wish ? 10000 : 1000000}
              step={1}
              required
              value={count}
              onChange={(e) => setStock(e.target.value)}
            />
          </label>
        ) : (
          <small>
            编号 {r.id} · 当前单价 {money(r.price)}。调价只影响新订单。
          </small>
        )}
        {wish && (
          <>
            {validPrice &&
              validStock &&
              (validTarget ? (
                <p className="note">
                  筹集目标 {money(target)} · 共 {quantity} 份
                </p>
              ) : (
                <p role="alert">筹集目标不能超过 2,000 万美元。</p>
              ))}
            <small>
              份数和住户创建后固定。有人预占或出资后，名称和单价也会锁定。
            </small>
          </>
        )}
        {fresh && (
          <>
            <details>
              <summary>自定义商品编号（选填）</summary>
              <label>
                商品编号
                <input
                  autoCapitalize="none"
                  autoCorrect="off"
                  placeholder={auto}
                  maxLength={48}
                  value={code}
                  onChange={(e) => identify(e.target.value)}
                />
              </label>
              <small>留空自动生成。编号创建后不能修改。</small>
            </details>
            {!validID && <p role="alert">{errors.INVALID_GOOD_ID}</p>}
            <label className="tick">
              <input
                type="checkbox"
                checked={listed}
                onChange={(e) => list(e.target.checked)}
              />
              创建后立即上架
            </label>
          </>
        )}
        {feedback}
        <button className="major" disabled={!ok || desk.busy}>
          {fresh ? "确认创建" : "保存修改"}
        </button>
      </form>
    </Modal>
  );
}
export function Listing({ desk, r, close, done }: Props) {
  const title = r.listed ? "下架" : "上架";
  const { save, feedback } = useChange(
    desk,
    (value) => done(value, "已" + title + "。"),
    errors,
  );
  return (
    <Modal title={title + "确认"} close={close} busy={desk.busy}>
      <h3>{r.name}</h3>
      <Fields
        entries={[
          [r.kind === "wish" ? "每份金额" : "单价", money(r.price)],
          ["当前可用", r.stock],
          ["待支付预留", r.reserved],
        ]}
      />
      <p className="note">
        {r.listed
          ? "下架后不再接收新订单。已预留的订单可在有效期内继续付款。"
          : r.stock === 0
            ? "当前可用库存为零。上架后仍需补货才能售卖。"
            : "上架后会在商城展示，用户可按当前价格下单。"}
      </p>
      {feedback}
      <button
        className={r.listed ? "danger" : "major"}
        disabled={desk.busy}
        onClick={() =>
          save(
            "setGoodListing",
            { version: r.version, listed: !r.listed },
            r.id,
            true,
          )
        }
      >
        确认{title}
      </button>
    </Modal>
  );
}

export function Adjust({ desk, r, close, done }: Props) {
  const [direction, change] = useState(1),
    [qty, set] = useState(""),
    [reason, explain] = useState("");
  const max = direction > 0 ? 1000000 - r.stock - r.reserved : r.stock;
  const n = Number(qty),
    valid = Number.isInteger(n) && n >= 1 && n <= max;
  const delta = direction * n;
  const { save, feedback } = useChange(
    desk,
    (value) => done(value, "已调整库存并登记流水。"),
    errors,
  );
  return (
    <Modal title="调整库存" close={close} busy={desk.busy}>
      <h3>{r.name}</h3>
      <small>
        可用 {r.stock} 件 · 待支付预留 {r.reserved} 件
      </small>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || !reason.trim()) return;
          save(
            "adjustStock",
            { version: r.version, delta, reason: reason.trim() },
            r.id,
            true,
          );
        }}
      >
        <label>
          调整方向
          <select
            value={direction}
            onChange={(e) => change(Number(e.target.value))}
          >
            <option value="1">增加库存</option>
            <option value="-1">减少库存</option>
          </select>
        </label>
        <label>
          调整数量（件）
          <input
            type="number"
            inputMode="numeric"
            step={1}
            min={1}
            max={max}
            required
            value={qty}
            onChange={(e) => set(e.target.value)}
          />
        </label>
        {valid ? (
          <p className="note">调整后可用 {r.stock + delta} 件，预留量不变。</p>
        ) : (
          <small>
            本次最多可{direction > 0 ? "增加" : "减少"} {max} 件。
          </small>
        )}
        <label>
          调整原因
          <textarea
            required
            maxLength={200}
            value={reason}
            onChange={(e) => explain(e.target.value)}
            placeholder="说明入库、盘点或损耗情况，请勿填写个人信息。"
          />
        </label>
        {feedback}
        <button
          className={direction > 0 ? "major" : "danger"}
          disabled={!valid || !reason.trim() || desk.busy}
        >
          确认调整
        </button>
      </form>
    </Modal>
  );
}
const labels: Record<string, string> = {
  opening: "期初库存",
  adjust: "人工调整",
  reserve: "订单预留",
  release: "预留释放",
  sale: "支付确认",
};
const roles: Record<string, string> = {
  operations: "运营",
  admin: "管理员",
  system: "系统",
  member: "用户",
  migration: "历史导入",
  worker: "系统",
  customer: "用户",
  sandbox: "模拟支付",
};
const movementReasons: Record<string, string> = {
  "member-cancel": "用户取消订单",
  expired: "订单逾期未支付",
  "account-deletion": "账号注销",
  "resident-departed": "住户已离园",
  migration: "历史库存导入",
};
export function History({ desk, r, close }: Base & { r: Row }) {
  const source = useRead(desk, "stockHistory", {}, r.id);
  const unit = r.kind === "wish" ? "份" : "件";
  return (
    <Modal title="库存流水" close={close} busy={desk.busy}>
      <h3>{r.name}</h3>
      <small>
        数量表示可用库存的变化。订单预留时已扣减，支付确认不会重复扣减。
      </small>
      <Result source={source} empty="暂时没有库存流水。">
        {source.data?.items.map((x: Row) => (
          <article className="panel-part stack tight" key={x.id}>
            <div className="flow between">
              <strong>{labels[x.kind] ?? "库存记录"}</strong>
              <span
                className={
                  "pill " +
                  (x.delta < 0 ? "attn" : x.delta === 0 ? "neutral" : "")
                }
              >
                {x.delta > 0 ? "+" : ""}
                {x.delta} {unit}
              </span>
            </div>
            <p>
              结余 {x.balance} {unit}
              {x.kind === "sale" ? " · 已支付 " + x.quantity + " " + unit : ""}
            </p>
            {x.reason && (
              <p className="copy">
                {x.kind === "adjust"
                  ? x.reason
                  : (movementReasons[x.reason] ?? "系统更新")}
              </p>
            )}
            {x.order_id && <small>订单 {x.order_id}</small>}
            <small>
              {roles[x.actor] ?? "系统"} · {stamp(x.ts)}
            </small>
          </article>
        ))}
      </Result>
    </Modal>
  );
}
