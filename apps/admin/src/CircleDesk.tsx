import React, { useState } from "react";
import { operations } from "../../../packages/contracts/operations";
type Props = {
  row: Record<string, any>;
  role: string;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (f: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
type WeeklyGoal = {
  week: string;
  kind: "pat" | "treat";
  count: number;
  target: number;
  max_treats: number;
  locked: boolean;
  completed: boolean;
};
function GoalEditor({
  row,
  role,
  api,
  run,
  refresh,
  goal,
  label,
}: Props & { goal: WeeklyGoal; label: string }) {
  const kind = "pat";
  const [target, setTarget] = useState(
      String(goal.kind === "pat" ? goal.target : 10000),
    ),
    [saving, setSaving] = useState(false);
  const max = 1000000;
  const allowed = ["operations", "admin"].includes(role);
  const update = async () => {
    setSaving(true);
    try {
      await run(async () => {
        try {
          await api(
            "setCircleGoal",
            { week: goal.week, kind, target: Number(target) },
            row.id,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          const reason: Record<string, string> = {
            GOAL_WEEK_INVALID: "本周已结束，请重新选择日期。",
            GOAL_ALREADY_STARTED: "目标已有进度，不能再修改。",
            GOAL_EXCEEDS_WELFARE_LIMIT: "次数超过福利上限，请调低目标。",
          };
          if (reason[message]) {
            await refresh();
            throw new Error(reason[message]);
          }
          throw error;
        }
        await refresh();
      });
    } finally {
      setSaving(false);
    }
  };
  return (
    <details>
      <summary>
        {label} · {goal.week} · {goal.kind === "pat" ? "摸摸" : "见证开饭"}{" "}
        {goal.target.toLocaleString()} 次
        {goal.completed ? " · 已达成" : goal.locked ? " · 已锁定" : ""}
      </summary>
      {goal.locked ? (
        <p>家人已经开始贡献，本周目标已锁定。</p>
      ) : allowed ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void update();
          }}
        >
          <p>一起摸摸 · 只统计陪伴互动，不影响喂食计划。</p>
          <label>
            {label}次数
            <input
              type="number"
              value={target}
              min={1}
              max={max}
              step={1}
              required
              onChange={(e) => setTarget(e.target.value)}
            />
          </label>
          <button
            disabled={saving || Number(target) > max || Number(target) < 1}
          >
            保存{label}
          </button>
        </form>
      ) : (
        <p>仅运营和管理员可调整目标。</p>
      )}
    </details>
  );
}
export function CircleDesk(props: Props) {
  const { row, role, api, run, refresh } = props;
  const [draft, change] = useState<string | null>(null),
    [saving, setSaving] = useState(false);
  const text = draft ?? row.announcement?.body ?? "";
  async function update(clear: boolean) {
    setSaving(true);
    try {
      await run(async () => {
        await api(
          clear ? "clearCircle" : "pinCircle",
          clear ? undefined : { body: text.trim() },
          row.id,
        );
        await refresh();
        change(null);
      });
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <p className="label">
        {row.count} 位家人 · {row.goal.week} 当周
      </p>
      <h2>{row.name}</h2>
      <p>
        {row.goal.kind === "treat" ? "共同见证开饭" : "一起摸摸"}{" "}
        {row.goal.count.toLocaleString()} / {row.goal.target.toLocaleString()}
      </p>
      <progress
        aria-label="每周共同目标"
        max={row.goal.target}
        value={row.goal.count}
      />
      <h3>每周共同目标</h3>
      <small>周一 00:00 UTC 更新。第一笔贡献计入后锁定。</small>
      {[row.goal, row.next_goal].map((g: WeeklyGoal, i: number) => (
        <GoalEditor
          key={[row.id, g.week, g.kind, g.target].join("/")}
          {...props}
          goal={g}
          label={i === 0 ? "本周目标" : "下周目标"}
        />
      ))}
      <h3>置顶公告</h3>
      {row.announcement ? (
        <>
          <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
            {row.announcement.body}
          </p>
          <small>
            {row.announcement.actor === "keeper" ? "饲养员" : "官方"} ·{" "}
            {new Date(row.announcement.updated_ms).toLocaleString("zh-CN")}
          </small>
        </>
      ) : (
        <p>暂时没有公告</p>
      )}
      {["admin", "keeper"].includes(role) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void update(false);
          }}
        >
          <label>
            公告内容
            <textarea
              rows={3}
              style={{
                display: "block",
                width: "100%",
                marginTop: 8,
                font: "inherit",
              }}
              maxLength={500}
              value={text}
              onChange={(e) => change(e.target.value)}
              required
            />
          </label>
          <button disabled={!text.trim() || saving}>发布并置顶</button>{" "}
          {row.announcement && (
            <button
              type="button"
              disabled={saving}
              onClick={() => update(true)}
            >
              撤下公告
            </button>
          )}
        </form>
      )}
      <details>
        <summary>陪伴周榜</summary>
        {row.board.length === 0 ? (
          <p>本周还没有上榜记录。</p>
        ) : (
          <ol>
            {row.board.map((x: any, i: number) => (
              <li key={i} value={x.rank}>
                {x.nickname ?? "匿名家人"} · {x.score} 陪伴值
              </li>
            ))}
          </ol>
        )}
      </details>
    </>
  );
}
