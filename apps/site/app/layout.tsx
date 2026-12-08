import type { Metadata } from "next";
import "./style.css";
import Link from "next/link";
export const metadata: Metadata = {
  icons: { icon: "/pond/mark.svg", apple: "/pond/apple.png" },
  title: {
    default: "爱宠家 · 龟与鱼的成长日记",
    template: "%s · 爱宠家",
  },
  description: "读池边的插画手记，免费体验模拟龟缸。",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <header>
          <Link aria-label="爱宠家 首页" className="brand" href="/">
            <img alt="" src="/pond/mark.svg" width="38" height="38" /> 爱宠家
          </Link>
          <nav>
            <Link href="/stories">住户故事</Link>
            <Link href="/welfare">动物福利</Link>
            <Link className="mini" href="/download">
              手机体验
            </Link>
          </nav>
        </header>
        <main>{children}</main>
        <footer>
          <span>爱宠家 · 龟与鱼的成长日记</span>
          <div>
            <Link href="/help">帮助中心</Link>
            <Link href="/privacy">隐私与条款</Link>
          </div>
        </footer>
      </body>
    </html>
  );
}
