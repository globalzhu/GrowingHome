import React, { useEffect, useRef, useState } from "react";
import "./workspace-nav.css";

const icons: Record<string, string> = {
  home: "M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z",
  check: "M9 5H5v16h14V5h-4M9 3h6v4H9zM8.5 14l2.5 2.5 5-6",
  site: "M3 21h18M5 21V8l7-5 7 5v13M9 21v-7h6v7M10 10h4",
  box: "M3 7 12 3l9 4v10l-9 4-9-4ZM3 7l9 4 9-4m-9 4v10M7.5 5l9 4",
  tools: "M14 5a5 5 0 0 0-6 6l-5 5a3 3 0 0 0 4 4l5-5a5 5 0 0 0 6-6l-3 3-4-4Z",
  water:
    "M12 3C9 7 5 11 5 15a7 7 0 0 0 14 0c0-4-4-8-7-12ZM8 15a4 4 0 0 0 3 3.5",
  leaf: "M4 20 15 9M7 17C2 8 11 5 20 4c0 10-3 17-13 13Z",
  heart: "M12 21 4 13C-2 6 7 0 12 7c5-7 14-1 8 6Z",
  people:
    "M4 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2M6 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M17 4a4 4 0 0 1 0 7M18 14q4 1 3 6",
  book: "M4 4h16v16H4zM8 8h8M8 12h8M8 16h4",
  shield: "M12 3 4 6v6q1 6 8 9 7-3 8-9V6ZM9 12l2 2 4-5",
  search: "M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0M15 15l6 6",
  down: "m7 10 5 5 5-5",
  next: "m9 6 6 6-6 6",
  back: "M20 12H4m6-6-6 6 6 6",
  refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  more: "M4 6h16M4 12h16M4 18h16",
  close: "m6 6 12 12M6 18 18 6",
  alert: "M12 3 2 20h20ZM12 9v5m0 3v.1",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  clock: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l3 2",
  exit: "M10 4H4v16h6M9 12h12m-5-5 5 5-5 5",
  pin: "M12 22C10 19 4 14 4 9a8 8 0 1 1 16 0c0 5-6 10-8 13ZM9 9a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
};
export function Icon({ name, size = 19 }: { name: string; size?: number }) {
  return (
    <svg
      className="gh-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={icons[name] ?? icons.grid} />
    </svg>
  );
}
export function Brand() {
  return (
    <span className="gh-brand">
      <svg
        width="32"
        height="32"
        viewBox="0 0 36 36"
        fill="none"
        aria-hidden="true"
      >
        <rect width="36" height="36" rx="10" fill="#175743" />
        <path
          d="M7 16 18 7l11 9v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2Z"
          stroke="#fff"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M18 27v-6c0-4 2-6 7-6 0 4-2 7-7 7M18 25c-5 0-7-2-7-6 4 0 7 1 7 6"
          fill="#b8df95"
          stroke="#b8df95"
          strokeWidth="1.2"
        />
      </svg>
      GrowingHome
    </span>
  );
}
const favorites: Record<string, string> = {
  工作概览: "grid",
  今日照护: "check",
  小屋与设备: "site",
  设备台账: "box",
};
const groups: [string, string, string[]][] = [
  ["养殖经营", "leaf", ["养殖经营", "水族经营", "种源与繁殖", "成长追溯"]],
  [
    "照护与排期",
    "water",
    [
      "养护观测",
      "水族照护",
      "照护排期",
      "正餐安排",
      "养护餐表",
      "饲料管理",
      "履约任务",
    ],
  ],
  [
    "住户与健康",
    "heart",
    ["住户档案", "健康记录", "福利管理", "小屋", "外出跟进", "离园管理"],
  ],
  ["设施与安全", "shield", ["分区防护", "料仓管理"]],
  [
    "陪伴与内容",
    "people",
    [
      "爱宠家内测",
      "陪伴指标",
      "认养管理",
      "真正领养",
      "亲友团",
      "官方动态",
      "精彩瞬间",
      "投票活动",
      "成就配置",
      "内容审核",
      "语音审核",
      "禁言管理",
    ],
  ],
  [
    "客服与账务",
    "book",
    ["用户管理", "客服工单", "订单", "实物履约", "退款审批", "财务对账"],
  ],
  ["系统管理", "tools", ["审计记录"]],
];
const aliases: Record<string, string> = {
  饲养单元: "硬件套装 容器 采购 配置",
  工作概览: "首页 今日任务 待办",
  今日照护: "巡检 填表 检查 异常 上报 兽医",
  小屋与设备: "场地 园区 房间 缸 机位 网关 告警 绑定 摄像头 小屋维护 暂停",
  设备台账: "系统管理 采购 资产 安装 盘点 保养 维修 校准 维护 到货 暂缓",
  住户档案: "宠物 个体 入园",
  小屋: "住户互动 日记",
  分区防护: "停机 安全 联锁 急停",
  水族经营: "鱼群 转缸",
  养殖经营: "批次 品级 销售 成本 利润",
  料仓管理: "补料",
  正餐安排: "喂食 投喂",
};
const labels: Record<string, string> = {
  小屋: "住户动态",
  今日照护: "今日照护",
  小屋与设备: "小屋与设备",
};
const routes: Record<string, string> = {
  "mobile-trial":"爱宠家内测",
  overview: "工作概览",
  equipment: "设备台账",
  fleet: "小屋与设备",
  today: "今日照护",
  residents: "住户档案",
};
export function routeHash(tab: string, id?: string) {
  const key =
    Object.keys(routes).find((k) => routes[k] === tab) ??
    encodeURIComponent(tab);
  return "#" + key + (id ? "/" + encodeURIComponent(id) : "");
}
export function readHash() {
  try {
    const [key, id] = location.hash.slice(1).split("/");
    return {
      tab: Object.hasOwn(routes, key) ? routes[key] : decodeURIComponent(key),
      id: id ? decodeURIComponent(id) : undefined,
    };
  } catch {
    return { tab: "", id: undefined };
  }
}
type Props = {
  tabs: string[];
  tab: string;
  change: (tab: string, id?: string) => void;
  refresh: () => void;
  roleLabel: string;
  hasBack: boolean;
  singleRoom?: boolean;
  kits?: boolean;
};
export function WorkspaceNav({
  tabs,
  tab,
  change,
  refresh,
  roleLabel,
  hasBack,
  singleRoom,
  kits,
}: Props) {
  const [query, set] = useState("");
  const modal = useRef<HTMLDialogElement>(null);
  const quick = singleRoom
    ? ["我的房间", "饲养单元", "设备台账", ...tabs.filter(t=>t==="爱宠家内测")]
    : Object.keys(favorites).filter((t) => tabs.includes(t));
  const title = singleRoom
    ? tab === "工作概览" || tab === "小屋与设备"
      ? "我的房间"
      : tab === "设备台账" && kits
        ? "饲养单元"
        : tab
    : tab;
  const more = groups
    .map(([title, icon, items]) => ({
      title,
      icon,
      items: items.filter((t) => tabs.includes(t)),
    }))
    .filter((g) => g.items.length);
  const current = more.find((g) => g.items.includes(tab));
  const [expanded, expand] = useState(current?.title ?? "");
  useEffect(() => {
    if (current) expand(current.title);
  }, [tab]);
  const open = () => {
    if (document.querySelector("dialog[open]")) return;
    set("");
    modal.current?.showModal();
    modal.current?.querySelector("input")?.focus();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const pick = (t: string) => {
    modal.current?.close();
    if (singleRoom && t === "我的房间") return change("工作概览");
    if (singleRoom && t === "饲养单元") return change("设备台账", "kits");
    change(t);
  };
  const list = [
    { title: "常用工作", icon: "grid", items: quick },
    ...(singleRoom
      ? [
          {
            title: "其他工作",
            icon: "tools",
            items: ["今日照护"],
          },
        ]
      : []),
    ...more,
  ]
    .map((g) => ({
      ...g,
      items: g.items.filter((t) =>
        [g.title, t, aliases[t], labels[t]].join(" ").includes(query.trim()),
      ),
    }))
    .filter((g) => g.items.length);
  const selected = (t: string) => title === t;
  return (
    <>
      <nav className="gh-nav" aria-label="工作台功能">
        <div className="gh-rail-search">
          <button onClick={open}>
            <Icon name="search" size={17} />
            搜索功能
            <kbd>{/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
          </button>
        </div>
        <div className="gh-nav-caption">常用工作</div>
        {quick.map((t) => (
          <button
            key={t}
            aria-label={t}
            aria-pressed={selected(t)}
            onClick={() => pick(t)}
          >
            <Icon
              name={
                t === "我的房间"
                  ? "home"
                  : t === "饲养单元"
                    ? "leaf"
                    : favorites[t]
              }
            />
            <span>{t}</span>
          </button>
        ))}
        {!singleRoom && (
          <>
            <div className="gh-nav-caption secondary">业务管理</div>
            <div className="gh-folders">
              {more.map(({ title, icon, items }) => (
                <div key={title} className="gh-folder">
                  <button
                    aria-expanded={expanded === title}
                    aria-label={title + "分组"}
                    className={current?.title === title ? "here" : ""}
                    onClick={() => expand(expanded === title ? "" : title)}
                  >
                    <Icon name={icon} />
                    {title}
                    <Icon name="down" size={16} />
                  </button>
                  {expanded === title &&
                    items.map((t) => (
                      <button
                        key={t}
                        className="gh-sub"
                        aria-label={t}
                        aria-pressed={selected(t)}
                        onClick={() => pick(t)}
                      >
                        {labels[t] ?? t}
                      </button>
                    ))}
                </div>
              ))}
            </div>
          </>
        )}
      </nav>
      <div className="gh-title">
        <div>
          <div className="gh-trail">
            {hasBack && (
              <button onClick={() => history.back()} aria-label="返回上一页">
                <Icon name="back" size={16} />
                返回
              </button>
            )}
            {current?.title ?? "常用工作"}
            <Icon name="next" size={13} />
            {roleLabel}
          </div>
          <h1>{labels[title] ?? title}</h1>
        </div>
        <div className="gh-tools">
          <button onClick={open} aria-label="搜索工作台功能">
            <Icon name="search" size={17} />
            <span>全部功能</span>
          </button>
          <button onClick={refresh} aria-label="刷新">
            <Icon name="refresh" size={17} />
            <span>刷新</span>
          </button>
        </div>
      </div>
      <dialog
        className="gh-picker"
        ref={modal}
        aria-label="全部工作台功能"
        onClick={(e) => {
          if (e.target === e.currentTarget) modal.current?.close();
        }}
      >
        <div>
          <div className="gh-find">
            <Icon name="search" />
            <input
              type="search"
              aria-label="搜索功能"
              placeholder="找功能，如巡检、维修、采购"
              value={query}
              onChange={(e) => set(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  list.length
                )
                  pick(list[0].items[0]);
              }}
            />
            <button
              onClick={() => modal.current?.close()}
              aria-label="关闭功能菜单"
            >
              <Icon name="close" />
            </button>
          </div>
          <div className="gh-picker-list">
            {!list.length && <p>未找到匹配的功能，请换一个名称。</p>}
            {list.map((g) => (
              <div key={g.title}>
                <h2>{g.title}</h2>
                <div>
                  {g.items.map((t) => (
                    <button
                      key={t}
                      onClick={() => pick(t)}
                      aria-pressed={selected(t)}
                    >
                      {labels[t] ?? t}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </dialog>
    </>
  );
}
