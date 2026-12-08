import React, { useState } from "react";
import { type Desk, type Row, Result, useRead, stamp } from "./SupportCommon";
const stage: Record<string, string> = {
  hatchling: "幼苗",
  juvenile: "幼体",
  subadult: "亚成体",
  adult: "成年",
};
function Preview({ desk, animalId }: { desk: Desk; animalId: string }) {
  const source = useRead(desk, "previewPassport", {}, animalId),
    data = source.data;
  const [link, set] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function update(publish: boolean) {
    wait(true);
    fail("");
    try {
      const result = await desk.api(
        publish ? "publishPassport" : "revokePassport",
        publish ? { confirmed: true } : {},
        animalId,
      );
      const site = new URL(location.origin);
      if (["localhost", "127.0.0.1"].includes(site.hostname))
        site.port = "3000";
      set(publish ? new URL(result.path, site).href : "");
      source.again();
    } catch {
      fail("操作未确认，请刷新查看当前分享状态。");
    } finally {
      wait(false);
    }
  }
  return (
    <Result source={source}>
      {data && (
        <div className="stack tight">
          <small>
            仅展示成长阶段、体重和人工品级。更正会同步到此链接。内部备注、原图、设备和人员身份、经营记录均不公开。
          </small>
          <p>
            {data.preview.mode === "simulation" ? "模拟履历" : "成长履历"} ·{" "}
            {data.preview.from_day} 入批
          </p>
          {data.preview.records.map((e: Row, i: number) => (
            <small key={i}>
              {e.day} · {stage[e.stage] ?? "成长"}
              {e.weight_g != null && " · " + e.weight_g + " 克"}
              {e.grade && (e.grade === "premium" ? " · 精品" : " · 普通")}
              {e.revision && " · 已更正"}
            </small>
          ))}
          {!data.preview.records.length && <p>还没有可分享的成长记录。</p>}
          {data.expires_ms && <p>现有分享有效至 {stamp(data.expires_ms)}</p>}
          {desk.role === "admin" && (
            <div className="flow">
              <button
                type="button"
                disabled={busy || !data.preview.records.length}
                onClick={() => update(true)}
              >
                {data.expires_ms ? "换发链接并撤销旧链接" : "生成 7 天只读链接"}
              </button>
              {data.expires_ms && (
                <button
                  type="button"
                  className="flat"
                  disabled={busy}
                  onClick={() => update(false)}
                >
                  撤销分享
                </button>
              )}
            </div>
          )}
          {link && data.expires_ms && (
            <a href={link} target="_blank" rel="noopener noreferrer">
              打开脱敏履历 · {link}
            </a>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
    </Result>
  );
}
export function FarmPassport({
  desk,
  animalId,
}: {
  desk: Desk;
  animalId: string;
}) {
  const [open, show] = useState(false);
  if (!["admin", "vet"].includes(desk.role)) return null;
  return (
    <details onToggle={(e) => show(e.currentTarget.open)}>
      <summary>脱敏履历与分享</summary>
      {open && <Preview desk={desk} animalId={animalId} key={animalId} />}
    </details>
  );
}
