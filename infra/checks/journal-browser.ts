import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { openWorkspace } from "./workspace-nav";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { publishDiaries } from "../../services/api/family";
const db = await database();
const env = {
  local: true,
  mediaBase: "",
  now: () => Date.parse("2026-12-09T21:00:00Z"),
  secret: "local-test",
  staffKeys: { keeper: "local-test" },
  mail: async () => {},
};
const media = await mkdtemp(join(tmpdir(), "gh-journal-"));
const app = await server(db, env, media);
await app.listen(0, "127.0.0.1");
const browser = await chromium.launch({
  headless: true,
  ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
});
try {
  await publishDiaries(db, env, env.now());
  const p = await browser.newPage({
    viewport: { width: 1280, height: 920 },
    timezoneId: "America/Chicago",
    locale: "zh-CN",
  });
  await p.goto((await app.getUrl()) + "/staff/");
  await p.getByLabel("当班角色").selectOption("keeper");
  await p.getByLabel("本地开发密码").fill("local-test");
  await p.getByRole("button", { name: "进入工作台" }).click();
  const nav = p.getByRole("navigation", { name: "工作台功能" });
  await nav.getByRole("button", { name: "今日照护", pressed: true }).waitFor();
  await openWorkspace(p, "小屋");
  await nav
    .getByRole("button", { name: "小屋", exact: true, pressed: true })
    .waitFor();
  const card = p
    .locator("section")
    .filter({ has: p.getByRole("heading", { name: "Pip" }) });
  await card.getByText("复核照护日记").click();
  await card.getByRole("button", { name: "读取已发布日记" }).click();
  const text = card.getByLabel("日记正文");
  await text.waitFor();
  assert.match(await text.inputValue(), /Pip/);
  await text.fill("今天我在小屋等伙伴们来玩。");
  await card.getByRole("button", { name: "保存复核结果" }).click();
  await card.getByText("2026-12-09 日记已更新").waitFor();
  await card.getByText("记录住户里程碑").click();
  await card.getByLabel("当地时间").fill("2026-12-09T10:00");
  await card.getByLabel("体重（克）").fill("8123");
  await card.getByRole("button", { name: "确认记录" }).click();
  await card.getByText("里程碑已记录").waitFor();
  assert.ok(
    await p.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await db.tx(async (sql) => {
    const [entry] = await sql("select * from diaries where pet='pip'");
    assert.equal(entry.body, "今天我在小屋等伙伴们来玩。");
    assert.equal(entry.reviewed_by, "keeper");
    const [record] = await sql(
      "select * from resident_milestones where pet='pip'",
    );
    assert.equal(Number(record.at_ms), Date.parse("2026-12-09T16:00:00Z"));
    assert.equal(record.grams, 8123);
    const audit = await sql("select action from audit where actor='keeper'");
    assert.ok(audit.some((e) => e.action === "editDiary"));
    assert.ok(audit.some((e) => e.action === "recordMilestone"));
  });
  if (process.env.GH_JOURNAL_EVIDENCE)
    await card.screenshot({ path: process.env.GH_JOURNAL_EVIDENCE });
  console.log(
    "At 1280px the keeper amended Pip's journal, saved a sample weight with Chicago time, and both actions were audited.",
  );
} finally {
  await browser.close();
  await app.close();
  await db.close();
  await rm(media, { recursive: true, force: true });
}
