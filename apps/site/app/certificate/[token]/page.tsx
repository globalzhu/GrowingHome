import { FreshRecords } from "../../residents/fresh";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import styles from "./certificate.module.css";

export const metadata: Metadata = {
  title: "云认养证书 · Cloud adoption certificate",
  description: "一份陪伴的约定。A promise to care from afar.",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer",
};

type Certificate = {
  name: string;
  pet: string;
  started: number;
  serial: string;
  photo: string;
  style: "classic" | "meadow" | "gold";
};

export default async function CertificatePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) notFound();
  const api = process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100";
  const response = await fetch(
    api + "/api/v1/public/certificate/" + encodeURIComponent(token),
    { cache: "no-store" },
  );
  if (response.status === 404 || response.status === 410) notFound();
  if (!response.ok) throw Error("Certificate service unavailable");
  const cert: Certificate = await response.json();
  const date = new Date(cert.started);
  const pretty = (locale: string) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: "UTC",
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(date);
  return (
    <div className={styles.wrap}>
      <FreshRecords />
      <article className={styles.card} data-style={cert.style}>
        <div className={styles.inset}>
          <p className={styles.kicker} lang="en">
            GROWINGHOME · CLOUD ADOPTION
          </p>
          <h1>云认养证书</h1>
          <div className={styles.photo}>
            <img
              alt={cert.name + " 的小屋照片"}
              src={cert.photo}
              referrerPolicy="no-referrer"
              width="480"
              height="270"
            />
          </div>
          <h2>{cert.name}</h2>
          <p className={styles.date}>
            从 <time dateTime={date.toISOString()}>{pretty("zh-CN")}</time>{" "}
            起，我们是家人。
          </p>
          <p className={styles.subtitle} lang="en">
            Family since {pretty("en-US")}.
          </p>
          <div className={styles.serial}>
            证书编号 <span lang="en">No.</span> <bdi>{cert.serial}</bdi>
          </div>
        </div>
      </article>
      <aside className={styles.info}>
        <p>动物可能在不同成长阶段出售或长期留种。陪伴不产生所有权。</p>
        <p lang="en">
          Companionship does not confer ownership. The animal may be sold at different stages of growth or retained for breeding.
        </p>
        <Link href="/download" className="btn">
          获取 App <span lang="en">· Get the app</span>
        </Link>
      </aside>
    </div>
  );
}
