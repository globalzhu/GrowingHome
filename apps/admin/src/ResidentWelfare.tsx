import React, { useState } from "react";
import {
  Fields,
  Modal,
  stamp,
  reasonText,
  type Desk,
  type Row,
} from "./SupportCommon";
import { instant, parseUTC, useChange } from "./ResidentCommon";
type Form = {
  desk: Desk;
  row: Row;
  close: () => void;
  done: (message: string) => void;
};
const hours = (n: number) => String(n).padStart(2, "0") + ":00";
const quiet = (p: Row) =>
  p.quiet_start === p.quiet_end
    ? "未设置"
    : hours(p.quiet_start) + " 至 " + hours(p.quiet_end) + " UTC";
const effects: Record<string, string> = {
  active: "恢复在园",
  resting: "暂停互动与投喂",
  away: "登记外出",
};
const actions: Record<string, string> = {
  "welfare.reserve": "预约",
  "welfare.weight": "体重联动",
  "welfare.adjust": "订单调整",
  "welfare.dispatch": "履约",
  "welfare.interaction": "互动",
  reserve: "预约",
  dispatch: "履约",
  play: "逗玩",
  voice: "语音",
};
const reasons: Record<string, string> = {
  PRODUCT_RESTRICTED: "该品类已停用",
  WEIGHT_LIMIT: "体重超出目标区间",
  WEIGHT_RESET: "已解除体重限制",
  ALLOW: "通过",
  DENY: "未通过",
  NOT_ALLOWED: "不符合照护规则",
  PRODUCT_DISABLED: "该品类已停用",
  PRODUCT_NOT_ALLOWED: "不符合照护规则",
  PET_AWAY: "住户外出中",
  AWAY: "外出中",
  BUDGET_EXCEEDED: "超出福利预算",
};
const detail = (s: string) =>
  reasons[s] ?? (reasonText(s) === s ? "暂缓，需复核" : reasonText(s));
function Impact({ row: r }: { row: Row }) {
  if (!r.pending.paid && !r.pending.pending) return null;
  return (
    <p className="note attn">
      当前有 {r.pending.paid} 笔已支付未履约订单、{r.pending.pending}{" "}
      笔待支付订单。超过新限额的未履约订单可能被释放或退款。
    </p>
  );
}
function ResidenceForm({
  desk,
  row: r,
  close,
  done,
  mode,
}: { mode: string } & Form) {
  const [text, write] = useState<string>(
      mode === r.health ? r.public_note : "",
    ),
    [returned, plan] = useState(r.return_ms ? instant(r.return_ms) : ""),
    [ok, check] = useState(false);
  const leaving = mode === "away";
  const title =
    mode === "active" && r.health === "away"
      ? "确认回园"
      : leaving && r.health === "away"
        ? "更新外出安排"
        : effects[mode];
  const { save, feedback } = useChange(desk, () =>
    done("已更新 " + r.name + " 的状态。"),
  );
  const until = parseUTC(returned);
  const now = Date.now();
  const valid =
    !leaving ||
    (Number.isFinite(until) && until > now && until <= now + 30 * 86400000);
  return (
    <Modal title={title} close={close} busy={desk.busy}>
      <h3>{r.name}</h3>
      <p>
        {leaving
          ? "外出期间暂停实时互动和投喂，回园后请手动确认恢复。"
          : mode === "resting"
            ? "休养期间暂停互动与投喂，恢复前请核对住户和小屋情况。"
            : "请确认住户已回到小屋并适合恢复互动。设备或环境异常仍会暂停服务。"}
      </p>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || !ok) return;
          save(
            "setResidence",
            {
              version: r.version,
              health: mode,
              public_note: text.trim(),
              return_ms: leaving ? until : null,
            },
            r.id,
          );
        }}
      >
        {leaving && (
          <label>
            预计回园时间（UTC）
            <input
              type="datetime-local"
              required
              value={returned}
              onChange={(e) => {
                plan(e.target.value);
                check(false);
              }}
              min={instant(now)}
              max={instant(now + 30 * 86400000)}
            />
          </label>
        )}
        {leaving && !valid && <small>请选择未来 30 天内的预计回园时间。</small>}
        <label>
          公开说明（选填）
          <textarea
            maxLength={120}
            value={text}
            onChange={(e) => {
              write(e.target.value);
              check(false);
            }}
          />
        </label>
        <small>说明面向所有人。请勿填写地点、联系方式、就诊或用药详情。</small>
        {mode !== "active" && <Impact row={r} />}
        <label className="tick">
          <input
            type="checkbox"
            checked={ok}
            onChange={(e) => check(e.target.checked)}
          />
          已核对住户状态和影响
        </label>
        {feedback}
        <button
          className={mode === "active" ? "major" : "danger"}
          disabled={!valid || !ok || desk.busy}
        >
          提交状态变更
        </button>
      </form>
    </Modal>
  );
}
const fields = {
  snacks: ["每日零食份数", 0, 5],
  cooldown_seconds: ["投喂间隔（秒）", 1, 86400],
  quiet_start: ["安静开始（UTC 时）", 0, 23],
  quiet_end: ["安静结束（UTC 时）", 0, 23],
  play_daily_seconds: ["每日互动（秒）", 0, 1200],
  play_seat_seconds: ["单次互动（秒）", 1, 60],
  play_cooldown_seconds: ["互动冷却（秒）", 1, 86400],
  voice_per_hour: ["每小时语音次数", 0, 6],
  voice_volume_percent: ["音量上限（%）", 1, 25],
  weight_min_g: ["体重下限（克）", 1, 1000000],
  weight_max_g: ["体重上限（克）", 1, 1000000],
} as const;
type NumberKey = keyof typeof fields;
function PolicyForm({ desk, row: r, close, done }: Form) {
  const [draft, edit] = useState<Row>(r.policy),
    [confirmed, confirm] = useState(false);
  const { save, feedback } = useChange(desk, () =>
    done("已保存 " + r.name + " 的福利策略。"),
  );
  const put = (key: string, value: boolean | string) => {
    edit((old) => ({ ...old, [key]: value }));
    confirm(false);
  };
  const values = { ...draft };
  let valid = true;
  for (const key of Object.keys(fields) as NumberKey[]) {
    const [, min, max] = fields[key];
    const value = draft[key];
    if (key.startsWith("weight_") && (value == null || value === "")) {
      values[key] = null;
      continue;
    }
    values[key] = Number(value);
    if (
      value === "" ||
      !Number.isInteger(values[key]) ||
      values[key] < min ||
      values[key] > max
    )
      valid = false;
  }
  const min = values.weight_min_g,
    max = values.weight_max_g;
  const range =
    (min == null && max == null) || (min != null && max != null && max >= min);
  const limited =
    r.weight_g != null &&
    min != null &&
    max != null &&
    (r.weight_g < min || r.weight_g > max);
  function numbers(...keys: NumberKey[]) {
    return (
      <div className="split">
        {keys.map((key) => {
          const [title, lo, hi] = fields[key];
          return (
            <label key={key}>
              {title}
              <input
                type="number"
                min={lo}
                max={hi}
                step={1}
                inputMode="numeric"
                placeholder={lo + " 至 " + hi}
                value={draft[key] ?? ""}
                required={!key.startsWith("weight_")}
                onChange={(e) => put(key, e.target.value)}
              />
            </label>
          );
        })}
      </div>
    );
  }
  return (
    <Modal title="编辑福利策略" close={close} busy={desk.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || !range || !confirmed) return;
          save("saveWelfare", { version: r.version, policy: values }, r.id);
        }}
      >
        <h3>{r.name} · 喂食保护</h3>
        <small>按住户状态和福利限制安排喂食。用户参与不会增加喂食量。</small>
        <label className="tick">
          <input
            type="checkbox"
            checked={draft.allow_meal}
            onChange={(e) => put("allow_meal", e.target.checked)}
          />
          允许家人加入正餐见证
        </label>
        <small>关闭见证后，园区仍按照护计划提供正餐。</small>
        <label className="tick">
          <input
            type="checkbox"
            checked={draft.allow_snack}
            onChange={(e) => put("allow_snack", e.target.checked)}
          />
          允许照护人员安排限额内的零食
        </label>
        {numbers("snacks", "cooldown_seconds")}
        <h3 className="rule">安静时段与互动</h3>
        {numbers("quiet_start", "quiet_end")}
        <small>
          按 UTC 整点设置，可跨午夜。起止时间相同表示不设置安静时段。
        </small>
        {numbers(
          "play_daily_seconds",
          "play_seat_seconds",
          "play_cooldown_seconds",
          "voice_per_hour",
          "voice_volume_percent",
        )}
        <small>
          每天最多互动 1200 秒，单次最多 60 秒。语音每小时最多 6 次，音量不超过
          25%。
        </small>
        <h3 className="rule">目标体重</h3>
        {numbers("weight_min_g", "weight_max_g")}
        <small>
          两个值都留空即取消体重联动。超出区间时零食上限减半并向下取整。
        </small>
        {!range ? (
          <p role="alert" className="note bad">
            请成对填写体重上下限，上限不能小于下限。
          </p>
        ) : (
          valid && (
            <p className={"note " + (limited ? "attn" : "")}>
              按最新体重预估，每日零食上限{" "}
              {!draft.allow_snack
                ? 0
                : limited
                  ? Math.floor(values.snacks / 2)
                  : values.snacks}{" "}
              份。
              {!draft.allow_snack && "当前零食已停用。"}
            </p>
          )
        )}
        <Impact row={r} />
        <label className="tick">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => confirm(e.target.checked)}
          />
          已核对策略和照护影响
        </label>
        {feedback}
        <button
          className="major"
          disabled={desk.busy || !valid || !range || !confirmed}
        >
          保存福利策略
        </button>
      </form>
    </Modal>
  );
}
export function Welfare({ desk, row: r, done }: Omit<Form, "close">) {
  const [form, open] = useState("");
  const p = r.policy,
    u = r.usage,
    props = { desk, row: r, done, close: () => open("") };
  const cards: [string, number, number | null, string][] = [
    ["今日零食", u.snacks, u.limit, "份"],
    ["今日正餐", u.meals, null, "餐"],
    ["今日互动", u.play_seconds, p.play_daily_seconds, "秒"],
    ["近一小时语音", u.voice_hour, p.voice_per_hour, "次"],
  ];
  const editable = r.health !== "departed";
  return (
    <>
      <div className="stack pane">
        <div className="flow between">
          <h2>{r.name} · 今日预算</h2>
          <small>按 UTC 统计</small>
        </div>
        {r.weight_alert && (
          <p className="note attn" role="alert">
            最新体重 {r.weight_g} 克，已超出目标区间。
            {p.allow_snack
              ? "每日零食上限已减半至 " + u.limit + " 份。"
              : "当前零食已停用。"}
          </p>
        )}
        {r.maintenance && (
          <p className="note attn">
            小屋正在维护，恢复在园也不会解除维护限制。
          </p>
        )}
        {r.public_note && <p className="copy">公开说明 · {r.public_note}</p>}
        {r.health === "away" && (
          <p className="note attn">
            预计回园 {stamp(r.return_ms)}。到时需手动确认回园。
          </p>
        )}
        {!editable && (
          <p className="note">该住户已离园，保留历史记录供查阅。</p>
        )}
        {editable && (
          <div className="flow actions">
            {r.health === "active" ? (
              <button className="danger" onClick={() => open("resting")}>
                暂停互动与投喂
              </button>
            ) : (
              <button className="major" onClick={() => open("active")}>
                {r.health === "away" ? "确认回园" : "恢复在园"}
              </button>
            )}
            {r.health !== "away" ? (
              <button onClick={() => open("away")}>登记外出</button>
            ) : (
              <button onClick={() => open("away")}>更新外出安排</button>
            )}
          </div>
        )}
        <div className="res-budgets">
          {cards.map(([title, n, limit, unit]) => (
            <div key={title} className="panel-part stack tight">
              <small>{title}</small>
              <strong>
                {n}
                {limit != null ? " / " + limit : ""} {unit}
              </strong>
              {limit != null && (
                <progress
                  aria-label={title}
                  value={Math.min(n, limit)}
                  max={Math.max(1, limit)}
                />
              )}
            </div>
          ))}
        </div>
        {editable && (
          <button className="major" onClick={() => open("policy")}>
            编辑福利策略
          </button>
        )}
      </div>
      {r.gateway_pending && (
        <p className="note attn" role="status">
          网关尚未确认最新配置。请在「小屋与设备」查看在线与同步状态。
        </p>
      )}
      <div className="res-grid">
        <div className="pane stack">
          <h3>照护限制</h3>
          <Fields
            entries={[
              ["投喂间隔", p.cooldown_seconds + " 秒"],
              ["安静时段", quiet(p)],
              ["单次互动", p.play_seat_seconds + " 秒"],
              ["互动冷却", p.play_cooldown_seconds + " 秒"],
              ["语音音量上限", p.voice_volume_percent + "%"],
            ]}
          />
          <small>喂食须符合住户状态、当日余量和小屋安全条件。</small>
        </div>
        <div className="pane stack">
          <h3>体重与历史记录</h3>
          <Fields
            entries={[
              [
                "最新体重",
                r.weight_g == null ? "暂无记录" : r.weight_g + " 克",
              ],
              [
                "目标体重",
                p.weight_min_g == null
                  ? "未设置"
                  : p.weight_min_g + " 至 " + p.weight_max_g + " 克",
              ],
              ["基础零食上限", p.snacks + " 份"],
              ["已支付未履约", r.pending.paid + " 笔"],
              ["待支付", r.pending.pending + " 笔"],
            ]}
          />
        </div>
      </div>
      <div className="pane stack">
        <h3>近期福利判定</h3>
        {!r.decisions.length && <small>暂无判定记录</small>}
        {r.decisions.map((d: Row, index: number) => (
          <div className="stack tight rule" key={index}>
            <div className="flow between">
              <strong>{actions[d.action] ?? "福利检查"}</strong>
              <span className={"pill " + (d.reason === "ALLOW" ? "" : "attn")}>
                {detail(d.reason)}
              </span>
            </div>
            <small>
              {stamp(d.ts)}
              {d.slot ? " · " + d.slot : ""}
            </small>
          </div>
        ))}
      </div>
      {form &&
        (form === "policy" ? (
          <PolicyForm {...props} />
        ) : (
          <ResidenceForm {...props} mode={form} />
        ))}
    </>
  );
}
