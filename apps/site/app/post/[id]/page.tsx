import { FreshRecords } from "../../residents/fresh";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import styles from "./post.module.css";

export const metadata: Metadata = {
  title: "乐园动态 · Park notes",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer",
};
const badges: Record<string, string> = {
  keeper: "饲养员",
  operations: "官方",
  admin: "官方",
  vet: "兽医",
};
const topics: Record<string, string> = {
  unboxing: "心愿开箱",
  diary: "日记精选",
  checkup: "体检记录",
};
async function get(path: string) {
  const r = await fetch(
    (process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100") + "/api/v1/" + path,
    { cache: "no-store" },
  );
  if (r.status === 404 || r.status === 410) notFound();
  if (!r.ok) throw Error("Community unavailable");
  return r.json();
}
export default async function SharedPost({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  )
    notFound();
  const post = await get("public/posts/" + id);
  const photo =
    post.attachment === "photo" ? await get("posts/" + id + "/image") : null;
  const date = new Date(post.ts);
  return (
    <div className={styles.layout}>
      <FreshRecords />
      <article className={styles.note}>
        <div className={styles.heading}>
          <span>乐园动态</span>
          <span lang="en">PARK NOTES</span>
        </div>
        <div className={styles.content}>
          <h1>{post.resident} 的小屋</h1>
          <div className={styles.author}>
            <bdi>
              {post.official
                ? badges[post.official] + " · " + topics[post.category]
                : post.nickname}
            </bdi>
            <time dateTime={date.toISOString()}>
              {new Intl.DateTimeFormat("zh-CN", {
                timeZone: "UTC",
                dateStyle: "medium",
              }).format(date)}
            </time>
          </div>
          {photo && (
            <img
              className={styles.photo}
              src={"data:image/png;base64," + photo.png_base64}
              alt={post.resident + " 的拍立得"}
            />
          )}
          {post.video_url && (
            <video
              controls
              playsInline
              preload="metadata"
              src={post.video_url}
              aria-label={post.resident + " 的照护回执"}
            />
          )}
          <p dir="auto">{post.body}</p>
          <div className={styles.stats}>
            <span>♡　{post.likes} 人喜欢</span>
            <span>{post.comments} 条评论</span>
          </div>
        </div>
      </article>
      <div className={styles.invite}>
        {post.departed ? (
          <>
            <h2>回忆里的 {post.resident}</h2>
            <p>它已离开小屋。这里保留的是曾经分享的记录。</p>
            <Link
              className="btn"
              href={"/memorial/" + encodeURIComponent(post.pet)}
            >
              查看告别记录
            </Link>
          </>
        ) : (
          <>
            <h2>和 {post.resident} 见面</h2>
            <p>在 GrowingHome 看看小屋里的日常，和其他家人聊聊。</p>
            <Link className="btn" href="/download">
              获取 App
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
