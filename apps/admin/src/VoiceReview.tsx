import React, { useEffect, useState } from "react";
export function VoiceReview({
  row,
  load,
  submit,
  run,
}: {
  row: Record<string, any>;
  load: () => Promise<string>;
  submit: (ok: boolean, text: string) => Promise<void>;
  run: (f: () => Promise<void>) => Promise<void>;
}) {
  const [url, setUrl] = useState(""),
    [heard, listen] = useState(false),
    [text, setText] = useState(row.transcript ?? ""),
    [busy, setBusy] = useState(false);
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  async function fetchClip() {
    const raw = atob(await load()),
      bytes = new Uint8Array(44 + raw.length),
      v = new DataView(bytes.buffer);
    const label = (i: number, s: string) =>
      bytes.set(new TextEncoder().encode(s), i);
    label(0, "RIFF");
    v.setUint32(4, bytes.length - 8, true);
    label(8, "WAVEfmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 16000, true);
    v.setUint32(28, 32000, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    label(36, "data");
    v.setUint32(40, raw.length, true);
    for (let i = 0; i < raw.length; i++) bytes[44 + i] = raw.charCodeAt(i);
    setUrl(URL.createObjectURL(new Blob([bytes], { type: "audio/wav" })));
  }
  return (
    <div>
      {url ? (
        <audio controls src={url} onEnded={() => listen(true)} />
      ) : (
        <button onClick={() => run(fetchClip)}>加载原音</button>
      )}
      <label>
        核对原音并填写转写
        <textarea
          maxLength={600}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {([true, false] as const).map((ok) => (
        <button
          key={String(ok)}
          disabled={busy || !heard || (ok && !text.trim())}
          onClick={async () => {
            setBusy(true);
            try {
              await submit(ok, text.trim());
            } finally {
              setBusy(false);
            }
          }}
        >
          {ok ? "通过审核" : "拒绝并通知用户"}
        </button>
      ))}
    </div>
  );
}
