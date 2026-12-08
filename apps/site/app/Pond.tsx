"use client";
import React, { useRef, useState } from "react";

const notes = [
  {
    name: "苔苔",
    kind: "小水龟",
    src: "moss",
    title: "石头被太阳晒暖了",
    desc: "它从水里探出头，先把两只前爪搭上了石头。",
    story:
      "苔苔等了一会儿，才把整个身子挪到石头上。它伸出一条后腿，又伸出另一条，像把一把小伞慢慢撑开。水沿着背甲滴下来，在石头上留下一圈深色的印子。",
    tip: "看看它的后脚。晒背的时候，两只脚会一起伸直吗？",
  },
  {
    name: "橘子和小白",
    kind: "观赏金鱼",
    src: "gold",
    title: "两条尾巴，一片叶子",
    desc: "橘子绕过睡莲，小白从另一边迎了上来。",
    story:
      "阳光穿过水面，落在小白的尾巴上。橘子在叶子下面停了停，轻轻摆了一下尾鳍，两条鱼便一前一后钻进了水草。过了一会儿，先露头的却是小白。",
    tip: "看一看它们转弯时，身体两侧的小鳍是怎样动的。",
  },
];
function Arrow({ back = false }: { back?: boolean }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      aria-hidden="true"
      style={{ transform: back ? "rotate(180deg)" : undefined }}
    >
      <path
        d="M4 12h16m-7-7 7 7-7 7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
const scenes = [
  ["回家啦，", "陪它坐一会儿", "午后 · 一池晴光", "garden"],
  ["晒晒背，", "伸一个懒腰", "石上 · 苔苔", "moss"],
  ["跟着鱼尾，", "游过一片光", "水下 · 橘子和小白", "gold"],
];
export default function Pond({
  standalone = false,
  demo = "/pond/demo.html",
}: {
  standalone?: boolean;
  demo?: string;
}) {
  const [view, setView] = useState(0),
    [active, setActive] = useState(0),
    [menu, setMenu] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const image = (key: string) => "/pond/" + key + ".webp";
  function show(n: number) {
    setActive(n);
    setMenu(false);
    dialog.current?.showModal();
  }
  const story = notes[active];
  const brand = (
    <a className="p-logo" href="#home" onClick={() => setMenu(false)}>
      <img width="46" height="46" src={"/pond/mark.svg"} alt="" />
      爱宠家
    </a>
  );
  return (
    <div className="pond" id="home">
      <div className="p-bar">
        <div className="p-inner">
          {brand}
          <div
            id="pond-menu"
            className={"p-nav" + (menu ? " open" : "")}
            onClick={() => setMenu(false)}
          >
            <a href="#home">首页</a>
            <a href="#app">移动端</a>
            <a href="#care">陪伴指南</a>
            <a href="#about">关于我们</a>
          </div>
          <button className="p-phone" onClick={() => show(2)}>
            <svg
              viewBox="0 0 20 24"
              width="16"
              height="19"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              aria-hidden="true"
            >
              <rect x="3" y="1.6" width="14" height="21" rx="3" />
              <path d="M8 19h4" />
            </svg>
            手机安装
          </button>
          <button
            aria-label="导航菜单"
            aria-controls="pond-menu"
            aria-expanded={menu}
            className="p-menu"
            onClick={() => setMenu(!menu)}
          >
            {menu ? "×" : "☰"}
          </button>
        </div>
      </div>
      <section className="p-hero" aria-label="池边画廊" data-scene={view}>
        <img
          key={view}
          src={image(scenes[view][3])}
          alt={
            [
              "阳光下的小龟和两尾金鱼，水彩插画",
              "浅水中的小龟插画",
              "水草间的两尾金鱼插画",
            ][view]
          }
          className="p-art"
          fetchPriority="high"
        />
        <div className="p-inner p-stage">
          <div className="p-intro">
            <div className="p-tag">
              <span /> 龟与鱼的成长日记
            </div>
            <h1 aria-live="polite">
              {scenes[view][0]}
              <br />
              {scenes[view][1]}
              <em>。</em>
            </h1>
            <p>
              小龟趴在暖石头上，金鱼游到了你身旁。
              <br />
              今天辛苦了，来听听池边的故事。
            </p>
            <div className="p-actions">
              <a href={demo} className="p-go">
                体验模拟龟缸 <Arrow />
              </a>
              <a className="p-quiet" href="#app">
                了解 App <span>↓</span>
              </a>
            </div>
          </div>
          <div className="p-turn">
            <button aria-label="上一幅" onClick={() => setView((view + 2) % 3)}>
              <Arrow back />
            </button>
            <button aria-label="下一幅" onClick={() => setView((view + 1) % 3)}>
              <Arrow />
            </button>
            <span>
              0{view + 1} <i /> 03
            </span>
          </div>
          <span className="p-caption">{scenes[view][2]}　/　插画</span>
        </div>
      </section>
      <section className="p-mobile" id="app">
        <div className="p-inner p-product">
          <div className="p-copy">
            <div className="p-tag">
              <span /> 爱宠家 · 手机陪伴
            </div>
            <h2>把牵挂放进口袋</h2>
            <p>早上看看水温，午后陪它吃饭。打开手机，就能来池边坐坐。</p>
            <ul>
              <li>
                <b>看看它在哪儿</b>　跟着小龟从水里游到晒台。
              </li>
              <li>
                <b>陪它吃一餐</b>　试着喂一份，看看模拟投喂回执。
              </li>
              <li>
                <b>翻翻成长记录</b>　查看体重变化和最近的喂食记录。
              </li>
            </ul>
            <div className="p-actions">
              <button className="p-go" onClick={() => show(2)}>
                iPhone 安装指南 <Arrow />
              </button>
              <a href={demo} className="p-quiet">
                免费试用
              </a>
            </div>
            <small>现可安装网页版 · 原生 iOS 版尚未开放下载</small>
          </div>
          <div className="p-device" aria-label="手机端界面示意">
            <div>
              <img src={"/pond/mark.svg"} width="32" alt="" />
              爱宠家 <small>模拟体验</small>
            </div>
            <img src={image("moss")} alt="在浅水中探头的小龟" />
            <h3>今天也来陪我啦</h3>
            <p>小龟正在晒台上晒背</p>
            <div className="p-readings">
              <span>
                水温<b>25.9°</b>
              </span>
              <span>
                晒背时间<b>36 分钟</b>
              </span>
            </div>
            <a href={demo}>
              去陪小龟吃饭 <Arrow />
            </a>
          </div>
        </div>
      </section>
      <section className="p-inner p-notes" id="notes">
        <div className="p-title">
          <div>
            <div className="p-tag">
              <span /> 池边观察簿
            </div>
            <h2>住户手记</h2>
          </div>
          <p>两篇插画小故事，认识池边的朋友。</p>
        </div>
        <div className="p-cards">
          {notes.map((n, i) => (
            <button className="p-note" key={n.src} onClick={() => show(i)}>
              <div className="p-img">
                <img src={image(n.src)} alt={n.name} />
                <span>
                  {n.kind}　·　{n.name}
                </span>
              </div>
              <div className="p-text">
                <div>
                  <h3>{n.title}</h3>
                  <p>{n.desc}</p>
                </div>
                <b>
                  <Arrow />
                </b>
              </div>
            </button>
          ))}
        </div>
      </section>
      <section className="p-care" id="care">
        <div className="p-inner p-cols">
          <div>
            <div className="p-tag">
              <span /> 初次来访
            </div>
            <h2>陪伴指南</h2>
          </div>
          <div>
            {[
              [
                "今天可以体验什么？",
                "点击「体验模拟龟缸」，可以看模拟水温、查看照护计划，试试喂食。无需登录，刷新后体验会重置。插画和模拟状态都不代表现场直播。",
              ],
              [
                "可以每天来喂它吗？",
                "你可以随时回来看看。投喂遵循照护计划，超过当日额度就休息。即使没有人来，日常照护也会继续。",
              ],
              [
                "怎样在 iPhone 上使用？",
                "用 Safari 打开模拟龟缸，轻点分享，选择「添加到主屏幕」，再轻点「添加」。这是网页版入口，原生版仍在开发中。",
              ],
              [
                "陪伴需要付费吗？",
                "陪伴免费，不需要购买或看广告。住户可能在不同阶段离开爱宠家或留下繁育，关注和参与照护不产生所有权。",
              ],
            ].map(([q, a]) => (
              <details key={q}>
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
      <section className="p-inner p-about" id="about">
        <img src={"/pond/mark.svg"} alt="" width="60" height="60" />
        <h2>关于爱宠家</h2>
        <p>
          我们养龟，也养观赏鱼。想用细致的记录，留住一片甲纹、一截鱼尾的变化。
          <br />
          在这里，你可以随时回来，看看熟悉的小家伙。
        </p>
        <a href={demo} className="p-go">
          去看看模拟龟缸 <Arrow />
        </a>
      </section>
      <div className="p-foot">
        <div className="p-inner">
          {brand}
          <span>© 2026 爱宠家 · GrowingHome</span>
          {!standalone && (
            <>
              <a href="/stories">成长档案</a>
              <a href="/highlights">精彩瞬间</a>
              <a href="/privacy">隐私与条款</a>
            </>
          )}
          <a href={standalone ? "/hub/" : "https://petgrowing.com/hub/"}>
            共享缸登录
          </a>
          <a href="#home">回到页首 ↑</a>
        </div>
      </div>
      <dialog
        className="p-dialog"
        ref={dialog}
        aria-label={story?.name ?? "手机安装"}
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close();
        }}
      >
        <div>
          <button
            className="p-close"
            aria-label="关闭"
            onClick={() => dialog.current?.close()}
          >
            ×
          </button>
          {story ? (
            <>
              <img src={image(story.src)} alt={story.name} />
              <div className="p-read">
                <div className="p-tag">插画手记 · {story.name}</div>
                <h2>{story.title}</h2>
                <p>{story.story}</p>
                <aside>{story.tip}</aside>
                <button
                  className="p-quiet"
                  onClick={() => setActive(1 - active)}
                >
                  读另一篇 <Arrow />
                </button>
              </div>
            </>
          ) : (
            <div className="p-read p-install">
              <img src={"/pond/mark.svg"} width="62" alt="" />
              <h2>在 iPhone 上打开爱宠家</h2>
              <img
                className="p-code"
                src={"/pond/iphone.png"}
                alt="用 iPhone 相机扫码，打开爱宠家模拟龟缸"
              />
              <p className="p-scan">用 iPhone 相机扫码，在 Safari 打开。</p>
              <p>
                手机上轻点下方按钮进入模拟龟缸，在 Safari
                里点「分享」→「添加到主屏幕」→「添加」。
              </p>
              <a className="p-go" href={demo}>
                打开手机网页版 <Arrow />
              </a>
              <p>
                原生 iOS 版正在开发，暂未开放 TestFlight 或 App Store 下载。
              </p>
            </div>
          )}
        </div>
      </dialog>
    </div>
  );
}
