import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
type Props = {
  row: Record<string, any>;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const names: Record<string, [string, string]> = {
  first_treat: ["第一次见证开饭", "免费加入正餐观察，确认执行一份后点亮。"],
  night_owl: ["深夜守护者", "UTC 00:00 至 04:59 完成看望、摸摸或见证开饭。"],
  ten_hours: ["陪伴满十小时", "每次通过验证的 30 秒看望累计一次。"],
  all_quests: ["完成当日三个任务", "达成时立即点亮，不需要先领取爱心。"],
  team_pats: ["亲友团摸摸达人", "亲友团共同完成当周摸摸目标。"],
  team_treats: [
    "亲友团共享餐桌",
    "亲友团共同见证当周计划中的正餐，同一餐只计一次。",
  ],
  care_days: ["常来看看", "累计陪伴天数，间隔几天也会保留进度。"],
  snapshot_collection: ["留影收藏家", "累计成功保存的拍立得数量。"],
};
export function AchievementDesk(props: Props) {
  const { row } = props;
  return (
    <Editor
      key={JSON.stringify([row.id, row.target, row.position, row.enabled])}
      {...props}
    />
  );
}
function Editor({ row, busy, api, run, refresh }: Props) {
  const [target, setTarget] = useState(String(row.target));
  const [position, setPosition] = useState(String(row.position));
  const [enabled, setEnabled] = useState(Boolean(row.enabled));
  const [name, rule] = names[row.id] ?? [row.id, ""];
  const edited =
    Number(target) !== row.target ||
    Number(position) !== row.position ||
    enabled !== row.enabled;
  return (
    <>
      <p className="label">
        {row.enabled ? "发放中" : "已暂停"} · 已有 {row.earned_count} 人获得
      </p>
      <h2>{name}</h2>
      <p>{rule}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api(
              "updateAchievement",
              { target: Number(target), enabled, position: Number(position) },
              row.id,
            );
            await refresh();
          });
        }}
      >
        {row.configurable ? (
          <>
            <label>
              达标{row.id === "care_days" ? "天数" : "张数"}
              <input
                type="number"
                min={1}
                max={100000}
                step={1}
                required
                value={target}
                disabled={busy}
                onChange={(e) => setTarget(e.target.value)}
              />
            </label>
            <label>
              发放状态
              <select
                value={enabled ? "yes" : "no"}
                onChange={(e) => setEnabled(e.target.value === "yes")}
                disabled={busy}
              >
                <option value="yes">发放中</option>
                <option value="no">暂停发放</option>
              </select>
            </label>
            <small>
              暂停期间继续记录进度。降低门槛或恢复发放时会补发。已获得的徽章永久保留。
            </small>
          </>
        ) : (
          <small>核心成就的条件固定，始终发放。</small>
        )}
        <label>
          展示顺序（数字越小越靠前）
          <input
            type="number"
            min={1}
            max={999}
            step={1}
            required
            value={position}
            disabled={busy}
            onChange={(e) => setPosition(e.target.value)}
          />
        </label>
        <button disabled={!edited || busy}>保存成就设置</button>
      </form>
    </>
  );
}
