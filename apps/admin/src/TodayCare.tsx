import { CarePhoto } from "./CarePhoto";
import React, { useEffect, useRef, useState } from "react";
import type { operations } from "../../../packages/contracts/operations";
import { HopperDesk } from "./HopperDesk";
import { InspectionDesk } from "./InspectionDesk";
import { CareSchedule } from "./CareSchedule";
import { Detail } from "./Operations";
import "./today.css";
type Row = Record<string, any>;
type Actions = {
  role: string;
  busy: boolean;
  api: (
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
  ) => Promise<any>;
  run: (task: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
const prep: Record<string, string> = {
  automatic: "设备主粮",
  wet: "湿粮",
  fresh: "鲜食",
};
function stamp(t: number) {
  return new Date(t).toISOString().slice(5, 16).replace("T", " ");
}
function Portion({ slot }: { slot: Row }) {
  if (slot.grams == null) return null;
  return (
    <p className="planned-portion">
      {slot.product_name || (slot.kind === "snack" ? "标准零食" : "标准主粮")}
      <br />
      {slot.kind === "snack" ? "每份" : "整餐"} {slot.grams} 克
    </p>
  );
}
export function Manual({ row, ...actions }: Actions & { row: Row }) {
  const reason = row.preparation
    ? prep[row.preparation]
    : row.cause === "hopper-empty"
      ? "料仓不足"
      : "设备转人工";
  return (
    <>
      <p className="label">人工喂食 · {reason}</p>
      <h2>
        {row.name} · {row.kind === "snack" ? "零食" : "正餐"}
      </h2>
      <p>计划于 {stamp(row.meal_ms)} UTC 喂食</p>
      <Portion slot={row} />
      {row.window === "expired" ? (
        <p className="signal">
          已超过现场时限，请勿补喂。请联系当班人员核验本餐记录。
        </p>
      ) : row.window === "early" ? (
        <p className="signal">尚未进入喂食时段，请在餐前 30 分钟内再查看。</p>
      ) : row.blocked ? (
        <p className="signal">当前小屋状态不允许喂食，请先复核现场。</p>
      ) : (
        <>
          <p>
            请于 {stamp(row.due_ms)} UTC
            前完成。先核对本餐是否已出粮，避免重复喂食。
          </p>
          <p className="muted">任务编号 {row.id}</p>
          {actions.role !== "vet" && (
            <Detail tab="履约任务" row={row} {...actions} />
          )}
        </>
      )}
    </>
  );
}
function group(row: Row) {
  if (row.type === "incident") return "上报异常";
  if (row.state === "upcoming" || row.window === "early") return "稍后";
  if (
    ["expired", "closed", "done", "completed"].includes(row.state) ||
    row.window === "expired"
  )
    return "记录";
  return "待办";
}
function TaskCard({ row, ...actions }: Actions & { row: Row }) {
  const props = { ...actions, row };
  switch (row.type) {
    case "history": {
      const labels: Record<string, string> = {
        manual: "人工喂食",
        refill: "补料",
        cleaning: "清洁维护",
        checkup: "称重和体检",
        unbox: "开箱视频已提交",
      };
      return (
        <>
          <p className="label">{stamp(row.completed_ms)} UTC · 已完成</p>
          <h2>
            {row.name} · {labels[row.activity]}
          </h2>
          {row.grams != null && <p>{row.grams} 克</p>}
          {row.photo_id && <CarePhoto id={row.photo_id} />}
        </>
      );
    }
    case "refill":
      return <HopperDesk {...props} />;
    case "manual":
      return <Manual {...props} />;
    case "cleaning":
    case "checkup":
      return <CareSchedule {...props} />;
    default:
      return <InspectionDesk {...props} />;
  }
}
type TodayProps = Actions & {
  rows: Row[];
  focusPet?: string;
  navigate?: (tab: string, id?: string) => void;
};

// A room link is a hint only. Resolve it against the signed-in role's actual
// roster, then require the same resident and shift on the server-issued task.
function RoomInspection({
  rows,
  focusPet,
  navigate,
  ...actions
}: TodayProps & { focusPet: string }) {
  const pet = focusPet.replace(/^pet:/, "");
  const { role, busy } = actions;
  const allowed = ["keeper", "admin", "vet"].includes(role);
  const [profile, setProfile] = useState<Row | null>();
  const [retry, tryAgain] = useState(0);
  const [linkedHabitat, setLinkedHabitat] = useState<string>();
  const api = useRef(actions.api);
  api.current = actions.api;
  const title = useRef<HTMLHeadingElement>(null);
  const now = Number(rows[0]?.as_of_ms);
  const currentDay = Number.isFinite(now)
    ? new Date(now).toISOString().slice(0, 10)
    : "";
  const selected = rows.filter((r) => r.pet === pet);
  const signature = selected.find((r) => r.name)?.name;
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: "start" });
  }, [pet]);
  useEffect(() => {
    let live = true;
    if (!allowed || !/^[a-z][a-z0-9-]{1,31}$/.test(pet)) {
      setProfile(null);
      return;
    }
    api
      .current("dashboard")
      .then((data) => {
        const verified =
          data.role === role && Array.isArray(data.pets)
            ? data.pets.filter(
                (r: Row) => r.id === pet && r.health !== "departed",
              )
            : [];
        if (live) setProfile(verified.length === 1 ? verified[0] : null);
      })
      .catch(() => {
        if (live) setProfile(null);
      });
    return () => {
      live = false;
    };
  }, [pet, role, allowed, signature, retry, now]);
  const valid =
    !!profile &&
    profile.id === pet &&
    selected.every((r) => !r.name || r.name === profile.name);
  const authorized = allowed && valid;
  // An asset link requires both sides of the binding, even when the room
  // or resident was reassigned while the field page was open.
  const habitat =
    authorized && typeof profile.habitat === "string"
      ? profile.habitat.trim()
      : "";
  useEffect(() => {
    setLinkedHabitat(undefined);
    if (role !== "admin" || !habitat) return;
    let live = true;
    api
      .current("fleetDesk")
      .then((data) => {
        const homes = Array.isArray(data.items)
          ? data.items.filter(
              (r: Row) => r.entity === "habitat" && r.pet_id === pet,
            )
          : [];
        if (live && homes.length === 1 && homes[0].id === habitat)
          setLinkedHabitat(habitat);
      })
      .catch(() => {
        if (live) setLinkedHabitat(undefined);
      });
    return () => {
      live = false;
    };
  }, [role, habitat, pet, now, retry]);
  const onDuty = selected.filter(
    (r) =>
      r.kind === "inspection" &&
      r.type === "inspection" &&
      r.day === currentDay &&
      r.today === currentDay &&
      ["am", "pm"].includes(r.shift) &&
      r.id === ["inspection", currentDay, pet, r.shift].join(":") &&
      r.starts_ms <= now &&
      now < r.due_ms &&
      ["open", "done"].includes(r.state),
  );
  const shift =
    onDuty.length === 1 && profile?.health !== "away" ? onDuty[0] : undefined;
  const incident = selected.find(
    (r) =>
      r.id === "incident:" + pet &&
      r.kind === "incident" &&
      r.type === "incident" &&
      r.day === currentDay &&
      r.state === "available",
  );
  const cases = selected.filter(
    (r) =>
      r.type === "vet_case" &&
      r.kind === "vet_case" &&
      ["open", "claimed", "closed"].includes(r.state),
  );
  const vet = role === "vet";
  const back = () =>
    navigate?.("小屋与设备", authorized ? "pet:" + pet : undefined);
  return (
    <div className="today room-care">
      <div className="room-care-head">
        <div>
          <p className="label">
            {authorized
              ? profile.name +
                (habitat ? " · " + habitat : "") +
                " · 编号 " +
                pet
              : "现场入口"}
          </p>
          <h2 ref={title} tabIndex={-1}>
            {vet ? "现场病例" : "现场巡检"}
          </h2>
        </div>
        {navigate && allowed && (
          <div className="room-care-links">
            <button type="button" disabled={busy} onClick={back}>
              {authorized ? "返回对应小屋" : "返回小屋与设备"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => navigate("今日照护")}
            >
              全部照护任务
            </button>
          </div>
        )}
      </div>
      {profile === undefined ? (
        <p role="status">正在核对当班身份和住户…</p>
      ) : !authorized ? (
        <section className="task">
          <h2>{allowed ? "无法核对这位住户" : "当前角色没有巡检权限"}</h2>
          <p>请返回现场，核对住户编号及登录角色后再试。</p>
          {allowed && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                tryAgain((n) => n + 1);
                void actions.refresh();
              }}
            >
              重新核对
            </button>
          )}
        </section>
      ) : (
        <div className="room-care-grid">
          <div className="room-care-work">
            {!vet &&
              (shift ? (
                <section key={shift.id} className="task task-inspection">
                  <InspectionDesk {...actions} row={shift} focused />
                </section>
              ) : (
                <section className="task">
                  <h2>暂无当班巡检</h2>
                  <p>
                    {profile.health === "away"
                      ? "住户正在外出，本班不做小屋巡检。"
                      : "未找到可核对的当班任务，请刷新清单，不要代填其他班次。"}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void actions.refresh()}
                  >
                    刷新清单
                  </button>
                </section>
              ))}
            {vet && !cases.length && (
              <section className="task">
                <h2>暂无对应病例</h2>
                <p>
                  当班巡检由饲养员或管理员填写。收到异常上报后，请在这里认领并跟进。
                </p>
              </section>
            )}
            {(vet || role === "admin") &&
              cases.map((row) => (
                <section className="task task-vet_case" key={row.id}>
                  <InspectionDesk {...actions} row={row} />
                </section>
              ))}
          </div>
          <aside className="room-care-aside" aria-label="后续处理">
            <h2>下一步</h2>
            <p>
              {vet
                ? "核对异常记录与照片，再认领待办。已认领的病例处理完毕后请填写结案记录。"
                : shift?.state === "open"
                  ? "逐项核对现场并附上一张照片。发现异常时，在本次巡检中说明即可，无需重复上报。"
                  : shift?.state === "done"
                    ? "本班已完成。请核对记录，之后发现的新情况请单独上报。"
                    : "请先核对住户状态。如有异常，另行上报。"}
            </p>
            {!vet && incident && shift?.state !== "open" && (
              <InspectionDesk {...actions} row={incident} focused />
            )}
            <h3>关联设备维护</h3>
            <p>
              {profile.maintenance
                ? "当前处于维护状态。"
                : "发现设备异常，先核对小屋和设备编号。"}
              {role === "admin"
                ? "返回小屋查看设备并按需暂停小屋服务。设备检修和校准记录请在台账中更新。"
                : "返回小屋查看设备，通知运营或管理员安排维护。"}
            </p>
            <p>
              遇漏水、停流或失联，请立即通知现场负责人，核对生命保障设备。不要补发指令。
            </p>
            {navigate && (
              <div className="room-care-links">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => navigate("分区防护")}
                >
                  查看分区防护
                </button>
                {role === "admin" &&
                  linkedHabitat &&
                  linkedHabitat === habitat && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        navigate("设备台账", "habitat:" + linkedHabitat)
                      }
                    >
                      查看该小屋实物
                    </button>
                  )}
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
export function TodayCare({
  rows,
  focusPet,
  navigate,
  ...actions
}: TodayProps) {
  const [filter, view] = useState("待办");
  if (focusPet !== undefined)
    return (
      <RoomInspection
        key={actions.role + ":" + focusPet}
        {...actions}
        rows={rows}
        focusPet={focusPet}
        navigate={navigate}
      />
    );
  const now = rows[0]?.as_of_ms ?? Date.now();
  const groups =
    actions.role === "vet"
      ? ["待办", "记录"]
      : ["待办", "稍后", "记录", "上报异常"];
  const visible = rows.filter((r) => group(r) === filter);
  const count = (g: string) => rows.filter((r) => group(r) === g).length;
  const overdue = rows.filter(
    (r) => group(r) === "待办" && r.type !== "vet_case" && r.due_ms < now,
  ).length;
  const cases = rows.filter(
    (r) => r.type === "vet_case" && r.state === "open",
  ).length;
  return (
    <div className="today">
      <div className="shift">
        <div>
          <div className="shift-date">
            {new Date(now).toISOString().slice(0, 10)}　
            {new Date(now).getUTCHours() < 12 ? "上午班" : "下午班"} · UTC
          </div>
          <div aria-live="polite" className="shift-stats">
            <strong>{count("待办")}</strong> 项待办
            {cases > 0 ? (
              <span>{cases} 项待认领</span>
            ) : overdue > 0 ? (
              <span>{overdue} 项已逾期</span>
            ) : (
              <span>
                {
                  rows.filter((r) => r.state === "done" || r.state === "closed")
                    .length
                }{" "}
                项已完成
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="care-filter" role="group" aria-label="查看任务">
        {groups.map((g) => (
          <button key={g} aria-pressed={g === filter} onClick={() => view(g)}>
            {g}
            {g !== "上报异常" && <small> {count(g)}</small>}
          </button>
        ))}
      </div>
      {visible.length === 0 ? (
        <section className="empty-today">
          <h2>{filter === "待办" ? "当班任务已处理完" : "暂无记录"}</h2>
          <p>工作台每 30 秒自动更新。</p>
        </section>
      ) : (
        <div className="cards">
          {visible.map((row) => (
            <section
              key={row.type + ":" + row.id}
              className={"task task-" + row.type}
            >
              <TaskCard row={row} {...actions} />
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
export function MealPreparation({
  row,
  role,
  busy,
  run,
  api,
  refresh,
}: Actions & { row: Row }) {
  const [id, select] = useState(""),
    [choice, choose] = useState("");
  const slots: Row[] = row.meals;
  const slot =
    slots.find((s) => s.id === id) ?? slots.find((s) => s.editable) ?? slots[0];
  if (!slot) return null;
  const editable = slot.editable && role !== "keeper";
  const draft = editable && slot.id === id ? choice : "";
  return (
    <>
      <p className="label">正餐安排 · UTC</p>
      <h2>{row.name}</h2>
      <label>
        用餐日期
        <select
          className="meal-time"
          value={slot.id}
          onChange={(e) => {
            select(e.target.value);
            choose("");
          }}
        >
          {slots.map((s) => (
            <option value={s.id} key={s.id}>
              {stamp(s.due_ms)} · {s.product_name || "标准主粮"} ·{" "}
              {prep[s.preparation]}
            </option>
          ))}
        </select>
      </label>
      <Portion slot={slot} />
      <label>
        备餐方式
        <select
          value={draft || slot.preparation}
          disabled={!editable || busy}
          onChange={(e) => {
            select(slot.id);
            choose(e.target.value);
          }}
        >
          {Object.entries(prep).map(([key, text]) => (
            <option key={key} value={key}>
              {text}
            </option>
          ))}
        </select>
      </label>
      <p>湿粮与鲜食由饲养员现场准备，餐前 30 分钟派发任务。</p>
      {editable ? (
        <button
          disabled={busy || !draft || draft === slot.preparation}
          onClick={() =>
            void run(async () => {
              await api("planMeal", { preparation: draft }, slot.id);
              choose("");
              await refresh();
            })
          }
        >
          保存备餐方式
        </button>
      ) : (
        <small>
          {slot.product_id
            ? "按兽医指定的餐表备餐，不能在此更改。"
            : role === "keeper"
              ? "由兽医安排备餐方式。"
              : "本餐已排定或进入备餐时间，安排已锁定。"}
        </small>
      )}
    </>
  );
}
