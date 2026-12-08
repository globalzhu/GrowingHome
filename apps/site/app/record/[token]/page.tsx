import { notFound } from "next/navigation";
import { FreshRecords } from "../../residents/fresh";
export const metadata = {
  title: "成长履历",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer" as const,
};
const labels: Record<string, string> = {
  hatchling: "幼苗",
  juvenile: "幼体",
  subadult: "亚成体",
  adult: "成年",
};
type Item = {
  day: string;
  stage: string | null;
  kind: string;
  grade: string | null;
  weight_g: number | null;
  revision: boolean;
};
export default async function RecordPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) notFound();
  const r = await fetch(
    (process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100") +
      "/api/v1/public/farm-records/" +
      token,
    { cache: "no-store", redirect: "error" },
  );
  if ([404, 410].includes(r.status)) notFound();
  if (!r.ok) throw Error("Record unavailable");
  const data: { from_day: string; mode: string; records: Item[] } =
    await r.json();
  return (
    <article>
      <FreshRecords />
      <p className="eyebrow">
        GROWINGHOME / {data.mode === "simulation" ? "模拟记录" : "授权记录"}
      </p>
      <h1>成长履历</h1>
      <p>
        自 {data.from_day}{" "}
        入批，以下为获准分享的成长记录。品级按当时阶段人工确认。
      </p>
      <div className="questions">
        {data.records.map((e, i) => (
          <section key={i}>
            <p className="eyebrow">
              {e.day}
              {e.revision && " · 更正记录"}
            </p>
            <h2>
              {labels[e.stage ?? ""] ?? "记录"} ·{" "}
              {e.kind === "grade"
                ? e.grade === "premium"
                  ? "人工评级为精品"
                  : "人工评级为普通"
                : e.weight_g !== null
                  ? "体重 " + e.weight_g + " 克"
                  : "阶段确认"}
            </h2>
          </section>
        ))}
      </div>
      <p>
        这是有限期的只读记录。陪伴不产生所有权，动物可能在不同成长阶段出售或长期留种。
      </p>
    </article>
  );
}
