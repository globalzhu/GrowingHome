import { notFound, redirect } from "next/navigation";
import { memorial, RetryRecord } from "../memorial/records";
import {
  displayName,
  resident,
  residentId,
  species,
  status,
  type Profile,
} from "./data";
import { FreshRecords } from "./fresh";
import { Portrait } from "./portrait";
import styles from "./story.module.css";

const kind = {
  weight: "称重",
  vaccine: "疫苗",
  deworming: "驱虫",
  visit: "就诊",
  medication: "用药",
};
const summary = {
  recorded: "已记录",
  completed: "已完成",
  follow_up: "持续跟进",
};
const clock = (n: number) => String(n).padStart(2, "0") + ":00";
function age(months: number) {
  if (!months) return "不足 1 个月";
  const years = Math.floor(months / 12),
    rest = months % 12;
  return [years && years + " 岁", rest && rest + " 个月"]
    .filter(Boolean)
    .join(" ");
}
function Care({ pet }: { pet: Profile }) {
  const { welfare: w } = pet,
    u = w.usage;
  const readings = [
    ["正餐", u.meals + " 餐"],
    ["零食", u.snacks + " / " + u.limit + " 份"],
    [
      "互动",
      !w.play_daily_seconds && !u.play_seconds
        ? "未开放"
        : u.play_seconds + " / " + w.play_daily_seconds + " 秒",
    ],
    [
      "近一小时语音",
      !w.voice_per_hour && !u.voice_hour
        ? "未开放"
        : u.voice_hour + " / " + w.voice_per_hour + " 次",
    ],
  ];
  return (
    <>
      <section className={styles.budget}>
        <div className={styles.title}>
          <h2>今日照护</h2>
          <small>按 UTC 统计</small>
        </div>
        <dl>
          {readings.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p>
          零食、互动和语音按已用量和上限展示。
          {w.quiet_start !== w.quiet_end && (
            <>
              安静时段为 {clock(w.quiet_start)} 至 {clock(w.quiet_end)}（UTC）。
            </>
          )}
        </p>
      </section>
      <div className={styles.logs}>
        <section>
          <h2>健康摘要</h2>
          {pet.health_records.length ? (
            <ul>
              {pet.health_records.map((r, i) => (
                <li key={i}>
                  <time dateTime={r.day}>{r.day}</time>
                  <strong>
                    {kind[r.kind]}
                    {r.grams != null && " · " + r.grams + " 克"}
                  </strong>
                  <span>{summary[r.public_summary]}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p>暂无公开的健康记录。</p>
          )}
        </section>
        <section>
          <h2>今日粮仓台账</h2>
          <p>本地演示的克数来自模拟料仓扣减，实际进食量需由照护人员观察。</p>
          {w.ledger.length ? (
            <ul>
              {w.ledger.map((r, i) => {
                const ts = new Date(r.served_ms).toISOString();
                return (
                  <li key={i}>
                    <time dateTime={ts}>{ts.slice(11, 16)} UTC</time>
                    <strong>{r.kind === "meal" ? "正餐" : "零食"}</strong>
                    <span>{r.grams === null ? "已送达" : r.grams + " 克"}</span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>今天还没有确认送达的餐食。</p>
          )}
        </section>
      </div>
    </>
  );
}

export async function ResidentStory({
  id,
  path = "/" + id,
}: {
  id: string;
  path?: string;
}) {
  if (!residentId.safeParse(id).success) notFound();
  const record = await memorial(id);
  if (record === undefined) return <RetryRecord path={path} />;
  if (record) redirect("/memorial/" + id);
  const r = await resident(id);
  if (r === null) notFound();
  if (!r || r.id !== id) return <RetryRecord path={path} />;
  if (r.health === "departed") redirect("/memorial/" + id);
  const facts = [
    species(r),
    r.breed,
    r.sex === "female" ? "雌性" : r.sex === "male" ? "雄性" : "",
    r.age_months != null
      ? (r.age_estimated ? "约 " : "") + age(r.age_months)
      : null,
  ].filter(Boolean);
  return (
    <article className={styles.profile}>
      <FreshRecords />
      <div className={styles.top}>
        <a href="/stories">← 住户故事</a>
        <small>GROWINGHOME / FIELD NOTES</small>
      </div>
      <div className={styles.intro}>
        <figure>
          <Portrait pet={r} photo={r.photo_id} />
          {!r.photo_id && <figcaption>住户插画</figcaption>}
        </figure>
        <div>
          <div className={styles.status}>
            {status[r.health]}
            {r.arrival && (
              <span>
                {" "}
                · <time dateTime={r.arrival}>{r.arrival}</time> 入园
              </span>
            )}
          </div>
          <h1>
            <bdi>{displayName(r)}</bdi>
          </h1>
          <p className={styles.facts}>{facts.join(" · ")}</p>
          {!!r.tags.length && (
            <ul className={styles.tags}>
              {r.tags.map((tag, i) => (
                <li key={i}>
                  <bdi>{tag}</bdi>
                </li>
              ))}
            </ul>
          )}
          {r.intro && <p dir="auto">{r.intro}</p>}
          {r.welfare.public_note && (
            <p className={styles.note} dir="auto">
              {r.welfare.public_note}
            </p>
          )}
          {r.health === "away" && r.welfare.return_ms != null && (
            <p>
              预计返回时间{" "}
              <time dateTime={new Date(r.welfare.return_ms).toISOString()}>
                {new Date(r.welfare.return_ms)
                  .toISOString()
                  .slice(0, 16)
                  .replace("T", " ")}{" "}
                UTC
              </time>
            </p>
          )}
          <div className="buttons">
            <a className="btn" href="/download">
              获取 App
            </a>
            <a className="secondary" href={"/highlights?pet=" + id}>
              它的精彩瞬间 →
            </a>
          </div>
        </div>
      </div>
      <Care pet={r} />
    </article>
  );
}
