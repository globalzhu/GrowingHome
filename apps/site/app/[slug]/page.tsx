import { welfareContact } from "../../../../packages/contracts/contact";
import { notFound } from "next/navigation";
import Link from "next/link";
import Waitlist from "./waitlist";
const pages = {
  guide: [
    "怎样关注一位住户",
    "在 App 里选择一位住户，了解它的习惯，免费关注日常。动物可能在不同成长阶段出售或长期留种，陪伴不产生所有权。离场后不再开放实时互动，你仍可查看获授权的回忆和告别记录。",
  ],
  welfare: [
    "动物福利和透明度",
    "每一餐都按养护计划安排。即使没有人在线，设备也会按计划和安全规则工作。遇到异常会交给工作人员核查。画面和设备记录分开标注，出粮并不代表动物已经吃下。",
  ],
  download: [
    "手机体验爱宠家",
    "用 iPhone 的 Safari 打开首页，轻点分享，选择「添加到主屏幕」。网页可免费体验模拟龟缸，原生 App 暂未开放下载。",
  ],
  help: [
    "帮助中心",
    "关注、互动和共同见证一餐都免费。无需购买任何东西或观看广告。",
  ],
  privacy: [
    "条款与隐私",
    "陪伴不产生所有权。动物可能在不同成长阶段出售或长期留种。经营与陪伴记录分开管理，告别页不公开买家资料。开发环境的测试邮件只进入本地收件箱。",
  ],
};
export function generateStaticParams() {
  return Object.keys(pages).map((slug) => ({ slug }));
}
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return { title: pages[slug as keyof typeof pages]?.[0] };
}
export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const p = pages[slug as keyof typeof pages];
  if (!p) notFound();
  const contact = welfareContact();
  return (
    <article>
      <p className="eyebrow">GROWINGHOME / FIELD NOTES</p>
      <h1>{p[0]}</h1>
      <p>{p[1]}</p>
      {slug === "help" && (
        <section className="questions">
          <details open><summary>怎样加入一餐？</summary><p>打开住户的小屋，在养护计划中选择尚未开始的一餐。大家共同见证同一次执行，参与人数不会改变喂量。</p></details>
          <details><summary>没有人在线会怎样？</summary><p>照护团队会提前安排餐食。即使无人参与，系统也会按计划检查设备和福利条件。设备异常时会暂停并转交工作人员。</p></details>
          <details><summary>回执能说明它吃饭了吗？</summary><p>加入只表示你参与了这次陪伴。设备确认出粮后才记为已执行。有直接观察证据才会标注确认进食，画面不清时会注明无法确认。</p></details>
          <details><summary>暂时不能加入怎么办？</summary><p>住户休养、设备异常或今日额度已用完时，可以看看小屋，或回看已经保存在相册里的片段。请不要反复尝试催促投喂。</p></details>
          <details><summary>错过打卡会怎样？</summary><p>缺席不会扣分，也不会影响动物的照护。下次来访时可以继续读日记，和亲友分享新的成长记录。</p></details>
          <details><summary>关注后，动物会一直住在这里吗？</summary><p>动物可能在不同成长阶段出售或长期留种。免费关注和陪伴不产生所有权。动物离开后会停止直播互动和实时提醒，保留你有权查看的历史相册与告别记录。</p></details>
          <details><summary>谁能看见我的资料？</summary><p>公开页面不展示小屋的具体位置或买家信息。请勿在公开留言里填写真实地址、电话、密码或验证码。</p></details>
          <details><summary>如何反馈回执或设备问题？</summary><p>在 App 的帮助与客服中提交工单，写清住户、时间以及看到的情况，工作人员可据此查看设备执行和回执记录。</p></details>
        </section>
      )}
      {(slug === "help" || slug === "welfare") && (
        <section className="questions">
          <h2>动物福利关切</h2>
          <p>
            如果你发现动物可能需要照护，请说明住户名字、发生时间和你观察到的情况。你也可以在
            App 内提交动物福利工单。
          </p>
          {contact.enabled ? (
            <a href={"mailto:" + contact.address}>{contact.address}</a>
          ) : (
            <p>
              演示邮箱 {contact.address} 尚未启用，无法收信。请使用 App
              内的工单功能进行本地测试。
            </p>
          )}
        </section>
      )}
      {slug === "download" ? (
        <Waitlist />
      ) : (
        <Link className="btn" href="/download">
          手机体验
        </Link>
      )}
    </article>
  );
}
