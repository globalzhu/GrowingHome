import { chromium } from "playwright-core";
import assert from "node:assert/strict";
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const w of [390, 1440, 320, 768]) {
    const p = await browser.newPage({
      viewport: { width: w, height: w > 800 ? 980 : 844 },
      isMobile: w < 800,
      hasTouch: true,
      locale: "zh-CN",
    });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (e) => {
      if (e.type() === "error") errors.push(e.text());
    });
    await p.goto(process.argv[2], { waitUntil: "networkidle" });
    assert.ok((await p.title()).includes("爱宠家"));
    const snap = async (name) => {
      await p.screenshot({ path: ".tools/love-" + name + w + ".png" });
      assert.ok(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
        name + w,
      );
    };
    await snap("site");
    await p.locator(".p-intro .p-quiet").tap();
    await p.waitForTimeout(500);
    await snap("app");
    await p.locator(".p-copy button").tap();
    await p.locator(".p-dialog[open] .p-go").tap();
    await p.waitForSelector("#whereLine");
    await p.waitForLoadState("networkidle");
    await snap("demo");
    assert.ok((await p.locator("#tWater").innerText()).includes("℃"));
    await p.locator(".install").tap();
    await p.locator("#installGuide button").tap();
    await p.locator("#visit").tap();
    await p.locator('[data-feed="1"]').tap();
    await p.waitForFunction(
      () => document.getElementById("feedMsg").textContent.length > 0,
    );
    await snap("meal");
    for (const name of ["turtle", "keeper", "devices", "home"]) {
      await p.locator('[data-tab="' + name + '"]').tap();
      await p.waitForSelector("#tab-" + name + ".active");
    }
    assert.deepEqual(errors, []);
    console.log(w, "OK");
    await p.close();
  }
} finally {
  await browser.close();
}
