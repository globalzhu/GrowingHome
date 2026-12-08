import React, { useState } from "react";
import type { operations } from "../../../packages/contracts/operations";

type Props = {
  row: Record<string, any>;
  role: string;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
type Preview = { preview_key: string; video_url: string };
const when = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }) + " UTC";

const status: Record<string, string> = {
  funded: "已筹满，待采购",
  ordered: "已下单，待到货",
  arrived: "待开箱",
  opened: "已开箱",
  pending: "开箱视频待审核",
  approved: "出资人可查看",
  rejected: "请补拍开箱视频",
  withdrawn: "视频已撤回，请补拍",
};

export function WishDesk(props: Props) {
  const { row: r } = props;
  return (
    <WishCard
      key={[r.id, r.state, r.review_state, r.opened_ms].join("/")}
      {...props}
    />
  );
}

function WishCard({ row: r, role, api, busy, run, refresh }: Props) {
  const [file, choose] = useState<File>(),
    [preview, show] = useState<Preview>(),
    [watched, setWatched] = useState(false),
    [error, fail] = useState(""),
    [withdraw, confirm] = useState(false);
  const operator = role === "operations" || role === "admin",
    keeper = role === "keeper" || role === "admin",
    step =
      r.state === "funded"
        ? "ordered"
        : r.state === "ordered"
          ? "arrived"
          : null;

  function update(write: () => Promise<unknown>) {
    return run(async () => {
      try {
        await write();
      } catch (e) {
        if (e instanceof Error && e.message === "WISH_STATE_CHANGED") {
          await refresh();
          throw new Error("这项心愿的进度已更新，请查看最新状态。");
        }
        if (e instanceof Error && e.message === "INVALID_VIDEO")
          throw new Error("无法处理这个视频，请用 MP4 重新上传。");
        throw e;
      }
      show(undefined);
      await refresh();
    });
  }
  function upload(f: File) {
    return update(async () => {
      if (!f.size || f.size > 8_000_000)
        throw new Error("请选择 8 MB 以内的 MP4 视频。");
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(new Error("视频读取失败，请重新选择。"));
        reader.readAsDataURL(f);
      });
      await api("fulfilWish", { state: "opened", video_base64: data }, r.id);
    });
  }
  const review = (decision: "approved" | "withdrawn" | "rejected") =>
    update(() =>
      api(
        "reviewWish",
        {
          decision,
          ...(decision !== "withdrawn"
            ? { preview_key: preview?.preview_key }
            : {}),
        },
        r.id,
      ),
    );
  return (
    <>
      <p className="label">
        {r.type === "unbox" ? "今日任务 · 心愿单开箱" : "心愿单"} · {r.name}
      </p>
      <h2>{r.product}</h2>
      <p>
        <span className="signal">{status[r.review_state ?? r.state]}</span>
      </p>
      {r.arrived_ms != null && <p>到货时间 {when(r.arrived_ms)}</p>}
      {r.task_state === "open" && (
        <p role={r.overdue ? "alert" : undefined}>
          {r.overdue
            ? "已超过三天，请尽快补交。原定截止时间"
            : "请在到货后三天内拍摄。截止时间"}{" "}
          {when(r.due_ms)}
        </p>
      )}
      {r.opened_ms != null && <p>最近提交于 {when(r.opened_ms)}</p>}
      {operator && step && (
        <button
          disabled={busy}
          onClick={() =>
            void update(() => api("fulfilWish", { state: step }, r.id))
          }
        >
          {step === "ordered" ? "确认已下单" : "确认物品已到货"}
        </button>
      )}
      {keeper && r.task_state === "open" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (file && !busy) void upload(file);
          }}
        >
          <label>
            开箱视频（MP4，最多 8 MB）
            <input
              type="file"
              accept="video/mp4"
              capture="environment"
              required
              disabled={busy}
              onChange={(e) => choose(e.target.files?.[0])}
            />
          </label>
          <p>
            <small>
              请遮挡快递单、人脸和地址。系统保留前 30
              秒，去除声音和元数据，审核后供出资人观看。
            </small>
          </p>
          {file && file.size > 8_000_000 && (
            <p role="alert">视频超过 8 MB，请先压缩。</p>
          )}
          <button disabled={busy || !file?.size || file.size > 8_000_000}>
            提交开箱视频
          </button>
        </form>
      )}
      {operator && r.review_state === "pending" && (
        <>
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                fail("");
                show(undefined);
                setWatched(false);
                show(await api("previewWish", undefined, r.id));
              })
            }
          >
            {preview ? "刷新预览" : "预览开箱视频"}
          </button>
          {preview && (
            <>
              <video
                key={preview.preview_key}
                controls
                playsInline
                muted
                aria-label="开箱视频预览"
                className="review-media"
                src={preview.video_url}
                onEnded={() => setWatched(true)}
                onError={() => {
                  setWatched(false);
                  fail("无法播放，请刷新预览后重试。");
                }}
              />
              {error && <p role="alert">{error}</p>}
              <p>
                请完整看完视频，确认开箱物品相符，画面中没有人脸、寄件信息或其他隐私。
              </p>
              <div className="desk-actions">
                <button
                  disabled={busy || !watched}
                  onClick={() => void review("approved")}
                >
                  通过并交付出资人
                </button>
                <button
                  disabled={busy || !watched}
                  onClick={() => void review("rejected")}
                >
                  退回补拍
                </button>
              </div>
            </>
          )}
        </>
      )}
      {operator &&
        r.review_state === "approved" &&
        (withdraw ? (
          <div className="desk-actions">
            <p>撤回后将停止播放并重新派发拍摄任务。已发放的成就会保留。</p>
            <button disabled={busy} onClick={() => void review("withdrawn")}>
              确认撤回
            </button>
            <button disabled={busy} onClick={() => confirm(false)}>
              取消
            </button>
          </div>
        ) : (
          <button disabled={busy} onClick={() => confirm(true)}>
            撤回开箱视频
          </button>
        ))}
    </>
  );
}
