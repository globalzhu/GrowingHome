import { connection } from "next/server";
import { RetryRecord } from "../memorial/records";
import { displayName, residents, species, status } from "../residents/data";
import { FreshRecords } from "../residents/fresh";
import { Portrait } from "../residents/portrait";
import styles from "../residents/story.module.css";

export const metadata = { title: "它们的故事", robots: { noarchive: true } };
export default async function Stories() {
  await connection();
  const data = await residents();
  if (!data) return <RetryRecord path="/stories" />;
  return (
    <section className={styles.directory}>
      <FreshRecords />
      <p className="eyebrow">GROWINGHOME / FIELD NOTES</p>
      <h1>它们的故事</h1>
      <p>认识乐园里的住户，看看它们今天的餐食和照护记录。</p>
      <div className={styles.list}>
        {data.items.map((pet) => {
          const gone = pet.health === "departed";
          const path = gone
            ? "/memorial/" + pet.id
            : ["clover", "moss"].includes(pet.id)
              ? "/" + pet.id
              : "/highlights/resident/" + pet.id;
          return (
            <a key={pet.id} href={path}>
              <Portrait pet={pet} />
              <div>
                <span>
                  {species(pet)} · {status[pet.health]}
                </span>
                <h2>
                  <bdi>{displayName(pet)}</bdi>
                </h2>
                <strong>{gone ? "前往纪念页" : "查看住户档案"} →</strong>
              </div>
            </a>
          );
        })}
      </div>
      {!data.items.length && <p>暂时没有住户故事。</p>}
      <a className="btn" href="/download">
        获取 App
      </a>
    </section>
  );
}
