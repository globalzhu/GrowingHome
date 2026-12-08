import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ReceiptPlayer } from "./player";

export const metadata: Metadata = {
  title: "共同见证的一餐",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer",
};
export default async function Share({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(token)) notFound();
  const r = await fetch(
    (process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100") +
      "/api/v1/public/share/" +
      encodeURIComponent(token),
    { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000) },
  ).catch(() => null);
  if (r?.status === 404) notFound();
  if (!r?.ok)
    return (
      <article>
        <h1>暂时无法读取这份回执</h1>
        <p>请稍后重新打开，或检查网络后重试。</p>
        <a className="btn" href={"/share/" + encodeURIComponent(token)}>
          重新加载
        </a>
      </article>
    );
  const v = await r.json();
  const participants =
    Number.isSafeInteger(v.participants) && v.participants > 0
      ? v.participants
      : 0;
  if (v.kind === "group_observation") {
    const at = v.aquatic?.observed_ms;
    if (
      v.aquatic?.kind !== "fish_group" ||
      !Number.isSafeInteger(at) ||
      !Number.isFinite(new Date(at).getTime())
    )
      notFound();
    return (
      <article
        style={{
          marginBlock: "clamp(18px,4vw,48px)",
          overflowWrap: "anywhere",
        }}
      >
        <p className="eyebrow">GROWINGHOME / OBSERVATION</p>
        <h1>鱼群取食观察回执</h1>
        <p>{new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC</p>
        <p>
          照护人员观察到鱼群中有取食行为。无法确认某条鱼是否进食或进食多少。
        </p>
        {v.aquatic?.simulation === true && <p>模拟记录，非现场观察。</p>}
        {participants > 0 && <p>{participants} 位伙伴共同见证</p>}
        <Link className="btn" href="/download">
          获取 App
        </Link>
      </article>
    );
  }
  return (
    <article
      style={{
        marginBlock: "clamp(18px, 4vw, 48px)",
        overflowWrap: "anywhere",
      }}
    >
      <p className="eyebrow" style={{ marginTop: 0 }}>
        GROWINGHOME / MEAL RECEIPT
      </p>
      <h1 style={{ fontSize: "clamp(27px, 6vw, 38px)", margin: "10px 0 20px" }}>
        共同见证的一餐
      </h1>
      <ReceiptPlayer
        participants={participants}
        src={v.kind === "video" ? v.media.landscape : v.media.image}
        video={v.kind === "video"}
      />
      <p style={{ margin: "10px 0 18px", fontSize: 15 }}>
        <span style={{ color: "#596c4d", fontWeight: 600 }}>
          {v.kind === "video" ? "模拟画面" : "示意图 · 不代表当餐实拍"}
        </span>
        {participants > 0 && ` · ${participants} 位伙伴共同见证`}
      </p>
      <Link className="btn" href="/download">
        获取 App
      </Link>
    </article>
  );
}
