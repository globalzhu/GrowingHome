import React, { useEffect, useState } from "react";
import type { KeeperGrowthView } from "../../../packages/contracts/keeper-plan";
import type { Desk } from "./SupportCommon";

type Archive = NonNullable<KeeperGrowthView["archive"]>;
type Entry = KeeperGrowthView["entries"][number];
const beijing = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const keeperTime = (at: number | null) =>
  at == null ? "" : beijing.format(at);

function Trend({
  points,
  label,
  unit,
}: {
  points: { at: number; value: number }[];
  label: string;
  unit: string;
}) {
  if (points.length < 2)
    return points.length ? <small>仅加载 1 次测量，暂无曲线</small> : null;
  const first = points[0].at,
    last = points[points.length - 1].at;
  const values = points.map((p) => p.value);
  const min = Math.min(...values),
    max = Math.max(...values);
  const dots = points.map(({ at, value }, i) => ({
    x:
      6 +
      188 *
        (last > first
          ? (at - first) / (last - first)
          : i / (points.length - 1)),
    y: min === max ? 34 : 59 - (50 * (value - min)) / (max - min),
    title: keeperTime(at) + " · " + value + " " + unit,
  }));
  return (
    <figure className="keeper-trend">
      <svg
        viewBox="0 0 200 68"
        role="img"
        aria-label={label + "成长曲线，共 " + points.length + " 个测量点"}
      >
        <path d="M6 9H194 M6 34H194 M6 59H194" stroke="#cfdfd5" />
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
          points={dots.map((d) => d.x + "," + d.y).join(" ")}
        />
        {dots.map((dot, i) => (
          <circle
            key={i}
            cx={dot.x}
            cy={dot.y}
            r="3.5"
            stroke="white"
            fill="currentColor"
          >
            <title>{dot.title}</title>
          </circle>
        ))}
      </svg>
      <figcaption>
        <small>
          {keeperTime(first).slice(0, 10)}
          <br />
          {points[0].value} {unit}
        </small>
        <small>
          {keeperTime(last).slice(0, 10)}
          <br />
          {points[points.length - 1].value} {unit}
        </small>
      </figcaption>
    </figure>
  );
}

function Measurement({
  label,
  unit,
  value,
  first,
  count,
  at,
  points,
}: {
  label: string;
  unit: string;
  value: number | null;
  first: number | null;
  count: number;
  at: number | null;
  points: { at: number; value: number }[];
}) {
  const change =
    value != null && first != null && count > 1
      ? Number((value - first).toFixed(3))
      : null;
  return (
    <div>
      <dt>
        {label} · {count} 次
      </dt>
      <dd>
        <strong>{value == null ? "暂无记录" : value + " " + unit}</strong>
        {change != null && (
          <small>
            较首次{change > 0 ? " +" : " "}
            {change} {unit}
          </small>
        )}
        {at != null && <small>{keeperTime(at)}</small>}
        <Trend label={label} unit={unit} points={points} />
      </dd>
    </div>
  );
}

function Summary({
  archive: a,
  member,
  entries,
}: {
  archive: Archive | null;
  member?: string;
  entries: Entry[];
}) {
  if (!a)
    return (
      <p className="note">
        暂无关联的爱宠档案。请在「单元摄像头直播」核对爱宠账号和单元关联。
      </p>
    );
  return (
    <div className="stack">
      <div>
        <strong>
          {a.name} · {a.species}
        </strong>
        <p>
          {a.age && <>登记年龄 {a.age}　</>}
          {a.since != null && <>{keeperTime(a.since)} 起　</>}共 {a.count}{" "}
          条记录
        </p>
        <small>
          本账号共有 {a.telemetry} 条监测记录、{a.reels} 个归档片段、{a.videos}{" "}
          条已发布短视频、{a.reviews} 条分析记录、{a.plans} 条计划记录和{" "}
          {a.executions} 条执行记录。
        </small>
        <small>
          最近一次同缸水温{"　"}
          {a.waterC == null
            ? "暂无记录"
            : a.waterC + " °C　" + keeperTime(a.waterAt)}
        </small>
      </div>
      <div className="keeper-members">
        {a.people
          .filter((p) => !member || p.member === member)
          .map((p) => {
            const measurements = entries
              .filter((e) => e.member === p.member)
              .reverse();
            const series = (kind: "grams" | "cm") =>
              measurements.flatMap((e) =>
                e[kind] == null ? [] : [{ at: e.at, value: e[kind] }],
              );
            return (
              <article key={p.member ?? p.name} className="keeper-member">
                <h4>{p.name}</h4>
                {p.trait ? (
                  <p>
                    {p.trait} <small>特征记录　{keeperTime(p.traitAt)}</small>
                  </p>
                ) : (
                  <p>暂无个体特征记录</p>
                )}
                <dl>
                  <Measurement
                    label="体重"
                    unit="g"
                    value={p.grams}
                    first={p.firstGrams}
                    count={p.masses}
                    at={p.massAt}
                    points={series("grams")}
                  />
                  <Measurement
                    label="长度"
                    unit="cm"
                    value={p.cm}
                    first={p.firstCm}
                    count={p.lengths}
                    at={p.lengthAt}
                    points={series("cm")}
                  />
                </dl>
                <p>
                  进食观察 {p.meals} 次 · 进食 {p.eaten} 次 · 拒食 {p.refused}{" "}
                  次
                </p>
                {p.meal && (
                  <small>
                    最近一次　{p.meal}　{keeperTime(p.mealAt)}
                  </small>
                )}
              </article>
            );
          })}
      </div>
    </div>
  );
}

type Filter = { pet?: string; member?: string; before?: string };

export function KeeperArchive({
  desk,
  target,
  source = "keeperGrowth",
  archive = null,
}: {
  desk: Desk;
  target: string;
  source?: "keeperGrowth" | "keeperPetGrowth";
  archive?: Archive | null;
}) {
  const [query, request] = useState<Filter>({});
  // Keep filters and the records they describe together until the next
  // response arrives. Failed requests must never relabel another pet's data.
  const [result, set] = useState<KeeperGrowthView & { member?: string }>();
  const [loading, wait] = useState(true);
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    wait(true);
    fail("");
    desk
      .api(source, query, target)
      .then((data: KeeperGrowthView) => {
        if (!active) return;
        set((previous) => {
          const page = { ...data, member: query.member };
          if (
            !previous ||
            !query.before ||
            previous.pet !== data.pet ||
            previous.member !== query.member
          )
            return page;
          const known = new Set(previous.entries.map((e) => e.id));
          return {
            ...page,
            entries: [
              ...previous.entries,
              ...data.entries.filter((e) => !known.has(e.id)),
            ],
          };
        });
      })
      .catch((e: Error) => {
        if (!active) return;
        if (["FORBIDDEN", "NOT_FOUND", "MEMBER_REQUIRED"].includes(e.message)) {
          set(undefined);
          fail("爱宠账号或成员已变化，请刷新后重试。");
        } else fail("暂时无法读取成长记录。");
      })
      .finally(() => {
        if (active) wait(false);
      });
    return () => {
      active = false;
    };
  }, [source, target, query]);
  const a = result ? result.archive : error ? null : archive;
  const entries = result?.entries ?? [];
  // Include older measurements loaded through the timeline, without double
  // counting the same memory in the dedicated measurement series.
  const points = new Map((result?.series ?? []).map((row) => [row.id, row]));
  for (const row of entries) {
    if (row.grams != null || row.cm != null) points.set(row.id, row);
  }
  const series = [...points.values()].sort((a, b) => b.at - a.at);
  const members = a?.people.filter((p) => p.member != null) ?? [];
  const pet = result?.pet ?? undefined;
  return (
    <div className="stack" aria-busy={loading}>
      {result && pet && (
        <div className="split">
          {source === "keeperGrowth" && (
            <label>
              爱宠账号
              <select
                aria-label="爱宠账号"
                disabled={loading}
                value={pet}
                onChange={(e) => request({ pet: e.target.value })}
              >
                {result.pets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!!members.length && (
            <label>
              按个体查看
              <select
                aria-label="按个体查看"
                disabled={loading}
                value={result.member ?? ""}
                onChange={(e) =>
                  request(
                    e.target.value ? { pet, member: e.target.value } : { pet },
                  )
                }
              >
                <option value="">所有成员</option>
                {members.map((p) => (
                  <option key={p.member} value={p.member!}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      {error && (
        <div className="flow" role="alert">
          {error}
          <button disabled={loading} onClick={() => request({ ...query })}>
            重试
          </button>
        </div>
      )}
      {loading && <small role="status">正在读取成长记录…</small>}
      {a && (
        <small>
          摘要汇总全部记录。成长曲线展示近期测量，也会纳入时间线中加载的更早记录。
        </small>
      )}
      {!a && result && source === "keeperPetGrowth" ? (
        <p>暂无该爱宠的成长档案。</p>
      ) : (
        (a || result) && (
          <Summary archive={a} member={result?.member} entries={series} />
        )
      )}
      {result && pet && (
        <div className="stack tight">
          <b>成长时间线 · 已加载 {entries.length} 条</b>
          {result.member && (
            <small>包括该成员的个体记录和同单元的共同记录。</small>
          )}
          {!entries.length && <p>暂无成长记录。</p>}
          <div className="keeper-list" aria-label="成长时间线" role="region">
            {entries.map((entry) => (
              <div className="keeper-task" key={entry.id}>
                <small>{keeperTime(entry.at)}</small>
                <div>
                  <b>{entry.title}</b>
                  <p>{entry.detail}</p>
                </div>
                <span
                  className="eq-status"
                  data-tone={entry.member ? "" : "quiet"}
                >
                  {entry.member ??
                    (["mass", "meal", "length", "trait"].includes(entry.kind)
                      ? a?.name
                      : "单元记录")}
                </span>
              </div>
            ))}
          </div>
          {result.next && (
            <button
              disabled={loading}
              onClick={() =>
                request({
                  pet,
                  ...(result.member && { member: result.member }),
                  before: result.next!,
                })
              }
            >
              {loading ? "正在加载…" : "加载更早记录"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
