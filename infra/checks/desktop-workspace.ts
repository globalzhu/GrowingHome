import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { server } from "../../services/api/server";
import { database } from "../../services/api/db";
import { nonce } from "../../services/api/base";

const db = await database();
const root = await mkdtemp(join(tmpdir(), "gh-desktop-"));
const password = nonce();
const singleRoom = process.env.GH_ROOM_TEST === "1";
const app = await server(
  db,
  {
    now: Date.now,
    local: true,
    singleRoom,
    staffKeys: { admin: password, keeper: password },
    secret: nonce(),
    mediaBase: "",
    mail: async () => {
      throw Error("unexpected mail");
    },
  },
  root,
);
const chrome = await chromium.launch({
  ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  headless: true,
});
const shots = process.env.GH_DESK_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
try {
  await app.listen(0, "127.0.0.1");
  const base = (await app.getUrl()) + "/staff/";
  for (const width of [1280, 1440]) {
    const p = await chrome.newPage({
      viewport: { width, height: 900 },
      locale: "zh-CN",
    });
    const issues: string[] = [];
    p.on("pageerror", (e) => issues.push(e.message));
    p.on("request", (req) => {
      if (req.method() !== "GET" && !req.url().includes("/auth/"))
        issues.push("unexpected write " + new URL(req.url()).pathname);
    });
    p.setDefaultTimeout(10000);
    const btn = (name: string) => p.getByRole("button", { name, exact: true });
    const capture = async (name: string) => {
      await p.evaluate(() => document.fonts.ready);
      const m = await p.evaluate(() => ({
        excess: document.documentElement.scrollWidth - innerWidth,
        buttons: document.querySelectorAll("nav.gh-nav>button").length,
      }));
      assert.ok(m.excess <= 1, name + " overflow " + m.excess);
      assert.ok(m.buttons <= 4);
      assert.deepEqual(issues, []);
      if (shots)
        await p.screenshot({
          path: join(shots, name + "-" + width + ".png"),
          animations: "disabled",
        });
    };
    const login = async (role: string) => {
      await p.getByLabel("当班角色").selectOption(role);
      await p.locator("input[name=password]").fill(password);
      await btn("进入工作台").click();
      await btn("退出").waitFor();
    };
    await p.goto(base);
    await login("admin");
    if (singleRoom) {
      await p.locator(".room-home").waitFor();
      assert.doesNotMatch(
        await p.locator(".room-home").innerText(),
        /场地|园区|Moss|Clover|Pip/,
      );
      assert.deepEqual(await p.locator("nav.gh-nav>button").allTextContents(), [
        "我的房间",
        "饲养单元",
        "设备台账",
      ]);
      await capture("single-room");
      await btn("饲养单元").click();
      await p.locator(".kit-desk").waitFor();
      await p.reload();
      await p.locator(".kit-desk").waitFor();
      assert.equal(p.url(), base + "#equipment/kits");
      await btn("我的房间").click();
      await p.locator(".room-home").waitFor();
      await btn("退出").click();
      await p.getByLabel("当班角色").waitFor();
      await p.reload();
      await p.getByLabel("当班角色").waitFor();
      assert.deepEqual(issues, []);
      console.log(
        width,
        "single room navigation, session restore and logout passed",
      );
      await p.close();
      continue;
    }
    await p.locator(".ov-row").first().waitFor();
    await btn("开始巡检 · Moss").waitFor();
    await p.locator(".ov-stats").getByText("20", { exact: true }).waitFor();
    await capture("overview");
    await p.getByLabel("查找现场").fill("Moss");
    assert.equal(await p.locator(".ov-row").count(), 1);
    await btn("Moss 的小屋").click();
    const room = p.locator(".room-overview");
    await room.getByRole("heading", { name: "Moss 的小屋" }).waitFor();
    await capture("room");
    await btn("小屋巡检").click();
    await btn("返回对应小屋").waitFor();
    await p.locator(".room-care-work .task-inspection").waitFor();
    assert.equal(
      await p.locator(".room-care-work .task-inspection").count(),
      1,
    );
    assert.match(await p.locator(".room-care-head").innerText(), /Moss/);
    await capture("inspection");
    await btn("查看该小屋实物").click();
    await p
      .getByText(/暂未绑定实物/)
      .first()
      .waitFor();
    await capture("unbound");
    await btn("回到现场").click();
    await room.getByRole("heading", { name: "Moss 的小屋" }).waitFor();
    await room
      .getByRole("button", { name: "关联实物", exact: true })
      .first()
      .click();
    await p.locator(".eq-setup-row").first().waitFor();
    assert.equal(await p.locator(".eq-setup-row").count(), 5);
    await btn("登记编号").first().click();
    await p.getByRole("dialog").getByLabel("型号或规格").waitFor();
    await p.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
    await btn("返回关联结果").click();
    await btn("选择已有实物").waitFor();
    await btn("选择已有实物").click();
    await btn("返回关联结果").waitFor();
    await btn("清除范围").click();
    await btn("盘点、入库与设备维护").click();
    await p.locator(".eq-index article").first().waitFor();
    assert.equal(await p.locator(".eq-index article").count(), 43);
    await capture("ledger");
    await btn("工作概览").click();
    await p.locator(".ov-stats").getByText("20", { exact: true }).waitFor();
    await p.locator(".ov-stats").getByText("待盘点计划").click();
    await p.locator(".eq-index article").first().waitFor();
    assert.equal(await p.locator(".eq-index article").count(), 20);
    await p.goBack();
    await p.locator(".ov-row").first().waitFor();
    await btn("搜索工作台功能").click();
    await p.getByLabel("搜索功能", { exact: true }).fill("维修");
    await p
      .getByRole("dialog")
      .getByRole("button", { name: "设备台账" })
      .click();
    await p.locator(".gh-inventory").waitFor();
    assert.equal(p.url(), base + "#equipment");
    await btn("退出").click();
    await login("keeper");
    await p
      .getByRole("heading", { name: "今日照护", exact: true })
      .first()
      .waitFor();
    assert.equal(await btn("设备台账").count(), 0);
    await btn("搜索工作台功能").click();
    assert.equal(await p.getByRole("dialog").getByText("设备台账").count(), 0);
    assert.deepEqual(issues, []);
    await p.close();
    console.log(
      width,
      "overview, room, inspection, scoped assets, back, search, role boundary passed",
    );
  }
} finally {
  await chrome.close();
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
