import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
const kinds: Record<string, string> = {
  meal: "进食",
  play: "互动",
  activity: "活动增加",
  stretch: "疑似伸展",
  receipt: "公开回执",
};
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
export function HighlightDesk({ row: r, busy, api, run, refresh }: Props) {
  const [preview, show] = useState<{
      preview_key: string;
      video_url: string;
    }>(),
    [viewed, setViewed] = useState(false),
    [title, edit] = useState(""),
    [failure, fail] = useState(false);
  const decide = (decision: string) =>
    run(async () => {
      await api(
        "reviewHighlight",
        decision === "published"
          ? { decision, title: title.trim(), preview_key: preview?.preview_key }
          : { decision },
        r.id,
      );
      show(undefined);
      setViewed(false);
      await refresh();
    });
  return (
    <>
      <p className="label">
        {r.state === "failed"
          ? "剪辑失败"
          : r.state === "pending"
            ? "待选片"
            : "已发布"}{" "}
        · {kinds[r.kind]} · 模拟
      </p>
      <h2>{r.name}</h2>
      <p>
        {new Date(r.captured_ms).toLocaleString("zh-CN")} ·{" "}
        {Math.round(r.score * 100)} 分
      </p>
      {r.kind === "receipt" && <p>作者撤回公开动态后，短片将自动隐藏。</p>}
      {r.state === "failed" ? (
        <button disabled={busy} onClick={() => decide("retry")}>
          重新剪辑
        </button>
      ) : r.state === "published" ? (
        <>
          <p>{r.title}</p>
          <video
            aria-label="已发布短片"
            src={"/media/highlights/" + r.id + "/main.mp4"}
            controls
            muted
            playsInline
            preload="none"
            style={{ width: "100%", maxHeight: 320 }}
          />
          <button disabled={busy} onClick={() => decide("withdrawn")}>
            撤下短片
          </button>
        </>
      ) : (
        <>
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                setViewed(false);
                fail(false);
                show(await api("previewHighlight", undefined, r.id));
              })
            }
          >
            {preview ? "刷新预览" : "预览候选片"}
          </button>
          {preview && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (viewed && title.trim() && !busy) void decide("published");
              }}
            >
              <video
                key={preview.preview_key}
                aria-label="候选片预览"
                controls
                muted
                playsInline
                onPlaying={() => setViewed(true)}
                onError={() => {
                  fail(true);
                  setViewed(false);
                }}
                src={preview.video_url}
                style={{
                  marginTop: 14,
                  width: "100%",
                  maxHeight: 330,
                  background: "#182c23",
                  borderRadius: 12,
                }}
              />
              {failure ? (
                <p role="alert">预览不可用，请刷新候选列表。</p>
              ) : (
                <p>请先播放并检查内容，确认适合在 App 和官网展示。</p>
              )}
              <label>
                短片标题
                <input
                  required
                  value={title}
                  maxLength={60}
                  onChange={(e) => edit(e.target.value)}
                />
              </label>
              <button disabled={busy || !viewed || failure || !title.trim()}>
                发布到精彩瞬间
              </button>
            </form>
          )}
          <p>
            <button disabled={busy} onClick={() => decide("rejected")}>
              不采用
            </button>
          </p>
        </>
      )}
    </>
  );
}
