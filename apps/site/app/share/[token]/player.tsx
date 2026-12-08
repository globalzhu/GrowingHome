"use client";

import { useEffect, useRef, useState } from "react";
import { FreshRecords } from "../../residents/fresh";

// App Router's Back/Forward cache can restore a previous receipt even when
// its HTTP response says no-store. Keep one document-wide listener (the same
// callback is deduplicated) while other routes are mounted. It holds no participants,
// media URLs or tokens and reloads only when returning to a shared receipt.
function restoreReceipt() {
  if (/^\/share\/[^/]+\/?$/.test(location.pathname)) location.reload();
}

export function ReceiptPlayer({
  src,
  participants,
  video,
}: {
  src: string;
  participants: number;
  video: boolean;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const [intro, show] = useState(true);
  function sync() {
    const v = player.current;
    show(Boolean(v && !v.ended && v.currentTime < 3));
  }
  useEffect(() => {
    window.addEventListener("popstate", restoreReceipt);
    sync();
  }, [src]);
  return (
    <>
      <FreshRecords />
      {video ? (
        <div style={{ position: "relative", isolation: "isolate" }}>
          <video
            ref={player}
            aria-label="照护回执短片，模拟画面"
            controls
            playsInline
            muted
            preload="auto"
            onLoadedMetadata={sync}
            onPlay={sync}
            onTimeUpdate={sync}
            onSeeking={sync}
            onSeeked={sync}
            onEnded={sync}
            style={{ display: "block", aspectRatio: "16 / 9" }}
            src={src}
          />
          {intro && participants > 0 && (
            <span
              aria-label="共同见证人数"
              style={{
                position: "absolute",
                top: "5%",
                right: "3%",
                maxWidth: "94%",
                padding: "6px 10px",
                borderRadius: 12,
                background: "rgba(23, 54, 41, .92)",
                color: "#fff",
                fontSize: "clamp(12px, 2.8vw, 16px)",
                lineHeight: 1.4,
                fontWeight: 600,
                pointerEvents: "none",
                textOverflow: "ellipsis",
                overflow: "hidden",
                whiteSpace: "nowrap",
              }}
            >
              {participants} 位伙伴共同见证
            </span>
          )}
        </div>
      ) : (
        <img alt="小屋示意图，不代表当餐实拍" src={src} />
      )}
    </>
  );
}
