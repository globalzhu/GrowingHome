import { connection } from "next/server";
import Link from "next/link";

type Memorial = {
  pet: string;
  name: string;
  species: string;
  reason: "sold" | "died" | "adopted" | "retired" | "unknown";
  departed_ms: number | null;
  arrival_ms: number | null;
  tribute: string;
  photo: string;
  diary_days: number;
  simulation: boolean;
};

// Only a confirmed 404 means that no departure record is available.
export async function memorial(
  id: string,
): Promise<Memorial | null | undefined> {
  await connection();
  try {
    const url = new URL(
      "/api/v1/pets/" + encodeURIComponent(id) + "/memorial",
      process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100",
    );
    const r = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    if (r.status === 404) return null;
    if (!r.ok) return undefined;
    const data: Memorial = await r.json();
    if (
      data.pet !== id ||
      !["sold", "died", "adopted", "retired", "unknown"].includes(data.reason)
    )
      return undefined;
    return data;
  } catch {
    return undefined;
  }
}

export function RetryRecord({ path }: { path: string }) {
  return (
    <article>
      <p className="eyebrow">GROWINGHOME / 住户档案</p>
      <h1>暂时无法读取住户记录</h1>
      <p>请稍后重试，确认最新的住户状态。</p>
      <div className="buttons">
        <a className="btn" href={path}>
          重新加载
        </a>
        <Link href="/stories" className="secondary">
          返回住户故事
        </Link>
      </div>
    </article>
  );
}
