import Link from "next/link";
import styles from "./certificate.module.css";

export default function MissingCertificate() {
  return (
    <article className={styles.missing}>
      <p className="eyebrow" lang="en">
        GROWINGHOME / CERTIFICATE
      </p>
      <h1>这份证书已停止分享</h1>
      <p>链接可能已撤销或失效。你可以联系分享人，获取新的链接。</p>
      <p lang="en">
        This certificate link has expired or been revoked. Ask the person who
        shared it for a new link.
      </p>
      <Link className="btn" href="/">
        回到乐园 <span lang="en">· Park home</span>
      </Link>
    </article>
  );
}
