import Link from "next/link";
import { moments } from "./data";
import styles from "./highlights.module.css";

export default async function HighlightsPreview() {
  const page = await moments().catch(() => null);
  const clip = page?.items[0];
  return (
    <Link href="/highlights" prefetch={false} className={styles.preview}>
      <div className={styles.blurb}>
        <p className="eyebrow">FIELD FILMS &nbsp; / &nbsp; 小屋放映室</p>
        <h2>精彩瞬间</h2>
        <p>
          {clip
            ? clip.name + " · " + clip.title + "（模拟画面）"
            : "看住户伸个懒腰，或是认真地吃完一顿饭。"}
        </p>
        <strong>
          观看短片 <span aria-hidden>→</span>
        </strong>
      </div>
      {clip && (
        <div className={styles.still}>
          <img
            loading="lazy"
            src={clip.poster}
            alt={clip.name + " 的短片封面"}
          />
          <span aria-hidden>▶</span>
        </div>
      )}
    </Link>
  );
}
