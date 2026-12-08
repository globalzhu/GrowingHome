import React, { useState } from "react";
import {
  type Desk,
  type Row,
  Fields,
  Intro,
  Modal,
  Result,
  Tabs,
  money,
  orderStatus,
  reasonText,
  refundStatus,
  stamp,
  useRead,
  useWrite,
} from "./SupportCommon";
import { OrderDetail, RefundRequest, RetailSummary } from "./SupportPayments";
const categories: Record<string, string> = {
  order: "订单问题",
  feeding: "投喂申诉",
  report: "举报",
  welfare: "动物福利",
  other: "其他问题",
};
const states: Record<string, string> = {
  "": "全部",
  open: "待领取",
  claimed: "处理中",
  waiting: "待用户回复",
  resolved: "已结案",
};

function Status({ row: r }: { row: Row }) {
  return (
    <div className="flow">
      <span
        className={
          r.state === "open"
            ? "pill attn"
            : r.state === "resolved"
              ? "pill neutral"
              : "pill"
        }
      >
        {states[r.state]}
      </span>
      {r.mine ? (
        <span className="pill">我已领取</span>
      ) : (
        r.claim_until_ms != null && (
          <span className="pill neutral">同事处理中</span>
        )
      )}
    </div>
  );
}
export function Tickets(desk: Desk) {
  const [key, filter] = useState(""),
    [id, select] = useState("");
  const source = useRead(desk, "ticketDesk", key ? { state: key } : {});
  return (
    <>
      <Intro title="客服接待">
        领取后可回复和申请退款。每次领取最长 30 分钟，交接时请先释放工单。
      </Intro>
      <Tabs label="工单状态" items={states} selected={key} onSelect={filter} />
      <Result source={source} empty="当前没有符合条件的工单">
        {source.data?.items.map((r: Row) => (
          <article key={r.id} className="record">
            <div className="stack tight">
              <div className="flow">
                <h3>
                  {categories[r.category]} · {r.nickname}
                </h3>
                <Status row={r} />
              </div>
              <small>工单 {r.id}</small>
              {r.order_id && <small>订单 {r.order_id}</small>}
              {r.retail && (
                <>
                  <p>
                    <span className="pill neutral">实物售后</span>{" "}
                    {r.retail.name} × {r.retail.qty}
                  </p>
                  <small>商品行 {r.retail.id}</small>
                  {r.retail.cart_id && <small>购物车 {r.retail.cart_id}</small>}
                </>
              )}
              <small>更新于 {stamp(r.updated_ms)}</small>
            </div>
            <div className="flow">
              <button className="major" onClick={() => select(r.id)}>
                查看工单
              </button>
            </div>
          </article>
        ))}
      </Result>
      {id && (
        <Ticket
          desk={desk}
          id={id}
          close={() => select("")}
          update={source.again}
        />
      )}
    </>
  );
}

function Ticket({
  desk,
  id,
  update,
  close,
}: {
  desk: Desk;
  id: string;
  update: () => void;
  close: () => void;
}) {
  const source = useRead(desk, "staffTicket", {}, id);
  const t = source.data,
    write = useWrite(desk);
  const [show, present] = useState(""),
    [body, draft] = useState(""),
    [action, choose] = useState("reply");
  const pending = t?.refunds.some((r: Row) => r.state === "pending");
  const item = t?.retail ?? t?.order;
  const refundable =
    item &&
    (t?.retail
      ? ["paid", "shipped", "delivered"].includes(item.state) &&
        item.refund_state !== "full" &&
        item.amount_minor > item.refunded_minor
      : ["paid", "served"].includes(item.state) && item.amount_minor > 0);
  const resolve = action === "resolve" && !pending;
  const reload = () => {
    choose("reply");
    source.again();
    update();
  };
  function handle(op: "reply" | "resolve" | "release") {
    if ((op !== "release" && !body.trim()) || (op === "resolve" && pending))
      return;
    write.execute(
      "handleTicket",
      id,
      op === "release" ? { action: op } : { action: op, body: body.trim() },
      op === "reply"
        ? "已发送回复。"
        : op === "release"
          ? "已释放工单。"
          : "已回复并结案。",
      () => {
        draft("");
        choose("reply");
        reload();
      },
    );
  }
  return (
    <Modal title="工单详情" close={close} busy={desk.busy}>
      {write.feedback}
      <Result source={source}>
        {t && (
          <>
            <div className="flow between">
              <h3>
                {categories[t.category]} · {t.nickname}
              </h3>
              <Status row={t} />
            </div>
            <Fields
              entries={[
                ["工单编号", id],
                ["用户编号", t.user_id],
                ["创建时间", stamp(t.created_ms)],
              ]}
            />
            {t.claim_until_ms != null && (
              <p className="note">本次领取至 {stamp(t.claim_until_ms)}</p>
            )}
            <div className="actions flow">
              {t.state !== "resolved" && (t.mine || t.state === "open") && (
                <button
                  className="major"
                  disabled={desk.busy}
                  onClick={() =>
                    write.execute(
                      "claimTicket",
                      id,
                      {},
                      t.mine ? "已续领。" : "领取成功。",
                      reload,
                    )
                  }
                >
                  {t.mine ? "续领工单" : "领取工单"}
                </button>
              )}
              {t.mine && (
                <button disabled={desk.busy} onClick={() => handle("release")}>
                  释放工单
                </button>
              )}
              <button
                disabled={desk.busy}
                onClick={() => {
                  write.clear();
                  reload();
                }}
              >
                更新工单
              </button>
            </div>
            {item && (
              <div className="panel-part stack">
                {t.retail ? (
                  <RetailSummary row={t.retail} />
                ) : (
                  <>
                    <h3>关联订单</h3>
                    <Fields
                      entries={[
                        ["订单编号", t.order.id],
                        ["订单状态", orderStatus(t.order.state)],
                        ["订单金额", money(t.order.amount_minor)],
                        ["住户编号", t.order.pet],
                        [
                          "履约进度",
                          t.order.job_state
                            ? orderStatus(t.order.job_state)
                            : "暂无任务",
                        ],
                        ["履约时间", stamp(t.order.served_ms)],
                        ["回执编号", t.order.receipt_id],
                      ]}
                    />
                    {t.order.cause && (
                      <small>{reasonText(t.order.cause)}</small>
                    )}
                  </>
                )}
                {t.refunds.map((r: Row) => (
                  <div className="rule" key={r.id}>
                    <p>
                      退款 {money(r.amount_minor)} · {refundStatus(r.state)}
                    </p>
                    <small>{stamp(r.reviewed_ms ?? r.created_ms)}</small>
                  </div>
                ))}
                <div className="actions flow">
                  <button onClick={() => present("order")}>订单详情</button>
                  {(t.mine || desk.role === "admin") &&
                    t.state !== "resolved" &&
                    refundable && (
                      <button
                        disabled={desk.busy || pending}
                        onClick={() => present("refund")}
                      >
                        申请退款
                      </button>
                    )}
                </div>
              </div>
            )}
            <div className="thread">
              {t.messages.map((m: Row) => (
                <div
                  key={m.id}
                  className={m.author === "member" ? "bubble" : "bubble staff"}
                >
                  <small>
                    {m.author === "member" ? t.nickname : "客服"} ·{" "}
                    {stamp(m.created_ms)}
                  </small>
                  <p className="copy">{m.body}</p>
                </div>
              ))}
            </div>
            {pending && (
              <p className="note attn">
                退款审批期间可以回复，审批结束后再结案。
              </p>
            )}
            {t.mine && t.state !== "resolved" && (
              <form
                className="stack rule"
                onSubmit={(e) => {
                  e.preventDefault();
                  handle(resolve ? "resolve" : "reply");
                }}
              >
                <label>
                  回复内容
                  <textarea
                    value={body}
                    required
                    maxLength={1500}
                    onChange={(e) => draft(e.target.value)}
                    placeholder="回复会发送给用户，请勿填写内部备注。"
                  />
                </label>
                <label className="tick">
                  <input
                    type="checkbox"
                    disabled={pending}
                    checked={resolve}
                    onChange={(e) =>
                      choose(e.target.checked ? "resolve" : "reply")
                    }
                  />
                  回复后结案
                </label>
                <button className="major" disabled={desk.busy || !body.trim()}>
                  {resolve ? "回复并结案" : "发送回复"}
                </button>
              </form>
            )}
            {show === "order" && (
              <OrderDetail
                desk={desk}
                id={t.retail_id ?? t.order_id}
                close={() => present("")}
              />
            )}
            {show === "refund" && (
              <RefundRequest
                desk={desk}
                ticket={t}
                close={() => present("")}
                done={() => {
                  present("");
                  choose("reply");
                  write.clear();
                  reload();
                }}
              />
            )}
          </>
        )}
      </Result>
    </Modal>
  );
}
