import React, { useState } from "react";
import { operations } from "../../../packages/contracts/operations";
type Props = {
  tab: string;
  role: string;
  row: Record<string, any>;
  busy: boolean;
  api: (
    key: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (job: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const categories: Record<string, string> = {
  diary: "日记精选",
  checkup: "体检记录",
};
const badges: Record<string, string> = {
  keeper: "饲养员",
  vet: "兽医",
  operations: "运营",
  admin: "管理员",
};
const channels: Record<string, string> = {
  chat: "小屋聊天",
  post: "广场动态",
  comment: "动态评论",
  family: "亲友团",
};
const signals: Record<string, string> = {
  CONTACT_INFORMATION: "联系方式",
  ABUSIVE_LANGUAGE: "不友善的用语",
  LINK_OR_IDENTIFIER: "链接或个人标识",
};
export function CommunityDesk({
  tab,
  row: r,
  role,
  api,
  run,
  busy,
  refresh,
}: Props) {
  const [draft, edit] = useState(""),
    [category, choose] = useState("diary"),
    [reason, setReason] = useState(""),
    [hours, duration] = useState(24),
    [attachment, show] = useState<Record<string, string>>(),
    [viewed, setViewed] = useState(false);
  const act = (op: keyof typeof operations, body?: object, id = r.id) =>
    run(async () => {
      await api(op, body, id);
      await refresh();
    });
  if (tab === "官方动态")
    return (
      <>
        <p className="label">发布人 · {badges[role]}</p>
        <h2>{r.name}</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api("officialPost", {
                pet: r.id,
                category,
                body: draft.trim(),
              });
              edit("");
              await refresh();
            });
          }}
        >
          <label>
            动态类型
            <select value={category} onChange={(e) => choose(e.target.value)}>
              {Object.entries(categories).map(([k, v]) => (
                <option value={k} key={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            正文
            <textarea
              rows={4}
              value={draft}
              onChange={(e) => edit(e.target.value)}
              maxLength={600}
              required
            />
          </label>
          <p>发布后所有人都能看到。请核对记录，去掉地点和个人联系方式。</p>
          <button disabled={busy || !draft.trim()}>发布官方动态</button>
        </form>
        {r.posts.map((p: any) => (
          <div className="dispatch" key={p.id}>
            <small>
              {badges[p.official]} · {categories[p.category] ?? "历史动态"}
            </small>
            <p>{p.body}</p>
            {[p.official, "operations", "admin"].includes(role) && (
              <button
                disabled={busy}
                onClick={() => act("withdrawOfficial", undefined, p.id)}
              >
                撤下动态
              </button>
            )}
          </div>
        ))}
      </>
    );
  if (tab === "禁言管理")
    return (
      <>
        <p className="label">禁言中</p>
        <h2>{r.nickname}</h2>
        <p>{r.reason}</p>
        <p>截至 {new Date(r.until_ms).toLocaleString("zh-CN")}</p>
        <button disabled={busy} onClick={() => act("unmuteMember")}>
          解除禁言
        </button>
      </>
    );
  return (
    <>
      <p className="label">
        {channels[r.channel]} · {r.pet} ·{" "}
        {r.reports?.length ? "已举报" : "待复核"}
      </p>
      <h2>{r.nickname}</h2>
      {r.flags.map((f: string) => (
        <strong className="signal" key={f}>
          {signals[f] ?? f}
        </strong>
      ))}
      <p className="submission">{r.body}</p>
      {r.reports?.map((why: string, i: number) => (
        <p key={i}>举报原因　{why}</p>
      ))}
      {r.attachment &&
        (!attachment ? (
          <button
            disabled={busy}
            onClick={() =>
              run(async () =>
                show(await api("reviewAttachment", undefined, r.id)),
              )
            }
          >
            预览附件
          </button>
        ) : attachment.png_base64 ? (
          <img
            className="review-media"
            src={"data:image/png;base64," + attachment.png_base64}
            onLoad={() => setViewed(true)}
            alt="待审核拍立得"
          />
        ) : (
          <video
            className="review-media"
            playsInline
            controls
            src={attachment.video_url}
            onEnded={() => setViewed(true)}
          />
        ))}
      {r.attachment && !viewed && <p>请先查看完整附件。</p>}
      {attachment && (
        <button
          disabled={busy}
          onClick={() => {
            setViewed(false);
            show(undefined);
          }}
        >
          关闭预览
        </button>
      )}
      <div className="desk-actions">
        <button
          disabled={busy || (!!r.attachment && !viewed)}
          onClick={() =>
            act("moderate", {
              decision: "published",
              preview_key: attachment?.preview_key,
            })
          }
        >
          {r.state === "published" ? "保留内容" : "审核通过"}
        </button>
        <button
          disabled={busy}
          onClick={() => act("moderate", { decision: "rejected" })}
        >
          {r.state === "published" ? "撤下内容" : "拒绝发布"}
        </button>
      </div>
      {r.owner_id &&
        (r.muted_until ? (
          <p>已禁言至 {new Date(r.muted_until).toLocaleString("zh-CN")}</p>
        ) : (
          <details>
            <summary>限制发言</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(
                  "muteMember",
                  { hours, reason: reason.trim() },
                  r.owner_id,
                );
              }}
            >
              <label>
                禁言时长
                <select
                  value={hours}
                  onChange={(e) => duration(Number(e.target.value))}
                >
                  {[1, 24, 72, 168, 720].map((h) => (
                    <option key={h} value={h}>
                      {h} 小时
                    </option>
                  ))}
                </select>
              </label>
              <label>
                处置原因
                <input
                  required
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={160}
                />
              </label>
              <button disabled={busy || !reason.trim()}>确认禁言</button>
            </form>
          </details>
        ))}
    </>
  );
}
