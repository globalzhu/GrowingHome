import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { openWorkspace } from "./workspace-nav";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { nonce } from "../../services/api/base";
import { recordGrowth } from "../../services/api/growth";

const db = await database();
const now = Date.parse("2026-12-07T10:00:00Z");
const env = {
  now: () => now,
  mediaBase: "",
  local: true,
  secret: nonce(),
  staffKeys: { operations: nonce() },
  mail: async () => {},
};
const media = await mkdtemp(join(tmpdir(), "gh-achievement-"));
const app = await server(db, env, media);
await app.listen(0, "127.0.0.1");
const browser = await chromium.launch({
  headless: true,
  ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
});
try {
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,guest,created_ms) values('beta','Guest',false,$1)",
      [now],
    );
    await recordGrowth(sql, "beta", "pip", "pat", now);
  });
  const p = await browser.newPage({
    viewport: { width: 1280, height: 920 },
    locale: "zh-CN",
  });
  p.setDefaultTimeout(10000);
  await p.goto((await app.getUrl()) + "/staff/");
  await p.getByLabel("当班角色").selectOption("operations");
  await p.getByLabel("本地开发密码").fill(env.staffKeys.operations);
  await p.getByRole("button", { name: "进入工作台" }).click();
  await openWorkspace(p, "成就配置");
  const card = p
    .locator("section")
    .filter({ has: p.getByRole("heading", { name: "常来看看" }) });
  const threshold = card.getByLabel("达标天数");
  await threshold.waitFor();
  assert.equal(await threshold.inputValue(), "7");
  // The retired wish purchase badge remains historical only.
  assert.equal(await p.locator(".cards section").count(), 8);
  assert.doesNotMatch(
    await p.locator(".cards").innerText(),
    /wish_fulfilled|心愿|赞助/,
  );
  assert.equal(
    await p.locator(".cards section").first().getByLabel("发放状态").count(),
    0,
  );
  await threshold.fill("1");
  await card.getByRole("button", { name: "保存成就设置" }).click();
  await card.getByText("发放中 · 已有 1 人获得").waitFor();
  await card.getByLabel("发放状态").selectOption("no");
  await card.getByRole("button", { name: "保存成就设置" }).click();
  await card.getByText("已暂停 · 已有 1 人获得").waitFor();
  await p.getByRole("button", { name: "刷新", exact: true }).click();
  await card.getByText("已暂停 · 已有 1 人获得").waitFor();
  assert.ok(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  await db.tx(async (sql) => {
    assert.equal(
      (
        await sql(
          "select * from audit where action='updateAchievement' and actor='operations' and target='care_days'",
        )
      ).length,
      2,
    );
    assert.equal(
      (
        await sql(
          "select * from growth_badges where kind='care_days' and user_id='beta' and target_at_unlock=1",
        )
      ).length,
      1,
    );
  });
  if (process.env.GH_ACHIEVEMENT_EVIDENCE)
    await card.screenshot({ path: process.env.GH_ACHIEVEMENT_EVIDENCE });
  console.log(
    "1280px operations desk passed: 8 free achievements, changed goal, credited eligible member, paused issuance, retained badge and two audit records.",
  );
} finally {
  await browser.close();
  await app.close();
  await db.close();
  await rm(media, { recursive: true, force: true });
}
