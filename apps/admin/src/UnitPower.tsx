import React, { useEffect, useState } from "react";
import type { z } from "zod";
import type {
  feederStatus,
  outletStatus,
} from "../../../packages/contracts/unit-power";
import type { Desk } from "./SupportCommon";
import { UnitFeeder } from "./UnitFeeder";

type Unit = z.infer<typeof outletStatus>;
type Feeder = z.infer<typeof feederStatus>;
type Reading = {
  unit: Unit | null;
  feeder: Feeder | null;
};

export function UnitPower({ desk, unit }: { desk: Desk; unit: string }) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<{
    id: string;
    reading: Reading | null;
    stopTarget?: Feeder;
  }>();
  const [cycle, setCycle] = useState(0);
  const reading = snapshot?.id === unit ? snapshot.reading : undefined;
  const data = reading?.unit;
  const feeder =
    reading?.feeder ??
    (snapshot?.id === unit ? snapshot.stopTarget : undefined);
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
    let timeout: ReturnType<typeof setTimeout>;
    function fail() {
      if (!active) return;
      setSnapshot((old) => {
        const last =
          old?.id === unit ? (old.reading?.feeder ?? old.stopTarget) : null;
        return {
          id: unit,
          reading: null,
          stopTarget: last ? { ...last, on: null } : undefined,
        };
      });
    }
    async function refresh() {
      timeout = setTimeout(fail, 6000);
      try {
        const reading: Reading = await desk.api(
          "unitPowerRead",
          undefined,
          unit,
        );
        if (active) setSnapshot({ id: unit, reading });
      } catch {
        fail();
      } finally {
        clearTimeout(timeout);
        if (active) timer = setTimeout(refresh, 2500);
      }
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(timeout);
    };
  }, [open, unit, desk.reload, cycle]);
  async function toggle(o: Unit["outlets"][number]) {
    if (o.on === null || busy) return;
    if (
      o.outlet === 4 &&
      !window.confirm(
        o.on
          ? "确认关闭 S4 晒背灯？"
          : "确认开启 S4 晒背灯？请核对智能饲养计划和现场关断保护，确保按时关灯。",
      )
    )
      return;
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
      <button
        onClick={() => {
          setSnapshot(undefined);
          setOpen(!open);
        }}
        aria-expanded={open}
      >
        设备开关
      </button>
      {open && (
        <div>
          {feeder && (
            <UnitFeeder
              key={unit + feeder.asset}
              desk={desk}
              unit={unit}
              feeder={feeder}
              refresh={() => setCycle((n) => n + 1)}
            />
          )}
          {data ? (
            <>
              <fieldset>
                <legend>设备操作授权</legend>
                <small>
                  设备操作人可控制本单元的插排、开关已有的自动喂食定时、紧急关停喂食器。获准手动喂食后，投喂不受定时餐次数和间隔限制。已有认养人时，变更关爱计划仍需认养人同意。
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
                      setSnapshot(undefined);
                      setCycle((n) => n + 1);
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
                  {o.outlet === 4 && <small>　手动开关，独立于照明计划</small>}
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
          ) : reading === null ? (
            <p role="status">设备状态读取失败</p>
          ) : (
            <p>{data === null ? "此单元尚未配对排插" : "正在读取设备状态"}</p>
          )}
          {message && <p role="status">{message}</p>}
        </div>
      )}
    </section>
  );
}
