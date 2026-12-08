import React, { useEffect, useRef, useState, type ReactNode } from "react";
import type { operations } from "../../../packages/contracts/operations";

export type Row = Record<string, any>;
type Query = Record<string, string>;
type Op = keyof typeof operations;
export type Desk = {
  tab: string;
  role: string;
  rows: Row[];
  busy: boolean;
  reload: number;
  api: (op: Op, body?: unknown, id?: string, query?: Query) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
export const money = (value: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    value / 100,
  );
export const stamp = (ms: unknown) =>
  ms == null
    ? "暂无记录"
    : new Date(Number(ms)).toISOString().slice(0, 16).replace("T", " ") +
      " UTC";
export const kind = (k: string) =>
  (({ meal: "正餐", snack: "零食", physical: "实物", wish: "心愿" }) as Row)[
    k
  ] ?? "餐位";
export const orderStatus = (s: string) =>
  (
    ({
      paid: "已支付",
      served: "已履约",
      pending: "待支付",
      cancelled: "已取消",
      refunded: "已退款",
      failed: "失败",
      succeeded: "成功",
      captured: "已扣款",
      scheduled: "已排期",
      dispatching: "正在下发",
      retrying: "等待重试",
      queued: "等待履约",
      manual: "转人工",
      waiting_pet: "等待住户",
      expired: "已过期",
      contributed: "已助力",
      shipped: "已发货",
      delivered: "已送达",
      processing: "处理中",
    }) as Row
  )[s] ?? "待核实";
export const refundStatus = (s: string) =>
  (
    ({
      pending: "待审批",
      approved: "已批准",
      rejected: "已驳回",
      superseded: "已失效",
    }) as Row
  )[s] ?? "待核实";
export const reasonText = (s: string) =>
  (
    ({
      "manual-timeout": "人工履约超时",
      "fulfilment-timeout": "履约超时",
      "no-slot": "餐位不足",
      unavailable: "住户暂停服务",
      "account-deletion": "申请注销",
      "hopper-empty": "料仓余量不足",
      "manual-evidence": "已上传人工凭证",
      "offline-meal": "离线正餐已补记",
      "resident-departed": "住户已离园",
      "transport-timeout": "设备响应超时",
      "device-unavailable": "设备暂不可用",
      verification: "未能核实出粮结果",
      "provider-refund": "支付渠道退款",
      "late-payment": "迟到的支付回调，已自动退款",
      "support-refund": "客服退款获批",
      "user-request": "用户主动取消",
      PET_UNAVAILABLE: "住户暂停服务",
      HABITAT_MAINTENANCE: "小屋维护",
      ENVIRONMENT_UNSAFE: "环境异常",
      STREAM_OFFLINE: "直播中断",
      COOLDOWN: "冷却中",
      QUIET_HOURS: "安静时段",
      WAITING_PET: "等待住户",
      MEAL_SLOT_FULL: "餐位已满",
      jam: "卡粮",
      offline: "设备离线",
    }) as Row
  )[s] ?? s;
const issues: Record<string, string> = {
  NOT_FOUND: "记录不存在或已失效，请刷新列表。",
  SHIPPING_UNAVAILABLE: "请刷新并核对订单状态和收货资料，暂时不能发货。",
  SHIPMENT_CONFLICT: "订单已登记其他物流信息，请先刷新核对，避免重复发货。",
  NOT_SHIPPED: "订单还未发货，不能登记送达。",
  INVALID_SHIPMENT_TIME: "送达时间早于发货时间，请核对系统时钟。",
  FORBIDDEN: "当前身份无权执行此操作。",
  RATE_LIMITED: "操作太频繁，请稍后重试。",
  INVALID_INPUT: "请核对输入内容。",
  INVALID_SEARCH: "请检查搜索词的长度和格式。",
  INVALID_STATE: "请重新选择筛选条件。",
  INVALID_CURSOR: "列表已变化，请刷新后再试。",
  NO_DELETION_REQUEST: "用户已撤回注销或没有待处理的申请。",
  DELETION_COOLING_OFF: "注销冷静期尚未结束。",
  CUSTOMER_STATE_CHANGED: "账号状态已更新，请重新查看详情。",
  ACCOUNT_BANNED: "账号已被封禁。",
  TICKET_BUSY: "其他客服正在处理这张工单。",
  CLAIM_REQUIRED: "请先领取工单，或重新领取已超时的工单。",
  TICKET_RESOLVED: "工单已结案，无需重复提交。",
  REFUND_PENDING: "该订单仍有退款等待审批。",
  REQUEST_CONFLICT: "提交内容发生变化，请刷新后核对处理记录。",
  TICKET_CLAIM_REQUIRED: "请先领取关联工单。",
  TICKET_ORDER_REQUIRED: "此工单未关联订单。",
  ORDER_NOT_REFUNDABLE: "该订单目前不能退款。",
  REFUND_EXCEEDS_REMAINING: "退款申请超过可退余额，请核对最新金额。",
  REFUND_ALREADY_DECIDED: "申请已处理，请重新查看审批列表。",
  REFUND_SELF_REVIEW: "不能审批自己提交的申请。",
  REFUND_ADMIN_REQUIRED: "同笔付款的累计退款额已变化，请刷新并交由管理员审批。",
  INVALID_DAY: "请选择有效的对账日期。",
  REFUND_NOT_PENDING: "申请已处理，请刷新审批列表。",
  REFUND_LIMIT: "退款金额超出可退余额。",
  REFUND_NOT_ALLOWED: "该订单目前不能退款。",
  REFUND_ALREADY_PENDING: "该订单已有退款申请等待审批。",
  SELF_REVIEW: "不能审批自己提交的申请。",
  IDEMPOTENCY_CONFLICT: "操作记录发生冲突，请核对后再试。",
};
function explain(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  if (/\p{Script=Han}/u.test(code)) return code;
  return issues[code] ?? "暂时无法完成操作，请检查网络并重试。";
}

// Keep queries and sensitive detail data in this component only. A slower
// response from the previous filter must never replace the visible result.
export function useRead(desk: Desk, op: Op, query: Query = {}, id?: string) {
  const key = JSON.stringify([op, query, id, desk.reload]);
  const seq = useRef(0);
  const [value, setValue] = useState<{
    key: string;
    data?: Row;
    failure?: string;
    waiting?: boolean;
  }>({ key: "" });
  async function fetchPage(previous?: Row) {
    const generation = ++seq.current;
    setValue({ key, data: previous, waiting: true });
    try {
      const result = await desk.api(
        op,
        undefined,
        id,
        previous ? { ...query, cursor: previous.next_cursor } : query,
      );
      if (seq.current !== generation) return;
      if (previous) {
        const seen = new Set(previous.items.map((item: Row) => item.id));
        result.items = [
          ...previous.items,
          ...result.items.filter((item: Row) => !seen.has(item.id)),
        ];
      }
      setValue({ key, data: result });
    } catch (err) {
      if (seq.current === generation)
        setValue({ key, data: previous, failure: explain(err) });
    }
  }
  useEffect(() => {
    void fetchPage();
    return () => {
      seq.current++;
    };
  }, [key]);
  const current = value.key === key ? value : { key, waiting: true };
  return {
    ...current,
    again: () => void fetchPage(),
    more: () => void fetchPage(current.data),
  };
}

export function useWrite(desk: Desk) {
  const [failure, fail] = useState(""),
    [message, notify] = useState("");
  const retry = useRef({ key: "", id: "" });
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    notice.current?.scrollIntoView({ block: "nearest" });
  }, [failure, message]);
  const clear = () => {
    fail("");
    notify("");
  };
  function execute(
    op: Op,
    id: string,
    body: Row | undefined,
    success: string,
    after: (result: Row) => void,
    query?: Query,
  ) {
    if (desk.busy) return;
    clear();
    const dedupe = op === "requestRefund" || op === "handleTicket";
    let payload = body;
    if (dedupe) {
      const key = JSON.stringify([op, id, body]);
      if (retry.current.key !== key)
        retry.current = { key, id: crypto.randomUUID() };
      payload = { ...body, request_id: retry.current.id };
    }
    void desk.run(async () => {
      try {
        const value = await desk.api(op, payload, id, query);
        retry.current = { key: "", id: "" };
        notify(success);
        after(value);
      } catch (err) {
        fail(explain(err));
      }
    });
  }
  const feedback = failure ? (
    <p ref={notice} className="note bad" role="alert">
      {failure}
    </p>
  ) : message ? (
    <p ref={notice} className="note" role="status">
      {message}
    </p>
  ) : null;
  return { execute, feedback, clear };
}
export function Result({
  source,
  empty = "没有符合条件的记录",
  children,
}: {
  source: ReturnType<typeof useRead>;
  empty?: string;
  children: ReactNode;
}) {
  const { data, waiting, failure } = source;
  return (
    <>
      {failure && (
        <div role="alert" className="flow between note bad">
          {failure}
          <button onClick={data ? source.more : source.again}>重试</button>
        </div>
      )}
      {data && children}
      {data?.items?.length === 0 && <div className="empty">{empty}</div>}
      {waiting ? (
        <p role="status" className="note">
          正在读取记录…
        </p>
      ) : (
        data?.next_cursor &&
        !failure && <button onClick={source.more}>加载更多</button>
      )}
    </>
  );
}
export function Modal({
  title,
  close,
  busy,
  children,
}: {
  title: string;
  close: () => void;
  busy: boolean;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = panel.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={panel}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="flow between dialog-top">
        <h2>{title}</h2>
        <button disabled={busy} className="flat" onClick={close}>
          关闭
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
export function Fields({ entries }: { entries: [string, ReactNode][] }) {
  return (
    <dl className="detail-list">
      {entries.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}
export function Intro({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="intro flow between">
      <div className="stack tight stretch">
        <strong>{title}</strong>
        <span>{children}</span>
      </div>
      <svg
        aria-hidden="true"
        viewBox="0 0 80 72"
        fill="none"
        strokeLinejoin="round"
        strokeLinecap="round"
      >
        <rect
          x="17"
          y="8"
          width="46"
          height="56"
          rx="8"
          transform="rotate(10 40 36)"
          fill="#95c3a6"
        />
        <rect
          x="12"
          y="7"
          width="45"
          height="58"
          rx="8"
          transform="rotate(-6 34 36)"
          fill="#f2f7e9"
        />
        <path
          d="M22 23l23-2M23 32l16-1M24 41l12-1"
          stroke="#548367"
          strokeWidth="4"
        />
        <circle cx="56" cy="50" r="17" fill="#ffcf87" />
        <path d="m49 50 5 5 10-11" stroke="#315841" strokeWidth="4" />
      </svg>
    </div>
  );
}
export function Search({
  legend,
  placeholder,
  onSearch,
  extra,
}: {
  legend: string;
  placeholder: string;
  onSearch: (q: string) => void;
  extra?: ReactNode;
}) {
  const [q, type] = useState("");
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSearch(q.trim());
      }}
    >
      <label>
        {legend}
        <input
          value={q}
          onChange={(e) => type(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          type="search"
          placeholder={placeholder}
          maxLength={254}
        />
      </label>
      {extra}
      <button className="major">搜索</button>
      {q && (
        <button
          type="button"
          onClick={() => {
            type("");
            onSearch("");
          }}
        >
          清除
        </button>
      )}
    </form>
  );
}
export function Tabs({
  items,
  selected,
  onSelect,
  label,
}: {
  items: Record<string, string>;
  selected: string;
  onSelect: (name: string) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {Object.entries(items).map(([key, name]) => (
        <button
          key={key}
          aria-pressed={key === selected}
          onClick={() => onSelect(key)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}
