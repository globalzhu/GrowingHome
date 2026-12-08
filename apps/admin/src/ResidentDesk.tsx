import React, { useEffect, useRef, useState } from "react";
import { Result, useRead, type Row } from "./SupportCommon";
import { type HomeDesk, Selection } from "./ResidentCommon";
import { Health } from "./ResidentHealth";
import { Profiles } from "./ResidentProfiles";
import { Welfare } from "./ResidentWelfare";
import "./support.css";
import "./resident.css";

export function ResidentDesk(desk: HomeDesk) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const nav = ref.current?.closest("main")?.querySelector("nav");
    const button = nav?.querySelector('button[aria-pressed="true"]');
    if (!nav || !button) return;
    const b = button.getBoundingClientRect(),
      n = nav.getBoundingClientRect();
    nav.scrollLeft += b.left - n.left + (b.width - n.width) / 2;
  }, [desk.tab]);
  const canView =
    desk.role === "admin" ||
    desk.role === "vet" ||
    (desk.role === "operations" && desk.tab === "住户档案");
  return (
    <div className="support residents stack" ref={ref}>
      {canView ? (
        <Directory key={desk.tab + desk.role} desk={desk} />
      ) : (
        <p role="alert">当前角色无权访问此页。</p>
      )}
    </div>
  );
}

function Directory({ desk }: { desk: HomeDesk }) {
  const welfare = desk.tab === "福利管理",
    profiles = desk.tab === "住户档案";
  const source = useRead(desk, welfare ? "welfareDesk" : "residentDesk");
  const [id, choose] = useState(desk.selectedId ?? ""),
    [notice, set] = useState("");
  const rows: Row[] = [...(source.data?.items ?? [])].sort(
    (a, b) => Number(!!b.weight_alert) - Number(!!a.weight_alert),
  );
  const row =
    rows.find((r) => r.id === id) ??
    rows.find((r) => r.weight_alert && r.health !== "departed") ??
    rows.find((r) => r.health !== "departed") ??
    rows[0];
  const done = (message: string, next?: string) => {
    set(message);
    if (next) choose(next);
    source.again();
  };
  return (
    <>
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source} empty="还没有住户。">
        {source.data &&
          (profiles ? (
            <Profiles
              desk={desk}
              data={source.data}
              selected={id}
              done={done}
            />
          ) : (
            row && (
              <>
                <Selection
                  items={rows}
                  row={row}
                  choose={(s) => {
                    choose(s);
                    set("");
                  }}
                />
                {desk.go && (
                  <div className="flow res-links">
                    <button onClick={() => desk.go?.("住户档案", row.id)}>
                      查看档案
                    </button>
                    <button
                      onClick={() =>
                        desk.go?.(welfare ? "健康记录" : "福利管理", row.id)
                      }
                    >
                      {welfare ? "查看健康记录" : "查看福利管理"}
                    </button>
                    {welfare && (
                      <button onClick={() => desk.go?.("养护观测", row.id)}>
                        养护观测与设备
                      </button>
                    )}
                    {!welfare && (
                      <button onClick={() => desk.go?.("照护排期")}>
                        照护排期
                      </button>
                    )}
                  </div>
                )}
                {welfare ? (
                  <Welfare
                    key={row.id}
                    desk={desk}
                    row={row}
                    done={(message) => done(message, row.id)}
                  />
                ) : (
                  <Health key={row.id} resident={row} desk={desk} />
                )}
              </>
            )
          ))}
      </Result>
    </>
  );
}
