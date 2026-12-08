import React, { useEffect, useState } from "react";
import type { FarmProps } from "./FarmData";
import { stamp } from "./SupportCommon";

type Props = Pick<FarmProps, "api" | "run" | "refresh" | "busy"> & {
  tankId: string;
};
type Period = {
  id: string;
  due_ms: number;
  eligible: boolean;
  reviewed: boolean;
};
const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16);

export function AquaticMealReview({ tankId, api, run, refresh, busy }: Props) {
  const [load, setLoad] = useState(0);
  const [data, setData] = useState<{
    items: Period[];
    as_of_ms: number;
  } | null>(null);
  const [failure, setFailure] = useState(false);
  useEffect(() => {
    let current = true;
    setFailure(false);
    setData(null);
    api("fishMealDesk", undefined, tankId)
      .then((d) => {
        if (current) setData(d);
      })
      .catch(() => {
        if (current) setFailure(true);
      });
    return () => {
      current = false;
    };
  }, [tankId, load]);
  return (
    <details className="stack">
      <summary>鱼群取食核对</summary>
      <p>
        只记录当场看到的群体取食。无需操作投喂设备，也不能据此推断单条鱼的进食量。仅显示最近
        24 小时已到时的计划。
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => setLoad((n) => n + 1)}
      >
        刷新观察时段
      </button>
      {failure ? (
        <p role="alert">暂时无法读取观察时段，请刷新重试。</p>
      ) : !data ? (
        <p>正在读取…</p>
      ) : data.items.length === 0 ? (
        <p>还没有到时的观察计划。</p>
      ) : (
        data.items.map((r) => (
          <div key={r.id}>
            <h4>{stamp(r.due_ms)}</h4>
            {r.reviewed ? (
              <p>已核对鱼群取食</p>
            ) : !r.eligible ? (
              <p>观察计划暂停，结果未知。</p>
            ) : (
              <form
                className="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  const fields = new FormData(event.currentTarget);
                  const body = {
                    request_id: crypto.randomUUID(),
                    group_observed: fields.has("observed"),
                    reviewed: fields.has("reviewed"),
                    observed_ms: Date.parse(
                      String(fields.get("time")) + ":00Z",
                    ),
                    evidence_ref: String(fields.get("evidence")).trim(),
                  };
                  void run(async () => {
                    await api("reviewFishMeal", body, r.id);
                    setLoad((n) => n + 1);
                    await refresh();
                  });
                }}
              >
                <label>
                  实际观察时间（UTC）
                  <input
                    required
                    name="time"
                    type="datetime-local"
                    min={minute(r.due_ms)}
                    max={minute(Math.min(r.due_ms + 1799999, data.as_of_ms))}
                    defaultValue={minute(r.due_ms)}
                  />
                </label>
                <label>
                  内部证据编号
                  <input
                    required
                    name="evidence"
                    autoComplete="off"
                    minLength={4}
                    maxLength={120}
                    pattern="[A-Za-z0-9][A-Za-z0-9_.\x2D]{3,119}"
                  />
                </label>
                <p>
                  限开餐后 30 分钟内的观察。编号使用 4–120
                  个英文字母、数字、点、短横线或下划线，禁止填写网址、姓名和地点。
                </p>
                <label>
                  <input type="checkbox" required name="observed" />
                  我亲眼观察到鱼群取食
                </label>
                <label>
                  <input type="checkbox" required name="reviewed" />
                  已核对原始证据、日期和计划时段，确认生成群体观察回执
                </label>
                <button type="submit" disabled={busy}>
                  确认群体取食记录
                </button>
              </form>
            )}
          </div>
        ))
      )}
    </details>
  );
}
