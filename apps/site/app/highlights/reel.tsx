"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Feed, Moment } from "./data";
import styles from "./highlights.module.css";

const labels: Record<Moment["kind"], string> = {
  meal: "开饭时间",
  play: "一起玩",
  activity: "活力时刻",
  stretch: "伸个懒腰",
  receipt: "公开回执",
};
type Connection = EventTarget & {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
};
type Batch = Feed & { cursor?: string };
function residentPath(id: string) {
  return id === "moss" || id === "clover"
    ? "/" + id
    : "/highlights/resident/" + encodeURIComponent(id);
}
function list(batches: Batch[]) {
  const ids = new Set<string>();
  return batches.flatMap((batch, i) =>
    batch.items
      .filter((clip) => {
        if (ids.has(clip.id)) return false;
        ids.add(clip.id);
        return true;
      })
      .map((clip) => ({ clip, batch: i })),
  );
}

export default function Reel({
  initial,
  pet,
}: {
  initial: Feed | null;
  pet?: string;
}) {
  const [batches, setBatches] = useState<Batch[]>(initial ? [initial] : []);
  const [index, setIndex] = useState(0);
  const [weak, setWeak] = useState<boolean | null>(null);
  const [hidden, setHidden] = useState(false);
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<"refresh" | "more" | null>(
    initial ? null : "refresh",
  );
  const viewport = useRef<HTMLDivElement>(null);
  const inFlight = useRef<AbortController | null>(null);
  const align = useRef(false);
  const rows = list(batches);
  const active = rows[index];
  const cursor = batches.at(-1)?.next_cursor;
  const first = index === 0,
    last = index === rows.length - 1;

  // A refresh verifies the active batch even when the viewer has paged far past the first one.
  const refresh = useCallback(
    async (mode: "refresh" | "more" | "reset" = "refresh") => {
      if (inFlight.current && mode === "more") return;
      if (mode === "more" && !cursor) return;
      const batch =
        mode === "reset"
          ? 0
          : mode === "more"
            ? batches.length
            : (active?.batch ?? 0);
      const from = mode === "more" ? cursor : batches[batch]?.cursor;
      const controller = new AbortController();
      inFlight.current?.abort();
      inFlight.current = controller;
      setLoading(true);
      setError(null);
      const params = new URLSearchParams();
      if (pet) params.set("pet", pet);
      if (from) params.set("cursor", from);
      try {
        const r = await fetch("/highlights/feed?" + params, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!r.ok) throw Error();
        const result: Feed = await r.json();
        if (controller.signal.aborted) return;
        const incoming: Batch = { ...result, cursor: from || undefined };
        const prior = batches[batch];
        const changed =
          prior?.next_cursor !== incoming.next_cursor ||
          prior?.items.map((x) => x.id).join() !==
            incoming.items.map((x) => x.id).join();
        const next =
          mode === "reset" || changed
            ? [...batches.slice(0, batch), incoming]
            : batches.map((part, i) => (i === batch ? incoming : part));
        const rebuilt = list(next);
        const preserved = rebuilt.findIndex(
          (x) => x.clip.id === active?.clip.id,
        );
        if (mode !== "more" && (changed || mode === "reset")) {
          align.current = true;
          setIndex(
            mode === "reset"
              ? 0
              : preserved < 0
                ? Math.max(0, Math.min(index, rebuilt.length - 1))
                : preserved,
          );
        }
        setBatches(next);
      } catch {
        if (!controller.signal.aborted)
          setError(mode === "more" ? "more" : "refresh");
      } finally {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setLoading(false);
        }
      }
    },
    [active?.batch, active?.clip.id, batches, cursor, index, pet],
  );
  const latest = useRef(refresh);
  useLayoutEffect(() => {
    latest.current = refresh;
  }, [refresh]);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (node && align.current) {
      node.scrollTop = index * node.clientHeight;
      align.current = false;
    }
  }, [index, batches]);

  useEffect(() => {
    const connection = (navigator as Navigator & { connection?: Connection })
      .connection;
    const update = () =>
      setWeak(
        !!(
          connection?.saveData ||
          ["slow-2g", "2g", "3g"].includes(connection?.effectiveType ?? "") ||
          (connection?.downlink && connection.downlink < 1.5)
        ),
      );
    update();
    connection?.addEventListener("change", update);
    const visibility = () => {
      setHidden(document.hidden);
      if (document.hidden)
        viewport.current?.querySelectorAll("video").forEach((v) => v.pause());
      else void latest.current();
    };
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) visibility();
    };
    setHidden(document.hidden);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", restore);
    const timer = setInterval(() => {
      if (!document.hidden && !inFlight.current) void latest.current();
    }, 30000);
    return () => {
      clearInterval(timer);
      inFlight.current?.abort();
      inFlight.current = null;
      connection?.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  useEffect(() => {
    if (!hidden && !loading && !error && cursor && index >= rows.length - 2)
      void refresh("more");
  }, [index, rows.length, cursor, refresh, error, loading, hidden]);
  useEffect(() => {
    setPaused(false);
  }, [active?.clip.id]);
  function go(delta: number) {
    const node = viewport.current;
    if (!node) return;
    node.scrollTo({
      top: (index + delta) * node.clientHeight,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.altKey ||
        event.ctrlKey
      )
        return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        go(event.key === "ArrowDown" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [index]);

  return (
    <div className={styles.experience}>
      <div className={styles.rail}>
        <Link className={styles.home} href="/">
          <b>g.</b> GrowingHome
        </Link>
        <div className={styles.intro}>
          <span>FIELD FILMS</span>
          <h1>精彩瞬间</h1>
          <p>
            上下滑动，看看小屋里
            <br />
            刚刚发生的趣事。
          </p>
          {pet && (
            <Link href="/highlights" prefetch={false}>
              查看全部住户 →
            </Link>
          )}
        </div>
        <button
          className={styles.reload}
          onClick={() => refresh("reset")}
          disabled={loading}
          aria-label="刷新短片"
        >
          <span aria-hidden>↻</span> {loading ? "加载中" : "刷新"}
        </button>
      </div>
      {rows.length > 0 ? (
        <>
          <div
            className={styles.viewport}
            ref={viewport}
            role="region"
            aria-label="精彩瞬间短片流"
            tabIndex={0}
            onScroll={(e) => {
              const node = e.currentTarget;
              const next = Math.max(
                0,
                Math.min(
                  rows.length - 1,
                  Math.round(node.scrollTop / node.clientHeight),
                ),
              );
              if (next !== index) setIndex(next);
            }}
          >
            {rows.map(({ clip }, i) => (
              <section
                className={styles.slide}
                key={clip.id}
                aria-hidden={index !== i}
                inert={index !== i}
              >
                {Math.abs(i - index) <= 1 && (
                  <Film
                    clip={clip}
                    low={weak}
                    active={index === i}
                    prepared={i === index + 1}
                    paused={paused || hidden}
                    pause={setPaused}
                    retry={() => refresh()}
                  />
                )}
              </section>
            ))}
          </div>
          <div className={styles.steps}>
            <button disabled={first} onClick={() => go(-1)} aria-label="上一条">
              ↑
            </button>
            <span aria-live="polite">
              {String(index + 1).padStart(2, "0")} / {rows.length}
              {cursor ? "+" : ""}
            </span>
            <button disabled={last} onClick={() => go(1)} aria-label="下一条">
              ↓
            </button>
          </div>
        </>
      ) : (
        <div className={styles.empty} role="status">
          <span aria-hidden>▷</span>
          <h2>
            {loading
              ? "正在找短片…"
              : error
                ? "暂时无法加载精彩瞬间"
                : "暂时没有公开短片"}
          </h2>
          {error ? (
            <button onClick={() => refresh("reset")}>重试</button>
          ) : (
            <Link href={pet ? "/highlights" : "/stories"}>
              {pet ? "看全部短片" : "去看住户故事"} →
            </Link>
          )}
        </div>
      )}
      {error && rows.length > 0 && (
        <button className={styles.failure} onClick={() => refresh(error)}>
          {error === "more" ? "下一页加载失败，点此重试" : "刷新失败，点此重试"}
        </button>
      )}
    </div>
  );
}

function Film({
  clip,
  active,
  prepared,
  low,
  paused,
  pause,
  retry,
}: {
  clip: Moment;
  active: boolean;
  prepared: boolean;
  low: boolean | null;
  paused: boolean;
  pause: (value: boolean) => void;
  retry: () => void;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const [fallback, setFallback] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [progress, setProgress] = useState(0);
  const source =
    low === null || (!active && !prepared)
      ? undefined
      : low || fallback
        ? clip.low_url
        : clip.video_url;
  useEffect(() => {
    const node = player.current;
    if (!node || !source || !active || paused || document.hidden) return;
    let current = true;
    node.play().catch((e) => {
      if (current && e.name === "NotAllowedError") pause(true);
    });
    return () => {
      current = false;
      node.pause();
    };
  }, [active, source, paused, pause, attempt]);

  return (
    <>
      <video
        ref={player}
        key={attempt}
        playsInline
        loop
        muted
        poster={clip.poster}
        preload={source ? "auto" : "none"}
        src={source}
        aria-label={clip.title}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          if (active && v.duration) setProgress(v.currentTime / v.duration);
        }}
        onError={() => {
          if (!source) return;
          if (source !== clip.low_url) setFallback(true);
          else setFailed(true);
        }}
        onPlaying={() => setFailed(false)}
      />
      <div className={styles.shade} />
      <div className={styles.badge}>
        {labels[clip.kind]}　·　{Math.ceil(clip.duration_ms / 1000)} 秒
      </div>
      {failed ? (
        <button
          className={styles.again}
          onClick={() => {
            setFailed(false);
            setAttempt(attempt + 1);
            retry();
          }}
        >
          短片暂不可用，重新加载
        </button>
      ) : (
        <button
          className={styles.toggle}
          aria-label={paused ? "播放" : "暂停"}
          onClick={() => pause(!paused)}
        >
          {paused && <span aria-hidden>▶</span>}
        </button>
      )}
      <div className={styles.caption}>
        <h2 dir="auto">{clip.title}</h2>
        <div>
          <strong>{clip.name}</strong>
          <Link prefetch={false} href={residentPath(clip.pet)}>
            去看它 ↗
          </Link>
          <span className={styles.simulation}>模拟画面</span>
        </div>
      </div>
      <div className={styles.progress}>
        <i style={{ transform: "scaleX(" + progress + ")" }} />
      </div>
    </>
  );
}
