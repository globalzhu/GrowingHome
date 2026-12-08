import React, { useEffect, useRef, useState } from "react";
import type { Desk, Row } from "./SupportCommon";

export type HomeDesk = Desk & {
  selectedId?: string;
  go?: (tab: string, id?: string) => void;
};
export type Change = (
  op: Parameters<Desk["api"]>[0],
  body: Row,
  id?: string,
  dedupe?: boolean,
) => void;
const messages: Record<string, string> = {
  FORBIDDEN: "当前角色没有操作权限。",
  NOT_FOUND: "记录已失效，请关闭并刷新。",
  INVALID_INPUT: "请核对必填项和数值范围。",
  HEALTH_FUTURE: "记录时间不能晚于当前时间。",
  HEALTH_VERSION_CONFLICT: "这条记录已更新，请关闭后刷新再更正。",
  HEALTH_WITHDRAWN: "这条记录已撤回。",
  HEALTH_KIND_MISMATCH: "不能改变记录类型，请另建记录。",
  MILESTONE_EXISTS: "这个时间已有称重记录，请核对后再提交。",
  IDEMPOTENCY_CONFLICT: "本次请求已处理，请刷新后核对。",
  RESIDENT_DEPARTED: "住户已离园，无法执行此操作。",
  WELFARE_REVIEW_REQUIRED: "请先在福利管理中审核并保存策略，再恢复在园。",
  STILL_AWAY: "住户仍在小住中，请先办妥归还手续。",
  WELFARE_CHANGED: "福利或状态已变化，请关闭后刷新再修改。",
  INVALID_RETURN: "预计回园时间须在未来 30 天内。",
  INVALID_WEIGHT_RANGE: "请同时填写目标体重上下限，并核对大小。",
  UNSAFE_PUBLIC_NOTE: "公开说明中请勿包含联系方式、地址或其他敏感信息。",
};
export function useChange(
  desk: Desk,
  done: (value: Row) => void,
  errors: Record<string, string> = {},
) {
  const [error, set] = useState("");
  const banner = useRef<HTMLParagraphElement>(null);
  const seen = useRef({ key: "", uuid: "" });
  useEffect(() => {
    if (error) banner.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  const save: Change = (op, body, id, dedupe = false) => {
    if (desk.busy) return;
    set("");
    if (dedupe) {
      const key = JSON.stringify({ op, id, body });
      if (seen.current.key !== key)
        seen.current = { key, uuid: crypto.randomUUID() };
      body = { ...body, request_id: seen.current.uuid };
    }
    void desk.run(async () => {
      try {
        const value = await desk.api(op, body, id);
        seen.current = { key: "", uuid: "" };
        done(value);
      } catch (e) {
        const code = e instanceof Error ? e.message : "";
        set(
          errors[code] ??
            messages[code] ??
            (/\p{Script=Han}/u.test(code)
              ? code
              : "操作未完成，请检查网络后重试。"),
        );
      }
    });
  };
  return {
    save,
    feedback: error ? (
      <p ref={banner} role="alert" className="note bad">
        {error}
      </p>
    ) : null,
  };
}
export const labels: Record<string, string> = {
  active: "在园",
  resting: "休养中",
  away: "外出中",
  departed: "已离园",
  maintenance: "维护中",
  paused: "已暂停",
};
export const species = (s: string) =>
  (
    ({
      turtle: "龟",
      rabbit: "兔",
      dog: "犬",
      cat: "猫",
      fish: "鱼",
      bird: "鸟",
      hamster: "仓鼠",
    }) as Record<string, string>
  )[s] ?? s;
export const instant = (ms: number) =>
  new Date(Number(ms)).toISOString().slice(0, 16);
export const parseUTC = (s: string) => Date.parse(s + "Z");
export function Residence({ row: r }: { row: Row }) {
  return (
    <div className="flow">
      <span
        className={
          "pill " +
          (r.health === "active"
            ? ""
            : r.health === "departed"
              ? "neutral"
              : "attn")
        }
      >
        {labels[r.health] ?? "状态待核实"}
      </span>
      {r.maintenance && r.health !== "departed" && (
        <span className="pill attn">小屋维护</span>
      )}
    </div>
  );
}
export function Selection({
  items,
  row,
  choose,
}: {
  items: Row[];
  row: Row;
  choose: (id: string) => void;
}) {
  return (
    <div className="res-picker pane flow between">
      <label className="stretch">
        选择住户
        <select value={row.id} onChange={(e) => choose(e.target.value)}>
          {items.map((r) => (
            <option key={r.id} value={r.id}>
              {r.weight_alert ? "体重提醒 · " : ""}
              {r.name} · {species(r.species)} · {r.id}
            </option>
          ))}
        </select>
      </label>
      <Residence row={row} />
    </div>
  );
}
