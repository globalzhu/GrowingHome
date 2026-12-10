import React, { useState } from "react";
import { useRead, type Desk } from "./SupportCommon";

export function useCatalogPage(
  desk: Desk,
  op: "trialDesk" | "kitList",
  section: string,
  extra: Record<string, string> = {},
) {
  const [filter, setFilter] = useState("");
  const [positions, setPositions] = useState<string[]>([]);
  const cursor = positions.at(-1);
  const read = useRead(desk, op, {
    section,
    ...extra,
    ...(filter ? { q: filter } : {}),
    ...(cursor ? { cursor } : {}),
  });
  return {
    read,
    filter,
    number: positions.length + 1,
    hasNext: !!read.data?.next_cursor,
    search(value: string) {
      setFilter(value.trim());
      setPositions([]);
    },
    previous() {
      setPositions((p) => p.slice(0, -1));
    },
    next() {
      const next = read.data?.next_cursor;
      if (next) setPositions((p) => (p.at(-1) === next ? p : [...p, next]));
    },
  };
}

export function CatalogPager({
  page,
  label,
}: {
  page: ReturnType<typeof useCatalogPage>;
  label: string;
}) {
  const [text, setText] = useState(page.filter);
  return (
    <div className="flow" aria-label={label + "分页"}>
      <form
        className="flow"
        onSubmit={(e) => {
          e.preventDefault();
          page.search(text);
        }}
      >
        <input
          aria-label={"搜索" + label}
          placeholder={"搜索" + label}
          maxLength={100}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit">搜索</button>
        {page.filter && (
          <button
            type="button"
            onClick={() => {
              setText("");
              page.search("");
            }}
          >
            清除
          </button>
        )}
      </form>
      {(page.hasNext || page.number > 1) && (
        <>
          <button
            type="button"
            aria-label={label + "上一页"}
            disabled={page.number === 1 || page.read.waiting}
            onClick={page.previous}
          >
            上一页
          </button>
          <span>第 {page.number} 页</span>
          <button
            type="button"
            aria-label={label + "下一页"}
            disabled={!page.hasNext || page.read.waiting}
            onClick={page.next}
          >
            下一页
          </button>
        </>
      )}
    </div>
  );
}
