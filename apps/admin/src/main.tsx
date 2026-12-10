import { TrialDesk } from "./TrialDesk";
import { RoomHome } from "./RoomHome";
import { AchievementDesk } from "./AchievementDesk";
import { CompanionMetrics } from "./CompanionMetrics";
import { WorkspaceNav, Icon, Brand, readHash, routeHash } from "./WorkspaceNav";
import { Overview } from "./Overview";
import type { EquipmentFocus } from "./EquipmentDesk";
import { StaysDesk } from "./StaysDesk";
import { labels as residenceStates, species } from "./ResidentCommon";
import { SupportDesk } from "./SupportDesk";
import { TodayCare, MealPreparation, Manual } from "./TodayCare";
import { HopperDesk } from "./HopperDesk";
import { CareSchedule } from "./CareSchedule";
import { PlacementDesk } from "./PlacementDesk";
import { AdoptionDesk } from "./AdoptionDesk";
import { DepartureDesk } from "./DepartureDesk";
import { AnniversaryDesk } from "./AnniversaryDesk";
import { PollDesk } from "./PollDesk";
import { HighlightDesk } from "./HighlightDesk";
import { CircleDesk } from "./CircleDesk";
import { CommunityDesk } from "./CommunityDesk";
import { CareJournal } from "./CareJournal";
import { Detail } from "./Operations";
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { operations } from "../../../packages/contracts/operations";
import "./support.css";
import "./farm.css";
import "./style.css";
const EquipmentDesk = React.lazy(() =>
  import("./EquipmentDesk").then((m) => ({ default: m.EquipmentDesk })),
);
const AquaticDesk = React.lazy(() =>
  import("./AquaticDesk").then((m) => ({ default: m.AquaticDesk })),
);
const AquaticCareDesk = React.lazy(() =>
  import("./AquaticCareDesk").then((m) => ({ default: m.AquaticCareDesk })),
);
const CareHistory = React.lazy(() =>
  import("./CareHistory").then((m) => ({ default: m.CareHistory })),
);
const BroodDesk = React.lazy(() =>
  import("./BroodDesk").then((m) => ({ default: m.BroodDesk })),
);
const ProtectionDesk = React.lazy(() =>
  import("./ProtectionDesk").then((m) => ({ default: m.ProtectionDesk })),
);
const FeedingDesk = React.lazy(() =>
  import("./FeedingDesk").then((m) => ({ default: m.FeedingDesk })),
);
const FarmDesk = React.lazy(() =>
  import("./FarmDesk").then((m) => ({ default: m.FarmDesk })),
);
const FarmCare = React.lazy(() =>
  import("./FarmCare").then((m) => ({ default: m.FarmCare })),
);
const FleetDesk = React.lazy(() =>
  import("./FleetDesk").then((m) => ({ default: m.FleetDesk })),
);
const ResidentDesk = React.lazy(() =>
  import("./ResidentDesk").then((m) => ({ default: m.ResidentDesk })),
);
const ShippingDesk = React.lazy(() =>
  import("./ShippingDesk").then((m) => ({ default: m.ShippingDesk })),
);

class DeskBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section role="alert">
        <p>页面加载失败。请检查连接后重新加载，未提交的修改不会被自动重试。</p>
        <button onClick={() => location.reload()}>重新加载</button>
      </section>
    );
  }
}

const roles = {
  admin: "管理员",
  keeper: "饲养员",
  vet: "兽医",
  support: "客服",
  operations: "运营",
  finance: "财务",
};
type Role = keyof typeof roles;
type Item = Record<string, any>;
function tabsFor(active: Role | null) {
  const allowed = (...roles: Role[]) => !!active && roles.includes(active);
  return [
    ...(active === "admin" ? ["工作概览","爱宠家内测"] : []),
    ...(allowed("admin", "finance", "keeper", "vet") ? ["养殖经营"] : []),
    ...(allowed("admin", "finance") ? ["水族经营"] : []),
    ...(allowed("admin", "keeper", "vet", "operations") ? ["水族照护"] : []),
    ...(allowed("admin", "finance", "vet") ? ["种源与繁殖"] : []),
    ...(allowed("admin", "vet", "keeper", "operations") ? ["分区防护"] : []),
    ...(allowed("admin", "keeper", "vet")
      ? ["养护观测", "成长追溯", "今日照护"]
      : []),
    ...(allowed("admin", "operations", "keeper", "vet")
      ? ["小屋", "小屋与设备", "料仓管理"]
      : []),
    ...(allowed("admin", "operations", "vet") ? ["住户档案", "离园管理"] : []),
    ...(allowed("admin", "operations", "vet") ? ["饲料管理", "养护餐表"] : []),
    ...(allowed("admin", "vet") ? ["健康记录", "福利管理"] : []),
    ...(allowed("admin", "keeper", "vet")
      ? ["照护排期", "正餐安排", "履约任务"]
      : []),
    ...(allowed("admin", "operations", "keeper", "vet")
      ? ["外出跟进", "官方动态"]
      : []),
    ...(allowed("admin", "operations", "keeper") ? ["亲友团"] : []),
    ...(allowed("admin", "operations")
      ? [
          "陪伴指标",
          "真正领养",
          "内容审核",
          "语音审核",
          "禁言管理",
          "精彩瞬间",
          "投票活动",
          "成就配置",
        ]
      : []),
    ...(allowed("admin", "operations", "support") ? ["认养管理"] : []),
    ...(allowed("admin", "support") ? ["用户管理", "客服工单"] : []),
    ...(allowed("admin", "operations") ? ["实物履约"] : []),
    ...(allowed("admin", "finance", "support") ? ["订单"] : []),
    ...(allowed("admin", "finance") ? ["退款审批", "财务对账"] : []),
    ...(allowed("admin", "finance") ? ["设备台账"] : []),
    ...(active === "admin" ? ["审计记录"] : []),
  ];
}
const landings: Record<Role, string> = {
  admin: "工作概览",
  finance: "养殖经营",
  operations: "小屋与设备",
  support: "客服工单",
  keeper: "今日照护",
  vet: "今日照护",
};

function Desk() {
  const [role, select] = useState<Role>(
      location.hash === "#equipment" || location.hostname === "petgrowing.com"
        ? "admin"
        : "keeper",
    ),
    [active, login] = useState<Role | null>(null),
    [csrf, setCsrf] = useState(""),
    [tab, changeTab] = useState("小屋"),
    [selectedId, selectResident] = useState<string>(),
    [weightAlerts, setWeightAlerts] = useState(0),
    [result, setResult] = useState<{ key: string; items: Item[] } | null>(null),
    [reload, setReload] = useState(0),
    [vetAlerts, setVetAlerts] = useState(0),
    [error, fail] = useState(""),
    [busy, loading] = useState(false);
  const [singleRoom, roomMode] = useState(false);
  const [restoring, restore] = useState(true);
  const expires = useRef(0);
  function leaveSession() {
    window.clearTimeout(expires.current);
    login(null);
    roomMode(false);
    selectResident(undefined);
    setCsrf("");
    setResult(null);
  }
  function enter(session: {
    role: Role;
    csrf: string;
    remaining_ms: number;
    single_room?: boolean;
  }) {
    const actor = session.role;
    roomMode(actor === "admin" && !!session.single_room);
    const dest = readHash();
    const permit = tabsFor(actor).includes(dest.tab);
    setCsrf(session.csrf);
    select(actor);
    login(actor);
    owner.current = Date.now();
    setTab(
      permit ? dest.tab : landings[actor],
      permit ? dest.id : undefined,
      true,
      actor,
    );
    window.clearTimeout(expires.current);
    expires.current = window.setTimeout(() => {
      leaveSession();
      fail("登录已满 7 天，请重新登录。");
    }, session.remaining_ms);
  }
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const r = await fetch(operations.staffSession.path, {
          cache: "no-store",
          credentials: "same-origin",
          signal: abort.signal,
        });
        if (r.status === 401) return;
        if (!r.ok) throw Error();
        const session = await r.json();
        if (!abort.signal.aborted) enter(session);
      } catch {
        if (!abort.signal.aborted) fail("暂时无法恢复登录，请刷新重试。");
      } finally {
        if (!abort.signal.aborted) restore(false);
      }
    })();
    return () => {
      abort.abort();
      window.clearTimeout(expires.current);
    };
  }, []);
  const [depth, updateDepth] = useState(0);
  const owner = useRef(0);
  function setTab(next: string, id?: string, replace = false, actor = active) {
    if (!actor || !tabsFor(actor).includes(next)) {
      fail("当前角色没有此功能的权限。");
      return;
    }
    const hash = routeHash(next, id);
    if (replace || hash !== location.hash) {
      const d = replace ? 0 : depth + 1;
      history[replace ? "replaceState" : "pushState"](
        { ghOwner: owner.current, ghDepth: d },
        "",
        hash,
      );
      updateDepth(d);
    }
    selectResident(id);
    changeTab(next);
    window.scrollTo(0, 0);
  }
  const residentsTab = ["住户档案", "健康记录", "福利管理"].includes(tab);
  const key = JSON.stringify([active, tab, csrf, selectedId]),
    current = useRef(key),
    sequence = useRef(0);
  current.current = key;
  const records = result?.key === key ? result.items : [];
  const rows =
    tab === "正餐安排" && selectedId
      ? [...records].sort(
          (a, b) => Number(b.id === selectedId) - Number(a.id === selectedId),
        )
      : records;
  const supportTab = [
    "订单",
    "用户管理",
    "客服工单",
    "退款审批",
    "财务对账",
  ].includes(tab);
  const farmTab = ["养殖经营", "养护观测"].includes(tab);
  const feedingTab = ["饲料管理", "养护餐表"].includes(tab);
  const selfLoaded =
    (singleRoom && tab === "小屋与设备" && !selectedId) ||
    tab === "爱宠家内测" ||
    tab === "工作概览" ||
    tab === "设备台账" ||
    feedingTab ||
    tab === "水族经营" ||
    tab === "水族照护" ||
    tab === "成长追溯" ||
    tab === "种源与繁殖" ||
    tab === "分区防护" ||
    residentsTab ||
    supportTab ||
    farmTab ||
    tab === "陪伴指标" ||
    tab === "外出跟进" ||
    tab === "实物履约";
  async function api(
    op: keyof typeof operations,
    body?: unknown,
    id?: string,
    query?: Record<string, string>,
  ) {
    const spec = operations[op];
    const r = await fetch(
      spec.path.replace("{id}", encodeURIComponent(id ?? "")) +
        (query && Object.keys(query).length
          ? "?" + new URLSearchParams(query).toString()
          : ""),
      {
        method: spec.method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    const v = await r.json();
    if (!r.ok) {
      if (r.status === 401) leaveSession();
      const code = v.error?.code;
      const careMessages: Record<string, string> = {
        FISH_REVIEW_TIME:
          "观察时间须在本餐开始后的 30 分钟内，且不晚于当前时间。",
        FISH_REVIEW_CONFLICT: "此场已核对或证据编号已使用，请刷新后查看。",
        FARM_SCALE_REQUIRED: "录入背甲长度时，请同时提供影像编号和标尺长度。",
        STAY_CONTACT_UNAVAILABLE: "接送资料已失效，请刷新核对当前申请。",
        PREPARATION_LOCKED:
          "已有任务、离线授权或已进入备餐时间。请先核对网关的自动执行计划。",
        OFFLINE_PLAN_ACTIVE:
          "小屋仍可离线执行这餐，请先撤销自动授权并等待网关确认。",
        PRESENCE_UNAVAILABLE: "该住户正在休息或设备不可用，暂不发送出现提醒。",
        INVALID_VIDEO:
          "请上传清晰、可播放的 MP4 视频。现场喂食视频需录满 30 秒。",
        MANUAL_WINDOW_CLOSED:
          "现场喂食已超出餐前后 30 分钟的时限，请勿重复操作。",
        HABITAT_MAINTENANCE: "小屋维护中，暂时无法操作。",
        FLEET_CHANGED: "记录已更新，请刷新后再操作。",
        FLEET_IN_USE: "还有关联的住户或设备，请先检查下级记录。",
        FLEET_PARENT: "所属位置无效，已登记的设备和小屋不能直接更换归属。",
        FLEET_CAPABILITY: "设备类型和能力不匹配，或同一能力已分配。",
        FLEET_STREAM: "机位来源重复，或默认机位没有启用。",
        FLEET_ZONE: "请填写有效时区，例如 Asia/Shanghai。",
        FLEET_RETIRED: "该编号已停用，请换一个编号。",
        FLEET_UNAVAILABLE: "网关未响应，请稍后刷新。",
        FLEET_CONFLICT: "编号或所属小屋已被占用。",
        TRIAL_AUDIO:"作品需要可听见的声音。请选择内置音频、上传音轨，或检查原声文件。",
        TRIAL_STALE:"其他人已更新这只宠物，请刷新后再编辑。",
        INVALID_INPUT: "请检查必填项、编号和数值范围。",
      };
      if (careMessages[code]) throw Error(careMessages[code]);
      throw Error(
        code === "PREVIEW_REQUIRED"
          ? "预览已过期，请关闭后重新预览附件。"
          : code === "REVIEW_OFFICIAL_TEXT"
            ? "请检查联系方式、外链和不友善用语，再重新发布。"
            : (code ?? "请求失败"),
      );
    }
    return v;
  }
  async function refresh() {
    if (current.current !== key) return;
    if (selfLoaded) {
      fail("");
      setReload((n) => n + 1);
      return;
    }
    const request = ++sequence.current;
    fail("");
    try {
      const screens: Record<string, keyof typeof operations> = {
        小屋与设备: "fleetDesk",
        今日照护: "todayCare",
        料仓管理: "hopperDesk",
        照护排期: "dashboard",
        正餐安排: "mealPreparation",
        真正领养: "placementDesk",
        认养管理: "adoptionDesk",
        离园管理: "departureDesk",
        精彩瞬间: "highlightDesk",
        投票活动: "pollDesk",
        成就配置: "achievementDesk",
        亲友团: "circleDesk",
        官方动态: "officialPosts",
        禁言管理: "activeMutes",
        小屋: "dashboard",
        履约任务: "jobs",
        语音审核: "voiceDesk",
        内容审核: "moderation",
        审计记录: "audit",
      };
      const op = screens[tab];
      if (!op) return;
      const data = await api(op);
      if (current.current === key && sequence.current === request)
        setResult({
          key,
          items: (data.items ?? data.pets).filter(
            (r: Item) => tab !== "今日照护" || r.type !== "unbox",
          ),
        });
    } catch (e) {
      if (current.current === key && sequence.current === request)
        fail(String(e));
    }
  }
  useEffect(() => {
    if (active) {
      setResult(null);
      fail("");
      if (!selfLoaded) void refresh();
    }
  }, [tab, active, selectedId]);
  async function submit(f: () => Promise<void>) {
    loading(true);
    fail("");
    try {
      await f();
    } catch (e) {
      fail(String(e));
    } finally {
      loading(false);
    }
  }
  useEffect(() => {
    if (
      !active ||
      !["今日照护", "小屋与设备"].includes(tab) ||
      busy ||
      (singleRoom && tab === "小屋与设备" && !selectedId)
    )
      return;
    const update = () => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(update, tab === "小屋与设备" ? 10000 : 30000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [active, tab, busy, csrf, selectedId]);
  useEffect(() => {
    setVetAlerts(0);
    setWeightAlerts(0);
    if (
      !["admin", "vet"].includes(active ?? "") ||
      (singleRoom && ["工作概览", "设备台账", "小屋与设备"].includes(tab))
    )
      return;
    let live = true;
    let reading = false;
    const update = async () => {
      if (document.hidden || reading) return;
      reading = true;
      try {
        const [result, weight] = await Promise.all([
          tab === "今日照护" ? Promise.resolve({ open: 0 }) : api("vetAlerts"),
          api("weightAlerts"),
        ]);
        if (live && current.current === key) {
          setVetAlerts(result.open);
          setWeightAlerts(weight.open);
        }
      } catch {
        /* The next foreground refresh reconciles an interrupted request. */
      } finally {
        reading = false;
      }
    };
    void update();
    const timer = setInterval(update, 30000);
    document.addEventListener("visibilitychange", update);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [active, tab, csrf, selectedId]);
  const tabs = tabsFor(active);
  useEffect(() => {
    function sync() {
      if (!active) return;
      const dest = readHash();
      if (!dest.tab || !tabsFor(active).includes(dest.tab)) {
        setTab(landings[active], undefined, true, active);
        if (dest.tab) fail("此入口不可用或当前身份无权访问。");
        return;
      }
      changeTab(dest.tab);
      selectResident(dest.id);
      updateDepth(
        history.state?.ghOwner === owner.current ? history.state.ghDepth : 0,
      );
      window.scrollTo(0, 0);
    }
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [active]);
  const [kind, ...rest] = (selectedId ?? "").split(":");
  const value = rest.join(":");
  const locationFocus = selectedId
    ? {
        habitatId: kind === "habitat" ? value : undefined,
        deviceId: kind === "device" ? value : undefined,
        petId: kind === "pet" ? value : undefined,
        view: kind === "view" ? value : undefined,
      }
    : undefined;
  const focus: EquipmentFocus | undefined = selectedId
    ? {
        habitatId: kind === "habitat" ? value : undefined,
        deviceId: kind === "device" ? value : undefined,
        gatewayId: kind === "gateway" ? value : undefined,
        assetId: kind === "asset" ? value : undefined,
        filter:
          kind === "filter" &&
          ["待盘点", "待采购", "待维护", "暂缓", "在途"].includes(value)
            ? (value as EquipmentFocus["filter"])
            : undefined,
      }
    : undefined;
  return (
    <div className={active ? "gh-app" : "gh-login"}>
      <header>
        <Brand />
        {active && (
          <>
            <span className="gh-status">
              {location.hostname === "petgrowing.com"
                ? "现场网关未接入"
                : "本地模拟环境"}
            </span>
            <span className="gh-account">
              <i>{roles[active][0]}</i>
              {roles[active]}
            </span>
          </>
        )}
        {active && (
          <button
            onClick={() =>
              submit(async () => {
                await api("staffLogout", {});
                leaveSession();
              })
            }
          >
            <Icon name="exit" size={16} />
            退出
          </button>
        )}
      </header>
      <main>
        {restoring ? (
          <p role="status">正在恢复登录…</p>
        ) : !active ? (
          <section>
            <p className="label">GrowingHome · 员工登录</p>
            <h1>进入养殖与照护工作台</h1>
            {readHash().tab === "设备台账" && (
              <p>系统管理 · 设备台账。管理员可维护，财务可查看。</p>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const password = new FormData(e.currentTarget).get("password");
                void submit(async () => {
                  const res = await api("staffLogin", { role, password });
                  enter(res);
                });
              }}
            >
              <label>
                当班角色
                <select
                  value={role}
                  onChange={(e) => select(e.target.value as Role)}
                >
                  {Object.entries(roles).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {location.hostname === "petgrowing.com"
                  ? "登录密码"
                  : "本地开发密码"}
                <input
                  name="password"
                  type="password"
                  required
                  autoComplete="current-password"
                />
              </label>
              <button disabled={busy}>进入工作台</button>
            </form>
          </section>
        ) : (
          <>
            {tab !== "福利管理" &&
              ["admin", "vet"].includes(active) &&
              weightAlerts > 0 && (
                <div role="status">
                  <button
                    className="vet-alert"
                    onClick={() => setTab("福利管理")}
                  >
                    {weightAlerts} 位住户体重超出设定范围，查看福利限制
                  </button>
                </div>
              )}
            {tab !== "今日照护" &&
              ["admin", "vet"].includes(active) &&
              vetAlerts > 0 && (
                <div role="status">
                  <button
                    className="vet-alert"
                    onClick={() => setTab("今日照护")}
                  >
                    {vetAlerts} 项异常待认领，查看兽医待办
                  </button>
                </div>
              )}
            <WorkspaceNav
              singleRoom={singleRoom}
              kits={selectedId === "kits"}
              tabs={tabs}
              tab={tab}
              change={setTab}
              refresh={refresh}
              roleLabel={roles[active]}
              hasBack={depth > 0}
            />
            {error && <p role="alert">{error}</p>}
            <DeskBoundary key={key}>
              <React.Suspense fallback={<p role="status">正在加载{tab}…</p>}>
                {tab === "爱宠家内测" ? <TrialDesk {...{tab,role:active,rows,reload,api,busy,run:submit,refresh}}/> : singleRoom &&
                (tab === "工作概览" ||
                  (tab === "小屋与设备" && !selectedId)) ? (
                  <RoomHome
                    desk={{
                      tab,
                      role: active,
                      rows,
                      reload,
                      api,
                      busy,
                      run: submit,
                      refresh,
                    }}
                    go={setTab}
                  />
                ) : tab === "工作概览" ? (
                  <Overview
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                  />
                ) : tab === "陪伴指标" ? (
                  <CompanionMetrics
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                  />
                ) : farmTab ? (
                  tab === "养殖经营" ? (
                    <FarmDesk
                      key={key}
                      tab={tab}
                      role={active}
                      rows={rows}
                      reload={reload}
                      api={api}
                      busy={busy}
                      run={submit}
                      refresh={refresh}
                      go={setTab}
                      selectedId={selectedId}
                    />
                  ) : (
                    <FarmCare
                      key={key}
                      tab={tab}
                      role={active}
                      rows={rows}
                      reload={reload}
                      api={api}
                      busy={busy}
                      run={submit}
                      refresh={refresh}
                      go={setTab}
                      selectedId={selectedId}
                    />
                  )
                ) : tab === "外出跟进" ? (
                  <StaysDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                  />
                ) : tab === "实物履约" ? (
                  <ShippingDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                  />
                ) : tab === "成长追溯" ? (
                  <CareHistory
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : tab === "设备台账" ? (
                  <EquipmentDesk
                    kits={selectedId === "kits" && active === "admin"}
                    showKits={(open) =>
                      setTab("设备台账", open ? "kits" : undefined)
                    }
                    focus={selectedId === "kits" ? undefined : focus}
                    onLocate={
                      active === "admin"
                        ? (habitat, device) =>
                            setTab(
                              "小屋与设备",
                              device
                                ? "device:" + device
                                : "habitat:" + habitat,
                            )
                        : undefined
                    }
                    onExitFocus={() => setTab("设备台账")}
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : tab === "水族经营" ? (
                  <AquaticDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : tab === "水族照护" ? (
                  <AquaticCareDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : tab === "种源与繁殖" ? (
                  <BroodDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : tab === "分区防护" ? (
                  <ProtectionDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : feedingTab ? (
                  <FeedingDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : residentsTab ? (
                  <ResidentDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                    go={setTab}
                    selectedId={selectedId}
                  />
                ) : supportTab ? (
                  <SupportDesk
                    key={key}
                    tab={tab}
                    role={active}
                    rows={rows}
                    reload={reload}
                    api={api}
                    busy={busy}
                    run={submit}
                    refresh={refresh}
                  />
                ) : tab === "小屋与设备" ? (
                  result?.key === key ? (
                    <FleetDesk
                      locationFocus={locationFocus}
                      navigate={(to, id, fromRoom) => {
                        if (
                          fromRoom &&
                          kind !== "device" &&
                          !(kind === "pet" && id === value)
                        )
                          history.replaceState(
                            history.state,
                            "",
                            routeHash("小屋与设备", "habitat:" + fromRoom),
                          );
                        setTab(to, id);
                      }}
                      role={active}
                      rows={rows}
                      api={api}
                      busy={busy}
                      run={submit}
                      refresh={refresh}
                    />
                  ) : (
                    <p role="status">正在同步设备状态…</p>
                  )
                ) : tab === "今日照护" ? (
                  result?.key === key ? (
                    <TodayCare
                      focusPet={selectedId}
                      navigate={setTab}
                      role={active}
                      rows={rows}
                      api={api}
                      busy={busy}
                      run={submit}
                      refresh={refresh}
                    />
                  ) : (
                    <p role="status">正在同步当班任务…</p>
                  )
                ) : (
                  <div className="cards">
                    {tab === "精彩瞬间" &&
                      result?.key === key &&
                      !rows.length && (
                        <section>
                          <h2>还没有短片</h2>
                          <p>
                            自动剪辑完成后，候选片会出现在这里。请稍后刷新。
                          </p>
                        </section>
                      )}
                    {rows.map((r, i) => (
                      <section key={tab + ":" + (r.id ?? i)}>
                        {tab === "履约任务" && r.type === "manual" ? (
                          <Manual
                            row={r}
                            role={active}
                            busy={busy}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "料仓管理" ? (
                          <HopperDesk
                            row={r}
                            role={active}
                            busy={busy}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "照护排期" ? (
                          <CareSchedule
                            row={r}
                            role={active}
                            busy={busy}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "正餐安排" ? (
                          <MealPreparation
                            row={r}
                            role={active}
                            busy={busy}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "真正领养" ? (
                          <PlacementDesk
                            row={r}
                            role={active}
                            busy={busy}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "认养管理" ? (
                          <AdoptionDesk
                            row={r}
                            role={active}
                            api={api}
                            busy={busy}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "离园管理" ? (
                          <DepartureDesk
                            row={r}
                            role={active}
                            api={api}
                            busy={busy}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "小屋" ? (
                          <>
                            <p className="label">
                              {r.zone} · {species(r.species)}
                            </p>
                            <h2>{r.name}</h2>
                            <p>
                              住户状态　{residenceStates[r.health] ?? "待核实"}
                              {r.maintenance && " · 小屋维护中"}
                            </p>
                            {["admin", "vet", "operations"].includes(
                              active,
                            ) && (
                              <div className="room-links">
                                <button
                                  onClick={() =>
                                    setTab("小屋与设备", "pet:" + r.id)
                                  }
                                >
                                  所在小屋与设备
                                </button>
                                {active !== "operations" &&
                                  r.health !== "departed" && (
                                    <button
                                      onClick={() => setTab("今日照护", r.id)}
                                    >
                                      查看巡检
                                    </button>
                                  )}
                                <button
                                  disabled={busy}
                                  onClick={() => setTab("住户档案", r.id)}
                                >
                                  查看档案
                                </button>
                                {active !== "operations" && (
                                  <>
                                    <button
                                      disabled={busy}
                                      onClick={() => setTab("健康记录", r.id)}
                                    >
                                      查看健康记录
                                    </button>
                                    <button
                                      disabled={busy}
                                      onClick={() => setTab("福利管理", r.id)}
                                    >
                                      管理福利与状态
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                            {r.health === "departed" ? (
                              <p>已离园 · 小屋互动和订阅已关闭</p>
                            ) : (
                              <>
                                {["admin", "keeper", "vet"].includes(
                                  active,
                                ) && (
                                  <>
                                    <button
                                      disabled={busy}
                                      onClick={() => setTab("养护观测", r.id)}
                                    >
                                      查看养护观测
                                    </button>
                                    <AnniversaryDesk
                                      key={r.id}
                                      pet={r.id}
                                      api={api}
                                      run={submit}
                                      busy={busy}
                                    />
                                  </>
                                )}
                                {[
                                  "admin",
                                  "vet",
                                  "keeper",
                                  "operations",
                                ].includes(active) && (
                                  <button
                                    disabled={busy}
                                    onClick={() =>
                                      submit(async () => {
                                        await api("stop", {}, r.id);
                                        await refresh();
                                      })
                                    }
                                  >
                                    紧急停止
                                  </button>
                                )}{" "}
                                {[
                                  "admin",
                                  "operations",
                                  "vet",
                                  "keeper",
                                ].includes(active) && (
                                  <button
                                    disabled={busy}
                                    onClick={() =>
                                      submit(async () => {
                                        await api("stress", {}, r.id);
                                        await refresh();
                                      })
                                    }
                                  >
                                    记录应激，暂停互动 30 分钟
                                  </button>
                                )}
                                {["admin", "keeper", "vet"].includes(
                                  active,
                                ) && (
                                  <CareJournal
                                    pet={r.id}
                                    api={api}
                                    run={submit}
                                    busy={busy}
                                  />
                                )}
                              </>
                            )}
                          </>
                        ) : tab === "精彩瞬间" ? (
                          <HighlightDesk
                            row={r}
                            busy={busy}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "成就配置" ? (
                          <AchievementDesk
                            row={r}
                            api={api}
                            busy={busy}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "投票活动" ? (
                          <PollDesk
                            row={r}
                            api={api}
                            busy={busy}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : tab === "亲友团" ? (
                          <CircleDesk
                            row={r}
                            role={active}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : ["官方动态", "禁言管理", "内容审核"].includes(
                            tab,
                          ) ? (
                          <CommunityDesk
                            tab={tab}
                            row={r}
                            busy={busy}
                            role={active}
                            api={api}
                            run={submit}
                            refresh={refresh}
                          />
                        ) : (
                          <Detail
                            tab={tab}
                            row={r}
                            role={active}
                            api={api}
                            refresh={refresh}
                            run={submit}
                          />
                        )}
                      </section>
                    ))}
                    {tab !== "精彩瞬间" && !rows.length && <p>暂无记录</p>}
                  </div>
                )}
              </React.Suspense>
            </DeskBoundary>
          </>
        )}
        {!active && error && <p role="alert">{error}</p>}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Desk />);
