import React, { useState } from "react";
import {
  type Desk,
  type Row,
  Fields,
  Intro,
  Modal,
  Result,
  Search,
  kind,
  money,
  orderStatus,
  stamp,
  useRead,
  useWrite,
} from "./SupportCommon";
import { OrderDetail } from "./SupportPayments";

const risks: Record<string, string> = {
  password_failures: "近期密码验证失败",
  factor_failures: "近期二次验证失败",
  excessive_sessions: "多设备登录",
  community_reports: "近期收到社区举报",
  muted: "禁言中",
  banned: "已封禁",
  deletion_pending: "申请注销",
};
const actions: Record<string, [string, string]> = {
  mute: ["禁言", "暂停用户在社区发言，到期后自动恢复。"],
  unmute: ["解除禁言", "立即恢复社区发言权限。"],
  logout: [
    "强制下线",
    "结束所有登录会话，撤销受信任设备并停止正在进行的互动。",
  ],
  reset: [
    "发送密码重设邮件",
    "发送验证码到用户当前邮箱。请勿向用户索取验证码。",
  ],
  ban: ["封禁账号", "立即结束所有会话，暂停账号登录。"],
  unban: ["解除封禁", "允许账号重新登录，先前的会话不会恢复。"],
  review_deletion: ["复核注销申请", "仅标记已复核。用户仍可在冷静期内撤回。"],
  process_deletion: ["执行注销", "账号和个人资料将匿名化，无法撤销。"],
};
function Tags({ row }: { row: Row }) {
  return (
    <div className="flow">
      {row.banned && <span className="pill bad">已封禁</span>}
      {row.muted_until != null && <span className="pill attn">禁言中</span>}
      {row.deletion_ms != null && (
        <span className="pill attn">
          {row.reviewed_ms ? "注销已复核" : "待复核注销"}
        </span>
      )}
      {!row.banned && !row.muted_until && !row.deletion_ms && (
        <span className="pill">正常</span>
      )}
    </div>
  );
}
export function People(desk: Desk) {
  const [term, search] = useState(""),
    [pending, onlyPending] = useState(false),
    [id, select] = useState(""),
    [notice, announce] = useState("");
  const source = useRead(desk, "customers", {
    q: term,
    pending: String(pending),
  });
  return (
    <>
      <Intro title="查找注册用户">
        列表只显示脱敏邮箱。查看完整资料、登录设备和内部备注会记入审计。
      </Intro>
      <div className="pane stack tight">
        <Search
          legend="查找用户"
          placeholder="邮箱、昵称或用户编号"
          onSearch={search}
        />
        <label className="tick">
          <input
            type="checkbox"
            checked={pending}
            onChange={(e) => onlyPending(e.target.checked)}
          />
          只看申请注销的用户
        </label>
      </div>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source} empty="没有找到符合条件的用户">
        {source.data?.items.map((r: Row) => (
          <article key={r.id} className="record">
            <div className="stack tight">
              <div className="flow">
                <h3>{r.nickname}</h3>
                <Tags row={r} />
              </div>
              <p>{r.email_masked}</p>
              <small>编号 {r.id}</small>
              <small>注册于 {stamp(r.created_ms)}</small>
            </div>
            <div className="flow">
              <button
                className="major"
                onClick={() => {
                  select(r.id);
                  announce("");
                }}
              >
                查看资料
              </button>
            </div>
          </article>
        ))}
      </Result>
      {id && (
        <Profile
          desk={desk}
          id={id}
          close={() => select("")}
          changed={(erased) => {
            source.again();
            if (erased) {
              select("");
              announce("已执行注销，个人资料已匿名化。");
            }
          }}
        />
      )}
    </>
  );
}
function Profile({
  desk,
  id,
  close,
  changed,
}: {
  desk: Desk;
  id: string;
  close: () => void;
  changed: (erased: boolean) => void;
}) {
  const source = useRead(desk, "customerDetail", {}, id),
    x = source.data;
  const write = useWrite(desk);
  const [action, setAction] = useState(""),
    [note, setNote] = useState(""),
    [reason, setReason] = useState(""),
    [hours, duration] = useState("24"),
    [confirmed, confirm] = useState(false),
    [order, inspect] = useState("");
  const risky = ["logout", "process_deletion", "ban", "unban"].includes(action);
  function reset() {
    setAction("");
    setReason("");
    confirm(false);
    duration("24");
  }
  function refresh(erased = false) {
    reset();
    changed(erased);
    if (!erased) source.again();
  }
  return (
    <Modal title="用户资料" close={close} busy={desk.busy}>
      {write.feedback}
      <Result source={source}>
        {x && (
          <>
            <div className="flow between">
              <h3>{x.nickname}</h3>
              <Tags row={x} />
            </div>
            <Fields
              entries={[
                ["邮箱", x.email],
                ["用户编号", x.id],
                ["年龄声明", x.adult ? "已满 18 岁" : "未确认成年"],
                ["注册时间", stamp(x.created_ms)],
              ]}
            />
            {x.muted_until != null && (
              <p className="note attn">禁言至 {stamp(x.muted_until)}</p>
            )}
            {x.ban_reason && (
              <p className="note bad copy">封禁原因 · {x.ban_reason}</p>
            )}
            {x.deletion_ms != null && (
              <div className="note attn">
                <p>冷静期结束于 {stamp(x.deletion_ms)}</p>
                <p>
                  {x.reviewed_ms
                    ? "已于 " + stamp(x.reviewed_ms) + " 复核"
                    : "尚未复核"}{" "}
                  · {x.deletion_ms > x.as_of_ms ? "用户仍可撤回" : "已到期"}
                </p>
              </div>
            )}
            <div className="flow">
              <strong>风险提示</strong>
              {x.risks.length ? (
                x.risks.map((risk: string) => (
                  <span className="pill attn" key={risk}>
                    {risks[risk] ?? "请复核"}
                  </span>
                ))
              ) : (
                <small>暂无风险标签</small>
              )}
            </div>
            <div className="rule stack tight">
              <details>
                <summary>认养与亲密度</summary>
                {!x.adoptions.length && !x.bonds.length && (
                  <small>暂无认养或亲密度记录</small>
                )}
                {x.adoptions.map((r: Row) => (
                  <p key={r.pet}>
                    {r.name} · {r.active ? "认养中" : "已解除"} ·{" "}
                    {stamp(r.started)}
                  </p>
                ))}
                {x.bonds.map((r: Row) => (
                  <p key={r.pet}>
                    {r.name} · 亲密度 {r.points}
                  </p>
                ))}
              </details>
              <details>
                <summary>登录设备（{x.devices.length}）</summary>
                {x.devices.length === 0 && <small>当前没有登录设备</small>}
                {x.devices.map((d: Row, i: number) => (
                  <div key={i} className="stack tight rule">
                    <strong>{d.label || "未命名设备"}</strong>
                    <small>
                      上次活跃 {stamp(d.last_active_ms)} · 到期{" "}
                      {stamp(d.expires_ms)}
                    </small>
                  </div>
                ))}
              </details>
              <details>
                <summary>最近订单（{x.orders.length}）</summary>
                {x.orders.length === 0 && <small>暂无订单</small>}
                {x.orders.map((o: Row) => (
                  <div className="stack tight rule" key={o.id}>
                    <div className="flow between">
                      <strong>
                        {kind(o.kind)} · {money(o.amount_minor)} ·{" "}
                        {orderStatus(o.state)}
                      </strong>
                      {["meal", "snack", "physical"].includes(o.kind) && (
                        <button className="flat" onClick={() => inspect(o.id)}>
                          订单详情
                        </button>
                      )}
                    </div>
                    <small>
                      {o.id} · {stamp(o.created_ms)}
                    </small>
                  </div>
                ))}
              </details>
            </div>
            <form
              className="stack panel-part"
              onSubmit={(e) => {
                e.preventDefault();
                if (!note.trim()) return;
                write.execute(
                  "customerNote",
                  id,
                  { text: note.trim() },
                  "内部备注已保存。",
                  () => {
                    setNote("");
                    refresh();
                  },
                );
              }}
            >
              <label>
                内部备注
                <textarea
                  maxLength={500}
                  value={note}
                  required
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="仅供工作人员查看，请勿记录密码或验证码。"
                />
              </label>
              <button disabled={desk.busy || !note.trim()} className="major">
                保存备注
              </button>
              {x.notes.map((n: Row, i: number) => (
                <div className="rule" key={i}>
                  <small>
                    {n.actor === "admin" ? "管理员" : "客服"} ·{" "}
                    {stamp(n.created_ms)}
                  </small>
                  <p className="copy">{n.text}</p>
                </div>
              ))}
            </form>
            <form
              className="stack rule"
              onSubmit={(e) => {
                e.preventDefault();
                if (!action || !reason.trim() || (risky && !confirmed)) return;
                write.execute(
                  "customerAction",
                  id,
                  {
                    action,
                    reason: reason.trim(),
                    ...(action === "mute" ? { hours: Number(hours) } : {}),
                  },
                  "已完成" + actions[action][0] + "。",
                  () => refresh(action === "process_deletion"),
                );
              }}
            >
              <label>
                账号操作
                <select
                  value={action}
                  onChange={(e) => {
                    reset();
                    write.clear();
                    setAction(e.target.value);
                  }}
                  required
                >
                  <option value="">选择操作</option>
                  {Object.entries(actions)
                    .filter(([key]) => {
                      if (key === "mute") return !x.muted_until;
                      if (key === "unmute") return !!x.muted_until;
                      if (key === "reset") return !x.banned && !!x.email;
                      if (key === "ban")
                        return (
                          desk.role === "admin" && !x.banned && !x.deletion_ms
                        );
                      if (key === "unban")
                        return desk.role === "admin" && x.banned;
                      if (key === "review_deletion")
                        return x.deletion_ms != null && !x.reviewed_ms;
                      if (key === "process_deletion")
                        return (
                          desk.role === "admin" &&
                          x.deletion_ms != null &&
                          x.deletion_ms <= x.as_of_ms
                        );
                      return true;
                    })
                    .map(([key, [name]]) => (
                      <option key={key} value={key}>
                        {name}
                      </option>
                    ))}
                </select>
              </label>
              {action && (
                <>
                  <p className={risky ? "note bad" : "note"}>
                    {actions[action][1]}
                  </p>
                  {action === "mute" && (
                    <label>
                      禁言时长（小时）
                      <input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={720}
                        step={1}
                        required
                        value={hours}
                        onChange={(e) => duration(e.target.value)}
                      />
                    </label>
                  )}
                  <label>
                    操作原因
                    <textarea
                      required
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      maxLength={240}
                    />
                  </label>
                  {risky && (
                    <label className="tick">
                      <input
                        type="checkbox"
                        required
                        checked={confirmed}
                        onChange={(e) => confirm(e.target.checked)}
                      />
                      已核对「{x.nickname}」的账号和操作后果
                    </label>
                  )}
                  <button
                    className={risky ? "danger" : "major"}
                    disabled={
                      desk.busy || !reason.trim() || (risky && !confirmed)
                    }
                  >
                    确认{actions[action][0]}
                  </button>
                </>
              )}
            </form>
          </>
        )}
      </Result>
      {order && (
        <OrderDetail desk={desk} id={order} close={() => inspect("")} />
      )}
    </Modal>
  );
}
