import React, { useEffect, useRef, useState } from "react";
import type { Desk } from "./SupportCommon";
type Choice = { id: string; name: string };
type Publication = {
  revision: number;
  asset: string | null;
  enabled: boolean;
  pets: string[];
  choices: Choice[];
  account: string | null;
  memberCount: number;
  cameras: Choice[];
  online: boolean;
  water?: { asset: string; at: number; celsius: number }[];
  reels: {
    id: string; at: number; visible: boolean; seconds?: number;
    story?: { title: string; width: number; height: number; captions: string[] };
  }[];
};
type Draft = Pick<Publication, "revision" | "asset" | "enabled" | "pets">;
export function UnitLive({ desk, unit }: { desk: Desk; unit: string }) {
  const [open, setOpen] = useState(false),
    [data, setData] = useState<Publication>(),
    [draft, setDraft] = useState<Draft>(),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [credentials, setCredentials] = useState<{
      revision: number;
      json: string;
    }>();
  const [accountName, setAccountName] = useState("");
  const [names, setNames] = useState("");
  const members = names.split(/[、，,]/).map((s) => s.trim()).filter(Boolean);
  const version = useRef(0);
  const form = draft ?? data;
  const staleDraft = draft !== undefined && draft.revision !== data?.revision;
  async function read() {
    const id = ++version.current;
    const r: Publication = await desk.api("unitLiveRead", undefined, unit);
    if (id === version.current) setData(r);
  }
  useEffect(() => {
    let active = true;
    if (open)
      void read().catch(() => {
        if (active) setMessage("读取失败，请重试。");
      });
    return () => {
      active = false;
      version.current++;
    };
  }, [open, unit, desk.reload]);
  async function save() {
    if (!form || busy || staleDraft) return;
    setBusy(true);
    setCredentials(undefined);
    setMessage("");
    try {
      const r = await desk.api(
        "unitLiveSave",
        {
          revision: form.revision,
          asset: form.asset,
          enabled: form.enabled,
          pets: form.pets,
        },
        unit,
      );
      const revision = form.revision + 1;
      if (r.key)
        setCredentials({
          revision,
          json: JSON.stringify(
            {
              endpoint: location.origin + "/app/v1/camera-ingest/" + r.channel,
              key: r.key,
            },
            null,
            2,
          ),
        });
      setData(
        (saved) =>
          saved && {
            ...saved,
            revision,
            asset: form.asset,
            pets: form.pets,
            enabled: form.enabled,
            online: false,
          },
      );
      setDraft(undefined);
      setMessage(
        form.enabled
          ? "配置已保存，请在缸边采集机更新推流配置。"
          : "直播已关闭。",
      );
      await read().catch(() => setMessage("已保存，状态刷新失败。"));
    } catch (error) {
      if ((error as Error).message === "KIT_STALE") {
        await read().catch(() => {});
      }
      setMessage("保存失败，请刷新并核对单元、入库状态和设备检测结果。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>单元摄像头直播</summary>
      {open && data && form && (
        <fieldset disabled={busy} className="stack">
          <legend>直播发布</legend>
          <span>
            当前状态 ·{" "}
            {data.online
              ? "有实时画面"
              : data.enabled
                ? "等待摄像头画面"
                : "未开播"}
          </span>
          <p>
            水温 ·{" "}
            {data.water?.length
              ? data.water
                  .map(
                    (w) =>
                      `${w.celsius.toFixed(1)} °C（${w.asset}，采于 ${new Date(w.at).toLocaleTimeString()}）`,
                  )
                  .join("、")
              : "暂无近期读数"}{" "}
            <small>点击「刷新状态」读取最新样本</small>
          </p>
          <label>
            单元摄像头
            <select
              aria-label="单元摄像头"
              value={form.asset ?? ""}
              onChange={(e) =>
                setDraft({ ...form, asset: e.target.value || null })
              }
            >
              <option value="">请选择</option>
              {data.cameras.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} · {a.id}
                </option>
              ))}
            </select>
          </label>
          {!data.cameras.length && (
            <p>
              在设备台账确认 C110
              已入库且检测正常，再在本单元套装里将其设为「选用」。
            </p>
          )}
          {!data.account && data.memberCount > 0 && data.memberCount <= 100 && !data.pets.length && (
            <fieldset>
              <legend>为本饲养单元建立爱宠账号</legend>
              <label>账号名称<input value={accountName} maxLength={30} onChange={e => setAccountName(e.target.value)} /></label>
              <label>成员姓名（共 {data.memberCount} 只，用顿号分隔）
                <input value={names} onChange={e => setNames(e.target.value)} />
              </label>
              <button type="button" disabled={!accountName.trim() || members.length !== data.memberCount ||
                new Set(members).size !== members.length || members.some(s => s.length > 30)}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await desk.api("unitPetCreate", {name: accountName.trim(), members}, unit);
                    await read();
                    setMessage("已建立未发布的账号。请在爱宠管理中编辑作品、认养和发布状态。");
                  } catch { setMessage("请刷新后核对该单元的成员数量和账号。"); }
                  finally { setBusy(false); }
                }}>建立账号草稿</button>
            </fieldset>
          )}
          <fieldset>
            <legend>向已登录用户开放直播的爱宠主页（可留空）</legend>
            {data.choices.map((p) => (
              <label key={p.id}>
                <input
                  type="checkbox"
                  checked={form.pets.includes(p.id)}
                  onChange={(e) =>
                    setDraft({
                      ...form,
                      pets: e.target.checked
                        ? [...form.pets, p.id]
                        : form.pets.filter((id) => id !== p.id),
                    })
                  }
                />
                {p.name}
              </label>
            ))}
          </fieldset>
          <section>
            <h4>小比兜 · 趣味日记</h4>
            <p>从已发布爱宠的直播中自动选片，每天最多三段。高清日记配三格图文。仅登录后可见，保留最近 30 篇。</p>
            {data.reels.map((film) => (
              <div key={film.id}>
                <strong>{film.story?.title ?? "同缸影像"}</strong>{" · "}
                {new Date(film.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} 北京时间 ·{" "}
                {film.seconds != null && Math.round(film.seconds) + " 秒 · "}
                {film.story && `${film.story.width} × ${film.story.height} · `}
                {film.visible ? "已展示" : "已隐藏"}　
                <button
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await desk.api(
                        "unitKeeperPublish",
                        { reel: film.id, visible: !film.visible },
                        unit,
                      );
                      await read();
                    } catch {
                      setMessage("日记设置保存失败，请刷新重试。");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {film.visible ? "隐藏日记" : "展示日记"}
                </button>
                {film.story && <p>{film.story.captions.join("　→　")}</p>}
              </div>
            ))}
          </section>
          <label>
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setDraft({ ...form, enabled: e.target.checked })}
            />
            启用单元摄像头采集
          </label>
          <div>
            <button
              onClick={save}
              disabled={
                staleDraft ||
                (form.enabled && !data.cameras.some((a) => a.id === form.asset))
              }
            >
              保存直播设置
            </button>{" "}
            <button
              onClick={() => {
                void read().catch(() => setMessage("刷新失败。"));
              }}
            >
              刷新状态
            </button>
          </div>
          {draft && (
            <div>
              {staleDraft && (
                <span role="status">直播设置已在其他窗口更新。</span>
              )}
              <button
                onClick={() => {
                  setDraft(undefined);
                  setMessage("");
                }}
              >
                放弃未保存修改
              </button>
            </div>
          )}
          {form.enabled && <small>保存后会生成新的推流密钥。</small>}
          {credentials?.revision === data.revision && (
            <label>
              采集机配置（仅此次显示）
              <textarea readOnly value={credentials.json} rows={5} />
            </label>
          )}
        </fieldset>
      )}
      {message && <p role="status">{message}</p>}
    </details>
  );
}
