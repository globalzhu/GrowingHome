import React, { useEffect, useState } from "react";
import type { Desk } from "./SupportCommon";
type Choice = { id: string; name: string };
type Publication = {
  revision: number;
  asset: string | null;
  enabled: boolean;
  pets: string[];
  choices: Choice[];
  cameras: Choice[];
  online: boolean;
  reels: { id: string; at: number; visible: boolean }[];
};
export function UnitLive({ desk, unit }: { desk: Desk; unit: string }) {
  const [open, setOpen] = useState(false),
    [data, setData] = useState<Publication>(),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [credentials, setCredentials] = useState("");
  async function read() {
    const r: Publication = await desk.api("unitLiveRead", undefined, unit);
    setData(r);
  }
  useEffect(() => {
    let ignore = false;
    if (open)
      desk
        .api("unitLiveRead", undefined, unit)
        .then((r) => {
          if (!ignore) setData(r);
        })
        .catch(() => {
          if (!ignore) setMessage("读取失败，请重试。");
        });
    return () => {
      ignore = true;
    };
  }, [open, unit, desk.reload]);
  async function save() {
    if (!data || busy) return;
    setBusy(true);
    setCredentials("");
    setMessage("");
    try {
      const r = await desk.api(
        "unitLiveSave",
        {
          revision: data.revision,
          asset: data.asset,
          enabled: data.enabled,
          pets: data.pets,
        },
        unit,
      );
      if (r.key)
        setCredentials(
          JSON.stringify(
            {
              endpoint: location.origin + "/app/v1/camera-ingest/" + r.channel,
              key: r.key,
            },
            null,
            2,
          ),
        );
      setMessage(
        data.enabled
          ? "配置已保存，请在缸边采集机更新推流配置。"
          : "直播已关闭。",
      );
      await read();
    } catch {
      setMessage("保存失败，请刷新并核对单元、入库状态和设备检测结果。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>单元摄像头直播</summary>
      {open && data && (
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
          <label>
            单元摄像头
            <select
              aria-label="单元摄像头"
              value={data.asset ?? ""}
              onChange={(e) =>
                setData({ ...data, asset: e.target.value || null })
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
          <fieldset>
            <legend>向已登录用户开放直播的爱宠主页（可留空）</legend>
            {data.choices.map((p) => (
              <label key={p.id}>
                <input
                  type="checkbox"
                  checked={data.pets.includes(p.id)}
                  onChange={(e) =>
                    setData({
                      ...data,
                      pets: e.target.checked
                        ? [...data.pets, p.id]
                        : data.pets.filter((id) => id !== p.id),
                    })
                  }
                />
                {p.name}
              </label>
            ))}
          </fieldset>
          {data.reels.length > 0 && (
            <section>
              <h4>小比兜影像日记</h4>
              {data.reels.map((film) => (
                <p key={film.id}>
                  {new Date(film.at).toLocaleString()} ·{" "}
                  {film.visible ? "已展示" : "已隐藏"}　
                  <button
                    onClick={async () => {
                      try {
                        await desk.api(
                          "unitKeeperPublish",
                          { reel: film.id, visible: !film.visible },
                          unit,
                        );
                        await read();
                      } catch {
                        setMessage("日记设置保存失败，请刷新重试。");
                      }
                    }}
                  >
                    {film.visible ? "隐藏日记" : "展示日记"}
                  </button>
                </p>
              ))}
            </section>
          )}
          <label>
            <input
              type="checkbox"
              checked={data.enabled}
              onChange={(e) => setData({ ...data, enabled: e.target.checked })}
            />
            启用单元摄像头采集
          </label>
          <div>
            <button
              onClick={save}
              disabled={
                data.enabled && !data.cameras.some((a) => a.id === data.asset)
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
          {data.enabled && <small>保存后会生成新的推流密钥。</small>}
          {credentials && (
            <label>
              采集机配置（仅此次显示）
              <textarea readOnly value={credentials} rows={5} />
            </label>
          )}
        </fieldset>
      )}
      {message && <p role="status">{message}</p>}
    </details>
  );
}
