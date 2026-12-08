import Link from "next/link";
export default function MissingPost() {
  return (
    <article>
      <p className="eyebrow">GROWINGHOME · PARK NOTES</p>
      <h1>这条动态已不可见</h1>
      <p>内容可能已被撤下，或者链接有误。</p>
      <Link className="btn" href="/stories">
        看看住户的故事
      </Link>
    </article>
  );
}
