import React, { useState } from "react";
import {
  type Desk,
  type Row,
  Fields,
  Intro,
  Modal,
  Result,
  Search,
  Tabs,
  kind,
  money,
  orderStatus,
  reasonText,
  refundStatus,
  stamp,
  useRead,
  useWrite,
} from "./SupportCommon";

function Balance({ row }: { row: Row }) {
  return (
    <div className="flow">
      <strong>{money(row.amount_minor)}</strong>
      {row.state !== "refunded" || row.refund_state !== "full" ? (
        <span className="pill neutral">{orderStatus(row.state)}</span>
      ) : null}
      {row.refund_state === "partial" && (
        <span className="pill attn">已退 {money(row.refunded_minor)}</span>
      )}
      {row.refund_state === "full" && <span className="pill">已全额退款</span>}
      {row.pending_refund && <span className="pill attn">退款待审批</span>}
    </div>
  );
}
export function RetailSummary({ row }: { row: Row }) {
  return (
    <div className="stack tight physical-order">
      <h3>
        {row.name} × {row.qty}
      </h3>
      <Balance row={row} />
      <small>实物商品行 {row.id}</small>
      {row.cart_id && <small>购物车 {row.cart_id}</small>}
      {row.checkout_refunded_minor != null && row.cart_id && (
        <small>同笔付款累计已退 {money(row.checkout_refunded_minor)}</small>
      )}
      {row.remaining_minor != null && (
        <strong>本行可退余额 {money(row.remaining_minor)}</strong>
      )}
    </div>
  );
}

function RefundEffect({ order, amount }: { order: Row; amount: number }) {
  const shipped = ["shipped", "delivered"].includes(order.state);
  return (
    <div className="note attn stack tight">
      <p>
        {shipped
          ? "商品已发货，退款后保留物流记录，不自动回库。"
          : amount === order.remaining_minor && amount > 0
            ? "批准后取消发货，库存返还 " + order.qty + " 件。"
            : amount > 0 && amount < order.remaining_minor
              ? "本次为部分退款，批准后仍需发货，库存不变。"
              : "审批期间暂停本行发货。发货前全额退款将返还库存，部分退款仍需发货。"}
      </p>
      {order.cart_id && (
        <p>
          同一购物车累计退款超过 $1.00 需管理员审批。
          {amount > 0 && amount <= order.remaining_minor
            ? "含本次共 " + money(order.checkout_refunded_minor + amount) + "。"
            : ""}
        </p>
      )}
    </div>
  );
}

function LineReference({ row }: { row: Row }) {
  return (
    <>
      <small>
        {row.order_kind === "stay"
          ? "周末小住"
          : row.order_kind === "visit"
            ? "探访日门票"
            : row.order_kind === "physical"
              ? "实物商品行"
              : "投喂订单"}{" "}
        {row.order_id}
      </small>
      {row.cart_id && <small>购物车 {row.cart_id}</small>}
    </>
  );
}

export function Orders(desk: Desk) {
  const [q, search] = useState(""),
    [order, select] = useState("");
  const source = useRead(desk, "financeDesk", q ? { q } : {});
  return (
    <>
      <Intro title="历史订单与售后">
        仅核对历史账目，退款从关联工单发起。历史币种与养殖经营账目分开。
      </Intro>
      <Search
        legend="订单或购物车编号"
        placeholder="输入完整或部分编号"
        onSearch={search}
      />
      <Result source={source} empty="没有找到符合条件的订单">
        {source.data?.items.map((o: Row) => (
          <article className="record" key={o.id}>
            <div className="stack tight">
              {o.kind === "physical" ? (
                <>
                  <RetailSummary row={o} />
                  <small>{stamp(o.created_ms)} 下单</small>
                </>
              ) : (
                <>
                  <h3>
                    {o.name} · {kind(o.kind)}
                  </h3>
                  <Balance row={o} />
                  <small>订单 {o.id}</small>
                  <small>
                    餐位 {o.slot} · {stamp(o.created_ms)}
                  </small>
                </>
              )}
            </div>
            <div className="flow">
              <button className="major" onClick={() => select(o.id)}>
                订单详情
              </button>
            </div>
          </article>
        ))}
      </Result>
      {order && <OrderDetail desk={desk} id={order} close={() => select("")} />}
    </>
  );
}
export function OrderDetail({
  desk,
  id,
  close,
}: {
  desk: Desk;
  id: string;
  close: () => void;
}) {
  const source = useRead(desk, "financeOrder", {}, id);
  const o = source.data;
  return (
    <Modal title="订单详情" close={close} busy={desk.busy}>
      <Result source={source}>
        {o && (
          <>
            {o.kind === "physical" ? (
              <>
                <RetailSummary row={o} />
                <Fields
                  entries={[
                    ["下单时间", stamp(o.created_ms)],
                    ["本行已退", money(o.refunded_minor)],
                    ["发货时间", stamp(o.shipped_ms)],
                    ["送达时间", stamp(o.delivered_ms)],
                  ]}
                />
                {o.refund_state === "full" && (
                  <p className="note">
                    {o.state === "refunded"
                      ? "未发货时已全额退款，库存已返还。"
                      : "商品已发货，退款后保留物流记录，不自动回库。"}
                  </p>
                )}
              </>
            ) : (
              <>
                <div className="stack tight">
                  <h3>
                    {o.name} · {kind(o.kind)}
                  </h3>
                  <Balance row={o} />
                </div>
                <Fields
                  entries={[
                    ["订单编号", o.id],
                    ["餐位编号", o.slot],
                    ["下单时间", stamp(o.created_ms)],
                    ["已退款", money(o.refunded_minor)],
                    ["可退余额", money(o.remaining_minor)],
                  ]}
                />
                <div className="stack rule">
                  <h3>履约进度</h3>
                  {o.job ? (
                    <>
                      <Fields
                        entries={[
                          ["任务编号", o.job.id],
                          ["任务状态", orderStatus(o.job.state)],
                          ["计划时间", stamp(o.job.due_ms)],
                          ["履约时间", stamp(o.job.served_ms)],
                          ["回执编号", o.job.receipt_id],
                        ]}
                      />
                      {o.job.cause && (
                        <p className="note attn">{reasonText(o.job.cause)}</p>
                      )}
                    </>
                  ) : (
                    <small>尚未生成履约任务</small>
                  )}
                </div>
              </>
            )}
            <div
              className="stack tight rule"
              role="group"
              aria-label="实际入账"
            >
              <h3>实际入账</h3>
              {o.capture ? (
                <div className="panel-part stack tight">
                  <div className="flow between">
                    <strong>{money(o.capture.amount_minor)}</strong>
                    {o.capture.reason === "legacy" && (
                      <span className="pill attn">旧版账目</span>
                    )}
                    {o.cart_id && (
                      <span className="pill neutral">本商品行分摊</span>
                    )}
                  </div>
                  <p>入账时间 · {stamp(o.capture.ts)}</p>
                  <small>入账编号 {o.capture.id}</small>
                  {o.capture.reason === "legacy" && (
                    <small>
                      此记录来自旧版账目。核实渠道扣款时，请查阅当日对账记录。
                    </small>
                  )}
                </div>
              ) : (
                <small>平台暂无入账记录。</small>
              )}
            </div>
            <div
              className="stack tight rule"
              role="group"
              aria-label="支付回调"
            >
              <h3>支付回调 · {o.payments.length} 条</h3>
              {o.payments.length ? (
                <small>
                  渠道可能重复或跨日通知。核对收款金额和日期时，请以上方入账记录为准。
                </small>
              ) : (
                <small>尚未收到支付回调。</small>
              )}
              {o.payments.map((p: Row) => (
                <div key={p.id}>
                  <p>
                    {p.result === "succeeded"
                      ? "成功回调"
                      : p.result === "failed"
                        ? "失败回调"
                        : "其他回调"}{" "}
                    · {stamp(p.ts)}
                  </p>
                  <small>事件编号 {p.id}</small>
                </div>
              ))}
            </div>
            <div className="stack tight rule">
              <h3>退款记录</h3>
              {!o.transactions.length && <small>暂无实际退款</small>}
              {o.transactions.map((r: Row) => (
                <div className="panel-part" key={r.id}>
                  <strong>
                    {money(r.amount_minor)} · {reasonText(r.reason)}
                  </strong>
                  <p className="tiny">
                    {stamp(r.ts)} · {r.id}
                  </p>
                </div>
              ))}
            </div>
            {o.refunds.length > 0 && (
              <div className="stack rule">
                <h3>申请与审批</h3>
                {o.refunds.map((r: Row) => (
                  <RefundInfo row={r} key={r.id} />
                ))}
              </div>
            )}
          </>
        )}
      </Result>
    </Modal>
  );
}

function RefundInfo({ row: r }: { row: Row }) {
  return (
    <div className="panel-part stack tight">
      <div className="flow between">
        <strong>{money(r.amount_minor)}</strong>
        <span className={r.state === "pending" ? "pill attn" : "pill neutral"}>
          {refundStatus(r.state)}
        </span>
      </div>
      <p className="copy">申请原因 · {r.reason}</p>
      <small>申请于 {stamp(r.created_ms)}</small>
      <small>工单 {r.ticket_id}</small>
      {r.note && <p className="copy">审批意见 · {r.note}</p>}
      {r.reviewed_ms != null && <small>处理于 {stamp(r.reviewed_ms)}</small>}
    </div>
  );
}

function cents(text: string) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(text)) return 0;
  const [whole, decimal = ""] = text.split(".");
  return Number(whole) * 100 + Number(decimal.padEnd(2, "0"));
}
export function RefundRequest({
  desk,
  ticket,
  close,
  done,
}: {
  desk: Desk;
  ticket: Row;
  close: () => void;
  done: () => void;
}) {
  const source = useRead(
    desk,
    "financeOrder",
    {},
    ticket.retail_id ?? ticket.order_id,
  );
  const [text, amount] = useState(""),
    [reason, explain] = useState("");
  const write = useWrite(desk),
    o = source.data,
    n = cents(text);
  return (
    <Modal title="申请退款" close={close} busy={desk.busy}>
      <Result source={source}>
        {o && (
          <>
            {o.kind === "physical" ? (
              <RetailSummary row={o} />
            ) : (
              <Fields
                entries={[
                  ["订单", o.id],
                  ["订单金额", money(o.amount_minor)],
                  ["已退款", money(o.refunded_minor)],
                  ["可退余额", money(o.remaining_minor)],
                ]}
              />
            )}
            {o.pending_refund ? (
              <p className="note attn">已有一笔申请在等待审批。</p>
            ) : o.remaining_minor <= 0 ||
              !(
                o.kind === "physical"
                  ? ["paid", "shipped", "delivered"]
                  : ["served", "paid"]
              ).includes(o.state) ? (
              <p className="note attn">此订单当前无法退款。</p>
            ) : (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!reason.trim() || n < 1 || n > o.remaining_minor) return;
                  write.execute(
                    "requestRefund",
                    ticket.id,
                    { amount_minor: n, reason: reason.trim() },
                    "退款申请已提交。",
                    done,
                  );
                }}
              >
                <label>
                  退款金额（美元）
                  <input
                    placeholder="0.00"
                    inputMode="decimal"
                    autoComplete="off"
                    value={text}
                    onChange={(e) => amount(e.target.value)}
                    required
                  />
                </label>
                <button
                  type="button"
                  onClick={() => amount((o.remaining_minor / 100).toFixed(2))}
                >
                  退还全部余额
                </button>
                {text && (n < 1 || n > o.remaining_minor) && (
                  <p role="alert">
                    请输入不超过 {money(o.remaining_minor)}{" "}
                    的正数，最多两位小数。
                  </p>
                )}
                <label>
                  退款原因
                  <textarea
                    required
                    maxLength={300}
                    value={reason}
                    onChange={(e) => explain(e.target.value)}
                  />
                </label>
                {o.kind === "physical" && <RefundEffect order={o} amount={n} />}
                <small>批准后才会退款。提交申请的会话不能自行审批。</small>
                {write.feedback}
                <button
                  className="major"
                  disabled={
                    desk.busy ||
                    !reason.trim() ||
                    n < 1 ||
                    n > o.remaining_minor
                  }
                >
                  提交退款申请
                </button>
              </form>
            )}
          </>
        )}
      </Result>
    </Modal>
  );
}

export function Refunds(desk: Desk) {
  const [filter, state] = useState("pending"),
    [selected, choose] = useState<Row>(),
    [info, show] = useState("");
  const source = useRead(desk, "refundDesk", filter ? { state: filter } : {});
  return (
    <>
      <Intro title="退款审批">
        同笔付款累计退款超过 {money(source.data?.threshold_minor ?? 100)}{" "}
        需管理员审批。购物车合并计算，提交申请的会话不能自行审批。
      </Intro>
      <Tabs
        label="退款状态"
        items={{
          pending: "待审批",
          approved: "已批准",
          rejected: "已驳回",
          superseded: "已失效",
          "": "全部",
        }}
        selected={filter}
        onSelect={(key) => {
          state(key);
          show("");
        }}
      />
      {info && (
        <p className="note" role="status">
          {info}
        </p>
      )}
      <Result source={source} empty="当前没有符合条件的退款申请">
        {source.data?.items.map((r: Row) => (
          <article className="record" key={r.id}>
            <div className="stack tight">
              <div className="flow">
                <h3>{money(r.amount_minor)}</h3>
                <span
                  className={
                    r.state === "pending" ? "pill attn" : "pill neutral"
                  }
                >
                  {refundStatus(r.state)}
                </span>
                <span className="pill neutral">
                  {r.required_role === "admin" ? "管理员审批" : "财务审批"}
                </span>
              </div>
              <p className="copy">{r.reason}</p>
              <LineReference row={r} />
              <small>申请于 {stamp(r.created_ms)}</small>
            </div>
            <div className="flow">
              <button className="major" onClick={() => choose(r)}>
                {r.can_review && r.state === "pending"
                  ? "处理申请"
                  : "查看申请"}
              </button>
            </div>
          </article>
        ))}
      </Result>
      {selected && (
        <Review
          desk={desk}
          row={selected}
          close={() => choose(undefined)}
          done={(r) => {
            choose(undefined);
            show("退款申请" + refundStatus(r.state) + "。");
            source.again();
          }}
        />
      )}
    </>
  );
}
function Review({
  desk,
  row,
  close,
  done,
}: {
  desk: Desk;
  row: Row;
  close: () => void;
  done: (r: Row) => void;
}) {
  const source = useRead(desk, "financeOrder", {}, row.order_id);
  const write = useWrite(desk),
    order = source.data;
  const [decision, decide] = useState(""),
    [note, comment] = useState(""),
    [confirmed, confirm] = useState(false);
  const r = order?.refunds.find((x: Row) => x.id === row.id);
  return (
    <Modal title="退款申请" close={close} busy={desk.busy}>
      <Result source={source}>
        {order &&
          (r ? (
            <>
              {order.kind === "physical" ? (
                <>
                  <RetailSummary row={order} />
                  {r.state === "pending" && (
                    <RefundEffect order={order} amount={r.amount_minor} />
                  )}
                </>
              ) : (
                <Fields
                  entries={[
                    ["订单编号", order.id],
                    ["订单金额", money(order.amount_minor)],
                    ["订单状态", orderStatus(order.state)],
                    [
                      "履约进度",
                      order.job ? orderStatus(order.job.state) : "暂无任务",
                    ],
                    ["已退款", money(order.refunded_minor)],
                    ["可退余额", money(order.remaining_minor)],
                  ]}
                />
              )}
              <RefundInfo row={r} />
              {r.state === "pending" &&
                (r.can_review ? (
                  <form
                    className="stack rule"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (
                        !decision ||
                        !note.trim() ||
                        (decision === "approved" && !confirmed)
                      )
                        return;
                      write.execute(
                        "reviewRefund",
                        r.id,
                        { decision, note: note.trim() },
                        "已处理。",
                        done,
                      );
                    }}
                  >
                    <label>
                      审批决定
                      <select
                        required
                        value={decision}
                        onChange={(e) => {
                          decide(e.target.value);
                          confirm(false);
                        }}
                      >
                        <option value="">请选择</option>
                        <option value="approved">批准退款</option>
                        <option value="rejected">驳回申请</option>
                      </select>
                    </label>
                    <label>
                      审批意见
                      <textarea
                        required
                        maxLength={300}
                        value={note}
                        onChange={(e) => comment(e.target.value)}
                      />
                    </label>
                    {decision === "approved" && (
                      <label className="tick">
                        <input
                          type="checkbox"
                          required
                          checked={confirmed}
                          onChange={(e) => confirm(e.target.checked)}
                        />
                        已核对订单，确认退还 {money(r.amount_minor)}
                      </label>
                    )}
                    {write.feedback}
                    <button
                      className="major"
                      disabled={
                        desk.busy ||
                        !decision ||
                        !note.trim() ||
                        (decision === "approved" && !confirmed)
                      }
                    >
                      提交审批
                    </button>
                  </form>
                ) : (
                  <p className="note attn">
                    {r.required_role === "admin" && desk.role !== "admin"
                      ? "此金额需要管理员审批。"
                      : "本次登录提交的申请需要其他会话审批。"}
                  </p>
                ))}
            </>
          ) : (
            <p role="alert">申请记录已变化，请返回刷新。</p>
          ))}
      </Result>
    </Modal>
  );
}

export function Reconciliation(desk: Desk) {
  const [day, choose] = useState(""),
    [query, search] = useState(""),
    [only, mismatch] = useState(false),
    [order, select] = useState("");
  const source = useRead(desk, "financeReconciliation", day ? { day } : {}),
    data = source.data,
    write = useWrite(desk);
  const keyword = query.trim().toLowerCase();
  const entries =
    data?.items.filter(
      (r: Row) =>
        (!only || !r.matched) &&
        (!keyword ||
          [r.id, r.order_id, r.cart_id].some((id) =>
            id?.toLowerCase().includes(keyword),
          )),
    ) ?? [];
  function download() {
    if (!data) return;
    write.execute(
      "financeExport",
      "",
      undefined,
      "对账文件已生成。",
      (r) => {
        const link = document.createElement("a");
        const path = URL.createObjectURL(
          new Blob([r.csv], { type: "text/csv;charset=utf-8" }),
        );
        link.href = path;
        link.download = r.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(path), 1000);
      },
      { day: data.day },
    );
  }
  return (
    <>
      <Intro title="沙盒收支核对">
        按 UTC 自然日比对平台与支付渠道的收款和退款。导出文件仅供内部核账。
      </Intro>
      <div className="inline-form">
        <label>
          对账日期（UTC）
          <input
            type="date"
            value={day || data?.day || ""}
            onChange={(e) => {
              choose(e.target.value);
              write.clear();
              mismatch(false);
              search("");
            }}
          />
        </label>
        <button
          onClick={() => {
            choose("");
            write.clear();
            mismatch(false);
            search("");
          }}
        >
          今天
        </button>
        <button
          className="major"
          disabled={!data || desk.busy}
          onClick={download}
        >
          导出 CSV
        </button>
      </div>
      {write.feedback}
      <Result source={source} empty="当天没有交易记录">
        {data && (
          <>
            <div className="summary-grid">
              <div>
                <small>收款</small>
                <strong>{money(data.captured_minor)}</strong>
              </div>
              <div>
                <small>退款</small>
                <strong>{money(data.refunded_minor)}</strong>
              </div>
              <div className="total">
                <small>平台净额</small>
                <strong>{money(data.net_minor)}</strong>
              </div>
              <div>
                <small>渠道净额</small>
                <strong>{money(data.provider_net_minor)}</strong>
              </div>
              <div className={data.discrepancies ? "bad" : ""}>
                <small>差异笔数</small>
                <strong>{data.discrepancies}</strong>
              </div>
            </div>
            {data.daily.length > 0 && (
              <details className="pane">
                <summary>自动对账记录</summary>
                {data.daily.map((r: Row) => (
                  <div className="stack tight rule" key={r.day}>
                    <div className="flow between">
                      <strong>{r.day}</strong>
                      <button
                        className="flat"
                        onClick={() => {
                          choose(r.day);
                          write.clear();
                          mismatch(false);
                          search("");
                        }}
                      >
                        查看当日
                      </button>
                    </div>
                    <p>
                      平台 {money(r.net_minor)} · 渠道{" "}
                      {money(r.provider_net_minor)} · 差异 {r.discrepancies} 笔
                    </p>
                    <small>核对于 {stamp(r.checked_ms)}</small>
                  </div>
                ))}
              </details>
            )}
            <div className="flow between">
              <h2>交易明细</h2>
              <label className="tick">
                <input
                  type="checkbox"
                  checked={only}
                  onChange={(e) => mismatch(e.target.checked)}
                />
                仅显示差异
              </label>
            </div>
            <div className="inline-form">
              <label>
                按购物车、订单或交易编号筛选
                <input
                  type="search"
                  value={query}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="输入完整或部分编号"
                  onChange={(event) => search(event.target.value)}
                />
              </label>
              {query && <button onClick={() => search("")}>清除筛选</button>}
            </div>
            {(keyword || only) && (
              <small>
                匹配 {entries.length} 笔。汇总和 CSV 仍包含当日全部交易。
              </small>
            )}
            {!entries.length && data.items.length > 0 && (
              <p className="empty">
                {keyword ? "未找到匹配的交易" : "当天没有差异记录"}
              </p>
            )}
            {entries.map((r: Row) => (
              <article
                className="record"
                key={
                  r.order_kind + ":" + r.order_id + ":" + r.kind + ":" + r.id
                }
              >
                <div className="stack tight">
                  <div className="flow">
                    <h3>{r.kind === "payment" ? "收款" : "退款"}</h3>
                    <span className={r.matched ? "pill" : "pill bad"}>
                      {r.matched ? "一致" : "有差异"}
                    </span>
                  </div>
                  <p>
                    平台 {money(r.amount_minor)} · 渠道{" "}
                    {r.provider_minor == null
                      ? "暂无记录"
                      : money(r.provider_minor)}
                  </p>
                  <small>
                    交易 {r.id} · {stamp(r.ts)}
                  </small>
                  <LineReference row={r} />
                  {r.order_kind === "stay" && r.deposit_minor != null && (
                    <small>
                      服务费 {money(r.service_minor)} · 押金{" "}
                      {money(r.deposit_minor)}
                    </small>
                  )}
                </div>
                {r.order_kind !== "visit" && r.order_kind !== "stay" && (
                  <div className="flow">
                    <button onClick={() => select(r.order_id)}>订单详情</button>
                  </div>
                )}
              </article>
            ))}
          </>
        )}
      </Result>
      {order && <OrderDetail desk={desk} id={order} close={() => select("")} />}
    </>
  );
}
