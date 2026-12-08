import { VoiceReview } from "./VoiceReview";
import React, { useState } from "react";
import { operations } from "../../../packages/contracts/operations";
type Call = (
  op: keyof typeof operations,
  body?: unknown,
  id?: string,
) => Promise<any>;
export function Detail({
  tab,
  row,
  role,
  api,
  refresh,
  run,
}: {
  tab: string;
  row: Record<string, any>;
  role: string;
  api: Call;
  refresh: () => Promise<void>;
  run: (f: () => Promise<void>) => Promise<void>;
}) {
  const [file, setFile] = useState<File>(),
    [verified, check] = useState(false);
  const act = (op: keyof typeof operations, body: any, id = row.id) =>
    run(async () => {
      await api(op, body, id);
      await refresh();
    });
  return (
    <>
      {row.type !== "manual" && (
        <dl>
          {Object.entries(row).map(([k, v]) => (
            <React.Fragment key={k}>
              <dt>{k}</dt>
              <dd>
                {typeof v === "object" ? JSON.stringify(v) : String(v ?? "—")}
              </dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {tab === "语音审核" && (
        <VoiceReview
          key={row.id}
          row={row}
          load={async () =>
            (await api("voiceAudio", undefined, row.id)).pcm16le
          }
          submit={(yes, text) =>
            act("voiceReview", {
              decision: yes ? "approve" : "reject",
              heard: true,
              transcript: text,
            })
          }
          run={run}
        />
      )}
      {tab === "履约任务" &&
        row.state === "manual" &&
        row.window === "open" &&
        !row.blocked &&
        ["admin", "keeper"].includes(role) && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!file || !verified) return;
              void run(async () => {
                if (file.size > 8000000)
                  throw Error("请选择 8 MB 以内的 MP4 视频");
                const data = await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () =>
                    resolve(String(reader.result).split(",")[1]);
                  reader.onerror = () => reject(reader.error);
                  reader.readAsDataURL(file);
                });
                await api(
                  "manualFeed",
                  { video_base64: data, verified: true },
                  row.id,
                );
                setFile(undefined);
                check(false);
                await refresh();
              });
            }}
          >
            <label>
              现场完成凭证（30 秒 MP4，最多 8 MB）
              <input
                type="file"
                accept="video/mp4"
                capture="environment"
                onChange={(e) => setFile(e.target.files?.[0])}
                required
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={verified}
                onChange={(e) => check(e.target.checked)}
                required
              />
              已核对实际进食量和环境安全
            </label>
            <button>提交凭证并生成回执</button>
          </form>
        )}
    </>
  );
}
