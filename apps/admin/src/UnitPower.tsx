import React, { useEffect, useState } from "react";
import type { z } from "zod";
import type { outletStatus } from "../../../packages/contracts/unit-power";
import type { Desk } from "./SupportCommon";

type Unit = z.infer<typeof outletStatus>;
export function UnitPower({ desk, unit }: { desk: Desk; unit: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Unit | null>();
  const [message, setMessage] = useState("");
  const [members, setMembers] = useState<{ id: string; nickname: string }[]>(
    [],
  );
  const [query, setQuery] = useState("");
  const [selection, select] = useState<string>();
  useEffect(() => {
    if (!open) return;
    let active = true;
    desk
      .api("trialMembers", undefined, undefined, { q: query })
      .then((result) => {
        if (active) setMembers(result.items);
      })
      .catch(() => {
        if (active) setMembers([]);
      });
    return () => {
      active = false;
    };
  }, [open, query, unit]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const r = await desk.api("unitPowerRead", undefined, unit);
        if (active) setData(r.unit);
      } catch {
        if (active) {
          setData(undefined);
          setMessage("状态读取失败");
        }
      } finally {
        if (active) timer = setTimeout(refresh, 2500);
      }
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, unit, desk.reload]);
  async function toggle(o: Unit["outlets"][number]) {
    if (o.on === null || busy) return;
    setBusy(true);
    try {
      await desk.api(
        "unitPowerSet",
        {
          request: crypto.randomUUID(),
          outlet: o.outlet,
          expected: o.on,
          on: !o.on,
        },
        unit,
      );
      setMessage("");
    } catch {
      setMessage("提交失败，请核对最新状态。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <button onClick={() => setOpen(!open)} aria-expanded={open}>
        设备开关
      </button>
      {open && (
        <div>
          {data ? (
            <>
              <fieldset>
                <legend>设备操作授权</legend>
                <small>
                  设备操作人可控制本单元的插排。已有认养人时，变更关爱计划仍需认养人同意。
                </small>
                <label>
                  查找成员{" "}
                  <input
                    value={query}
                    placeholder="昵称或成员编号"
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                <select
                  aria-label="设备操作人"
                  value={selection ?? data.adopter ?? ""}
                  onChange={(e) => select(e.target.value)}
                >
                  <option value="">未授权</option>
                  {data.adopter &&
                    !members.some((m) => m.id === data.adopter) && (
                      <option value={data.adopter}>{data.adopter}</option>
                    )}
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.nickname} · {m.id.slice(-6)}
                    </option>
                  ))}
                </select>
                <button
                  disabled={
                    busy ||
                    selection === undefined ||
                    selection === (data.adopter ?? "")
                  }
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await desk.api(
                        "unitPowerAdopt",
                        { previous: data.adopter, adopter: selection || null },
                        unit,
                      );
                      setData(
                        (await desk.api("unitPowerRead", undefined, unit)).unit,
                      );
                      select(undefined);
                      setMessage("设备授权已保存");
                    } catch {
                      setMessage("保存失败，请核对当前设备操作人。");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  保存设备授权
                </button>
              </fieldset>
              {data.outlets.map((o) => (
                <p key={o.outlet}>
                  插孔 {o.outlet} · {o.outlet === 2 ? "打氧泵" : o.label}　
                  {o.on === null ? "暂无读数" : o.on ? "开" : "关"}　
                  <button
                    disabled={busy || o.on === null || (!o.on && !o.canStart)}
                    onClick={() => void toggle(o)}
                  >
                    {o.on ? "关闭" : "开启"}
                  </button>
                  {o.outlet === 1 && !o.canStart && "　加热启动保护中"}
                </p>
              ))}
              {data.latest && (
                <p>
                  {
                    {
                      queued: "等待执行",
                      sent: "等待回读",
                      confirmed: "排插已回读",
                      unknown: "结果待确认",
                      cancelled: "已取消",
                      blocked: "操作受限",
                    }[data.latest.status]
                  }
                </p>
              )}
            </>
          ) : (
            <p>{data === null ? "此单元尚未配对排插" : "正在读取插孔状态"}</p>
          )}
          {message && <p role="status">{message}</p>}
        </div>
      )}
    </section>
  );
}
