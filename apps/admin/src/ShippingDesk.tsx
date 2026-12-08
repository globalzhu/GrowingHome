import React, { useEffect, useState, useRef } from "react";
import {
  type Desk,
  type Row,
  money,
  stamp,
  Result,
  useRead,
  useWrite,
} from "./SupportCommon";
import "./support.css";
import "./shipping.css";

const states = { paid: "待发货", shipped: "运输中", delivered: "已送达" };
type State = keyof typeof states;

function Address({
  desk,
  id,
  close,
}: {
  desk: Desk;
  id: string;
  close: () => void;
}) {
  const info = useRead(desk, "shippingAddress", {}, id);
  useEffect(() => {
    const obscure = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", obscure);
    window.addEventListener("pagehide", close);
    const timer = window.setTimeout(close, 60000);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", obscure);
      window.removeEventListener("pagehide", close);
    };
  }, []);
  return (
    <div className="ship-address stack tight">
      <div className="flow between">
        <strong>收货信息</strong>
        <button className="flat" onClick={close}>
          隐藏收货信息
        </button>
      </div>
      <Result source={info}>
        <p>{info.data?.recipient}</p>
        <p>{info.data?.delivery}</p>
      </Result>
      <small>仅限本次发货使用。离开页面或 60 秒后自动隐藏。</small>
    </div>
  );
}
function Parcel({
  desk,
  row,
  visible,
  setVisible,
  done,
}: {
  desk: Desk;
  row: Row;
  visible: boolean;
  setVisible: (id: string) => void;
  done: (message: string) => void;
}) {
  const [carrier, setCarrier] = useState(""),
    [tracking, setTracking] = useState(""),
    [confirm, setConfirm] = useState(false);
  const { feedback, execute, clear } = useWrite(desk);
  const id = row.id,
    paid = row.state === "paid";
  const success = (message: string) => {
    setVisible("");
    done(message);
  };
  return (
    <section className="stack ship-row">
      <header className="flow between">
        <span className={paid && row.refund_pending ? "pill attn" : "pill"}>
          {paid && row.refund_pending ? "暂停发货" : states[row.state as State]}
        </span>
        <small>{stamp(row.created_ms)} 下单</small>
      </header>
      <div className="stack tight">
        <div className="flow between">
          <h3>
            {row.name} × {row.qty}
          </h3>
          <strong>{money(row.amount)}</strong>
        </div>
        <p className="tiny">订单 · {id}</p>
        {row.cart_id && <p className="tiny">购物车 · {row.cart_id}</p>}
      </div>
      {row.refunded_minor > 0 && (
        <p className="note">
          已退 {money(row.refunded_minor)} ·{" "}
          {paid
            ? row.refund_pending
              ? "部分退款"
              : "部分退款后仍需发货"
            : "物流记录保留"}
        </p>
      )}
      {row.refund_pending && (
        <p className="note attn">
          {paid
            ? "退款待审批，已暂停发货和收货信息查看。"
            : "退款待审批，继续保留物流记录。"}
        </p>
      )}
      {paid ? (
        row.refund_pending ? null : !row.can_ship ? (
          <p className="note bad">
            收件信息不可用，已暂停发货。请联系客服核对订单。
          </p>
        ) : (
          <>
            {visible ? (
              <Address desk={desk} id={id} close={() => setVisible("")} />
            ) : (
              <button
                className="ship-reveal"
                disabled={desk.busy}
                onClick={() => setVisible(id)}
              >
                查看收货信息
              </button>
            )}
            <form
              className="stack"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                if (!tracking.trim() || !carrier.trim()) return;
                execute(
                  "ship",
                  id,
                  { carrier: carrier.trim(), tracking: tracking.trim() },
                  "已登记发货",
                  () => success("发货已登记，可在「运输中」查看。"),
                );
              }}
            >
              <div className="split">
                <label>
                  物流商
                  <input
                    required
                    maxLength={48}
                    value={carrier}
                    placeholder="填写承运方"
                    onChange={(e) => setCarrier(e.target.value)}
                  />
                </label>
                <label>
                  运单号
                  <input
                    required
                    maxLength={100}
                    value={tracking}
                    placeholder="字母、数字、横线或下划线"
                    onChange={(e) => setTracking(e.target.value)}
                  />
                </label>
              </div>
              <button
                className="major"
                disabled={
                  desk.busy ||
                  !carrier.trim() ||
                  !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(tracking.trim())
                }
              >
                确认发货
              </button>
            </form>
          </>
        )
      ) : (
        <>
          <div className="ship-trace stack tight">
            <strong>
              {row.carrier || "未记录物流商"} · {row.tracking || "未保留运单号"}
            </strong>
            <p className="muted">
              {row.shipped_ms
                ? stamp(row.shipped_ms) + " 发货"
                : "旧订单未记录发货时间"}
            </p>
            {row.delivered_ms != null && (
              <p className="muted">{stamp(row.delivered_ms)} 送达</p>
            )}
          </div>
          {row.state === "shipped" &&
            (confirm ? (
              <div className="stack">
                <p>请核对承运方的送达记录。确认后会更新订单并通知会员。</p>
                <div className="flow">
                  <button
                    className="major"
                    disabled={desk.busy}
                    onClick={() =>
                      execute("deliver", id, {}, "已送达", () =>
                        success("已登记送达，可在「已送达」查看。"),
                      )
                    }
                  >
                    确认送达
                  </button>
                  <button
                    disabled={desk.busy}
                    onClick={() => {
                      setConfirm(false);
                      clear();
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <button disabled={desk.busy} onClick={() => setConfirm(true)}>
                登记送达
              </button>
            ))}
        </>
      )}
      {feedback}
    </section>
  );
}
export function ShippingDesk(desk: Desk) {
  const [state, setState] = useState<State>("paid"),
    [visible, setVisible] = useState(""),
    [notice, setNotice] = useState("");
  const source = useRead(desk, "shippingDesk", { state });
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const nav = shell.current?.closest("main")?.querySelector("nav");
    const current = nav?.querySelector('button[aria-pressed="true"]');
    if (!nav || !current) return;
    const tab = current.getBoundingClientRect(),
      bounds = nav.getBoundingClientRect();
    nav.scrollLeft += tab.left - bounds.left + (tab.width - bounds.width) / 2;
  }, [state, desk.reload]);
  useEffect(() => {
    setVisible("");
  }, [desk.reload]);
  return (
    <div className="support stack shipping" ref={shell}>
      <div className="ship-states">
        {(Object.keys(states) as State[]).map((key) => (
          <button
            key={key}
            aria-label={states[key]}
            aria-pressed={key === state}
            disabled={desk.busy}
            onClick={() => {
              setNotice("");
              setVisible("");
              setState(key);
            }}
          >
            <span>{states[key]}</span>
            <strong>{source.data?.totals?.[key] ?? "–"}</strong>
          </button>
        ))}
      </div>
      <div className="flow between">
        <h2>{states[state]}订单</h2>
        <p className="muted">仅处理历史订单的物流与售后，时间按 UTC 显示。</p>
      </div>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source} empty={"暂无" + states[state] + "订单"}>
        <div className="ship-grid">
          {source.data?.items.map((row: Row) => (
            <Parcel
              key={row.id}
              row={row}
              desk={desk}
              visible={visible === row.id}
              setVisible={setVisible}
              done={(message) => {
                setNotice(message);
                void desk.refresh();
              }}
            />
          ))}
        </div>
      </Result>
    </div>
  );
}
