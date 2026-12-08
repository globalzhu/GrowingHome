import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { memorial, RetryRecord } from "../records";
import styles from "./memorial.module.css";

export const metadata: Metadata = {
  title: "住户纪念页",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer",
};
const reasons = {
  died: "离世",
  adopted: "被领养",
  sold: "已售出并离开小屋",
  retired: "退休",
  unknown: "已离园，资料不完整",
};
const species: Record<string, string> = {
  turtle: "龟",
  rabbit: "兔",
  dog: "狗",
  cat: "猫",
};
const date = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "long",
  timeZone: "UTC",
});
function DateStamp({ value }: { value: number | null }) {
  return value === null ? (
    <>未记录</>
  ) : (
    <time dateTime={new Date(value).toISOString()}>{date.format(value)}</time>
  );
}
export default async function MemorialPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) notFound();
  const record = await memorial(id);
  if (record === undefined)
    return <RetryRecord path={"/memorial/" + encodeURIComponent(id)} />;
  if (record === null) notFound();
  return (
    <article className={styles.archive}>
      <div className={styles.heading}>
        <span>住户纪念页</span>
        <span lang="en">GROWINGHOME · ARCHIVE</span>
      </div>
      <figure>
        <img src={record.photo} alt={record.name + " 的小屋留影"} />
        {record.simulation && <figcaption>模拟画面</figcaption>}
      </figure>
      <div className={styles.content}>
        <h1>
          <bdi>{record.name}</bdi> 的纪念页
        </h1>
        <p className={styles.status}>
          {species[record.species] || record.species}　·　
          {reasons[record.reason]}
        </p>
        {record.tribute && (
          <section className={styles.message}>
            <h2>照护团队寄语</h2>
            <p dir="auto">{record.tribute}</p>
          </section>
        )}
        <dl className={styles.dates}>
          <div>
            <dt>入园日期</dt>
            <dd>
              <DateStamp value={record.arrival_ms} />
            </dd>
          </div>
          <div>
            <dt>离园日期</dt>
            <dd>
              <DateStamp value={record.departed_ms} />
            </dd>
          </div>
          <div>
            <dt>公开日记</dt>
            <dd>
              {record.departed_ms === null
                ? "未记录"
                : record.diary_days + " 篇"}
            </dd>
          </div>
        </dl>
        <small>日期按 UTC 记录</small>
        <Link className={styles.back} href="/stories">
          ← 返回住户故事
        </Link>
      </div>
    </article>
  );
}
