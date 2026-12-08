import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Page } from "playwright-core";

// Read the existing local preview only. This check never starts a server,
// sends mail, submits a form or follows a link outside the two help pages.
const origin = "http://127.0.0.1:3000";
const demo = "welfare@growinghome.example";
const browser = await chromium.launch({ channel: "chrome", headless: true });
async function readable(page: Page, width: number) {
  const layout = await page.evaluate(async () => {
    await document.fonts.ready;
    const article = document.querySelector("main article")!;
    const visibleText = Array.from(
      article.querySelectorAll<HTMLElement>("p:not(.eyebrow),h1,h2,summary"),
    ).filter((el) => el.getClientRects().length);
    return {
      lang: document.documentElement.lang,
      text: (article as HTMLElement).innerText,
      viewport: document.documentElement.clientWidth,
      scroll: Math.max(
        document.body.scrollWidth,
        document.documentElement.scrollWidth,
      ),
      clipped: visibleText
        .filter((el) => {
          const box = el.getBoundingClientRect();
          return (
            box.left < 0 ||
            box.right > innerWidth + 1 ||
            el.scrollWidth > el.clientWidth + 1 ||
            parseFloat(getComputedStyle(el).fontSize) < 16
          );
        })
        .map((el) => el.innerText),
    };
  });
  assert.match(layout.lang, /^zh/i);
  assert.equal(layout.viewport, width);
  assert.equal(layout.scroll, width);
  assert.deepEqual(layout.clipped, []);
  assert.doesNotMatch(layout.text, /\uFFFD/);
  assert.match(layout.text, /动物福利关切/);
  assert.match(layout.text, /住户名字、发生时间/);
  assert.ok(layout.text.includes(demo));
  assert.match(layout.text, /尚未启用，无法收信/);
  assert.equal(
    await page
      .locator('a[href^="mailto:" i],a[href*="growinghome.example"]')
      .count(),
    0,
  );
  assert.equal(
    await page.getByRole("link", { name: new RegExp(demo) }).count(),
    0,
  );
}
try {
  await mkdir("docs/evidence", { recursive: true });
  for (const width of [390, 1440]) {
    const mobile = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: mobile ? 844 : 960 },
      locale: "zh-CN",
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(12000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const request = route.request();
      return new URL(request.url()).origin === origin &&
        request.method() === "GET"
        ? route.continue()
        : route.abort();
    });
    for (const [path, title] of [
      ["/help", "帮助中心"],
      ["/welfare", "动物福利和透明度"],
    ] as const) {
      const response = await page.goto(origin + path, { waitUntil: "load" });
      assert.equal(response?.status(), 200);
      await page
        .getByRole("heading", { name: title, level: 1, exact: true })
        .waitFor();
      await readable(page, width);
      if (path === "/help") {
        const cards = page.locator("article details");
        assert.equal(await cards.count(), 8);
        const answers = [
          /参与人数不会改变喂量/,
          /即使无人参与/,
          /有直接观察证据/,
          /回看已经保存/,
          /缺席不会扣分/,
          /可能在不同成长阶段出售或长期留种/,
          /买家信息/,
          /帮助与客服/,
        ];
        for (const [i, needle] of answers.entries()) {
          const answer = cards.nth(i).locator("p");
          assert.match((await answer.textContent()) ?? "", needle);
          assert.equal(await answer.isVisible(), i === 0);
        }
        if (mobile)
          await page.screenshot({
            path: "docs/evidence/help-mobile.png",
            fullPage: true,
            animations: "disabled",
          });
        for (const [i] of answers.entries()) {
          const card = cards.nth(i),
            summary = card.locator("summary"),
            answer = card.locator("p");
          if (i === 0) await summary.click();
          assert.equal(await answer.isVisible(), false);
          await summary.click();
          assert.equal(await answer.isVisible(), true);
          await readable(page, width);
          await summary.press("Enter");
          assert.equal(await answer.isVisible(), false);
        }
      } else {
        assert.match(
          await page.locator("article").innerText(),
          /即使没有人在线，设备也会按计划和安全规则工作。.*出粮并不代表动物已经吃下/,
        );
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log("Verified Chinese help and welfare pages at " + width + "px");
  }
} finally {
  await browser.close();
}
