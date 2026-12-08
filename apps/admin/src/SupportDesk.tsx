import React, { useEffect, useRef } from "react";
import { type Desk } from "./SupportCommon";
import { People } from "./SupportPeople";
import { Tickets } from "./SupportTickets";
import { Orders, Refunds, Reconciliation } from "./SupportPayments";
import "./support.css";

export function SupportDesk(props: Desk) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const nav = ref.current?.closest("main")?.querySelector("nav");
    const item = nav?.querySelector<HTMLButtonElement>(
      'button[aria-pressed="true"]',
    );
    if (nav && item) {
      const tab = item.getBoundingClientRect(),
        bounds = nav.getBoundingClientRect();
      nav.scrollLeft += tab.left - bounds.left + (tab.width - bounds.width) / 2;
    }
  }, [props.tab]);
  const manage = props.role === "admin" || props.role === "support";
  const finance = props.role === "admin" || props.role === "finance";
  const Panel =
    props.tab === "用户管理" && manage
      ? People
      : props.tab === "客服工单" && manage
        ? Tickets
        : props.tab === "退款审批" && finance
          ? Refunds
          : props.tab === "财务对账" && finance
            ? Reconciliation
            : props.tab === "订单" && (manage || finance)
              ? Orders
              : null;
  return (
    <div className="support stack" ref={ref}>
      {Panel ? (
        <Panel {...props} key={props.role + props.tab} />
      ) : (
        <p role="alert">当前身份不能访问此页面。</p>
      )}
    </div>
  );
}
