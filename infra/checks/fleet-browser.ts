import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type Locator,
  type Page,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import { nonce } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { localFleet, refreshFleet } from "../../services/worker/fleet";

// The browser, cloud store, media and Python journal are isolated from preview data.
const root = await mkdtemp(join(tmpdir(), "gh-fleet-"));
const db = await database();
const env = {
  now: Date.now,
  local: true,
  secret: nonce(),
  mediaBase: "",
  staffKeys: {
    admin: nonce(),
    operations: nonce(),
    keeper: nonce(),
    vet: nonce(),
  },
  fleet: localFleet(".tools/py312/bin/python", root, nonce()),
  mail: async () => {
    throw Error("Unexpected external email");
  },
};
const app = await server(db, env, root);
const errors: string[] = [];
let chrome: Browser | undefined;
const shots = process.env.GH_FLEET_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
type Operation = keyof typeof operations;
try {
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  await refreshFleet(db, env);
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const desk = (page: Page) => page.locator(".fleet");
  const card = (page: Page, name: string) =>
    desk(page)
      .locator("section")
      .filter({ has: page.getByRole("heading", { name, exact: true }) });
  const group = (page: Page, name: string) =>
    desk(page)
      .locator(".panel")
      .filter({ has: page.getByRole("heading", { name, exact: true }) });

  async function fits(page: Page, width = 1280, photo?: string) {
    const sizes = await page.evaluate(async () => {
      await document.fonts.ready;
      const modal = document.querySelector("dialog[open]");
      return [
        window.innerWidth,
        document.documentElement.scrollWidth,
        modal ? modal.scrollWidth - modal.clientWidth : 0,
      ];
    });
    assert.equal(sizes[0], width);
    assert.ok(sizes[1] <= width, "Document wider than viewport: " + sizes[1]);
    assert.equal(sizes[2], 0, "Dialog overflow");
    assert.deepEqual(errors, []);
    if (shots && photo)
      await page.screenshot({
        path: join(shots, photo + ".png"),
        caret: "hide",
        animations: "disabled",
        fullPage: true,
      });
  }
  async function click(
    page: Page,
    op: Operation,
    element: Locator,
    id = "",
    status = 200,
  ) {
    const { method, path } = operations[op];
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === path.replace("{id}", id) &&
          r.request().method() === method,
      ),
      element.click(),
    ]);
    const data = await response.json();
    assert.equal(
      response.status(),
      status,
      op + " " + JSON.stringify(data.error),
    );
    return data;
  }
  async function login(role: keyof typeof env.staffKeys, width = 1280) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width, height: 920 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(env.staffKeys[role]);
    const result = await click(page, "staffLogin", button(page, "进入工作台"));
    const nav = page.locator("nav.gh-nav");
    if (role !== "operations") await button(nav, "小屋与设备").click();
    await card(page, "Moss 的小屋").waitFor();
    const quick = button(nav, "小屋与设备");
    assert.equal(await quick.getAttribute("aria-pressed"), "true");
    assert.equal(
      await nav.evaluate((n) => getComputedStyle(n).position),
      "fixed",
    );
    const rail = await nav.boundingBox();
    assert.ok(rail && rail.width === 222 && rail.x === 0);
    const content = await desk(page).boundingBox();
    assert.ok(
      content &&
        content.x > rail.width &&
        content.width >= 975 &&
        content.width <= 1150,
    );
    for (const item of await nav.locator(":scope > button").all()) {
      const b = await item.boundingBox();
      assert.ok(
        b &&
          b.x >= 0 &&
          b.x + b.width <= rail.width &&
          b.y >= rail.y &&
          b.y + b.height < 920,
      );
    }
    assert.ok(await button(nav, "小屋与设备").isVisible());
    assert.equal(
      await button(nav, "今日照护").isVisible(),
      role !== "operations",
    );
    assert.equal(await button(nav, "设备台账").isVisible(), role === "admin");
    return { page, csrf: result.csrf as string };
  }
  const { page: admin, csrf } = await login("admin");
  const home = desk(admin);
  const modal = admin.getByRole("dialog");
  const field = (name: string) => modal.getByLabel(name, { exact: true });
  const editButton = (name: string) => button(home, "编辑" + name);
  const newEntry = async (locator: Locator, id: string, name: string) => {
    await locator.click();
    await field("编号").fill(id);
    await field("名称").fill(name);
  };
  const save = async (op: Operation = "saveFleet", id = "") => {
    await fits(admin);
    await click(admin, op, button(modal, "保存"), id);
    await modal.waitFor({ state: "hidden" });
    await home.getByRole("status").first().waitFor();
  };
  const remove = async (name: string) => {
    const drop = button(home, "删除" + name);
    await drop.click();
    await click(admin, "removeFleet", button(modal, "确认删除"));
    await drop.waitFor({ state: "hidden" });
  };
  async function inject(fault: "leak" | "none") {
    const spec = operations.faults;
    const res = await admin.request.fetch(
      host + spec.path.replace("{id}", "moss"),
      {
        method: spec.method,
        headers: { "x-csrf-token": csrf },
        data: { fault },
      },
    );
    assert.equal(res.status(), 200);
    await refreshFleet(db, env);
  }
  async function publicState(maintenance: boolean) {
    const res = await fetch(host + operations.pet.path.replace("{id}", "moss"));
    assert.equal(res.status, 200);
    const pet = await res.json();
    assert.equal(pet.health, maintenance ? "maintenance" : "active");
    assert.equal(pet.available, !maintenance);
    const stream = await fetch(
      host + operations.playback.path.replace("{id}", pet.habitat),
    );
    assert.equal((await stream.json()).online, !maintenance);
  }
  const moss = card(admin, "Moss 的小屋");
  assert.ok(await moss.getByText("健康分", { exact: true }).isHidden());
  await moss.getByText("环境传感器", { exact: true }).waitFor();
  await moss.getByText("模拟", { exact: false }).first().waitFor();
  await button(moss, "小屋巡检").waitFor();
  await button(moss, "住户档案").waitFor();
  await fits(admin, 1280, "fleet-overview");
  await moss.getByText("近 24 小时历史指标").click();
  await moss.getByText("健康分", { exact: true }).waitFor();
  await moss.getByText("设备在线率", { exact: true }).waitFor();
  assert.ok(Number(await moss.locator(".dial strong").innerText()) > 0);
  await moss.getByText("近 24 小时历史指标").click();
  // Navigation keeps the selected resident or equipment identity across desks.
  async function checkDestination(
    trigger: Locator,
    hash: string,
    heading: string,
  ) {
    await trigger.click();
    await admin.waitForURL((url) => decodeURIComponent(url.hash) === hash);
    await admin
      .getByRole("heading", { level: 1, name: heading, exact: true })
      .waitFor();
    await button(admin, "返回上一页").click();
    await moss.waitFor();
  }
  await checkDestination(button(moss, "小屋巡检"), "#today/moss", "今日照护");
  await checkDestination(
    button(moss, "住户档案"),
    "#residents/moss",
    "住户档案",
  );
  await checkDestination(
    moss.locator(".service-row .ledger-link"),
    "#equipment/habitat:pond",
    "设备台账",
  );
  await checkDestination(
    moss
      .locator(".equipment-line")
      .filter({ hasText: "pond-sensor" })
      .locator(".ledger-link"),
    "#equipment/device:pond-sensor",
    "设备台账",
  );
  await admin.evaluate(() => {
    location.hash = "fleet/device:pond-sensor";
  });
  await home
    .locator(".device-panel.is-target")
    .filter({ hasText: "环境传感器" })
    .waitFor();
  await admin.evaluate(() => {
    location.hash = "fleet/pet:missing-id";
  });
  await home.getByRole("alert").filter({ hasText: "未找到该住户" }).waitFor();
  await admin.evaluate(() => {
    location.hash = "fleet/pet:moss";
  });
  await moss.waitFor();
  await home.locator(".room-overview[data-fleet-target]").waitFor();
  await home.getByLabel("筛选园区").selectOption("wetland");
  assert.equal(await card(admin, "Pip 的小屋").count(), 0);
  await button(moss, "设置告警规则").click();
  await field("离线判定时间（秒）").fill("52");
  await field("料仓低余量阈值（%）").fill("25");
  await save("fleetRules", "pond");
  await button(moss, "设置告警规则").click();
  assert.equal(await field("离线判定时间（秒）").inputValue(), "52");
  assert.equal(await field("料仓低余量阈值（%）").inputValue(), "25");
  await button(modal, "取消").click();

  // Exercise each editor via its parent. Renaming preserves IDs and foreign keys.
  await button(home, "场地").click();
  await newEntry(button(home, "新增场地"), "hill-site", "山间基地");
  await field("所在地区").fill("华东");
  await field("时区").fill("Asia/Shanghai");
  await save();
  const site = card(admin, "山间基地");
  await newEntry(button(site, "新增园区"), "hill-zone", "林间园区");
  await field("物种分组").fill("林栖");
  await save();
  await newEntry(button(site, "＋ 新增小屋"), "hill-room", "树梢屋");
  await field("小屋类型").fill("林间小屋");
  await save();
  await editButton("树梢屋").click();
  await field("名称").fill("松果小屋");
  await save();
  await site.getByText("松果小屋", { exact: true }).waitFor();
  await fits(admin, 1280, "fleet-sites");
  await button(site, "删除山间基地").click();
  await click(admin, "removeFleet", button(modal, "确认删除"), "", 409);
  await modal
    .getByRole("alert")
    .filter({ hasText: /关联|仍在使用/ })
    .waitFor();
  await button(modal, "取消").click();
  await button(site, "查看设备").click();
  await newEntry(button(home, "新增网关"), "hill-hub", "松果网关");
  await save();
  await newEntry(button(home, "注册设备"), "hill-bin", "松果料仓");
  await modal
    .getByRole("combobox", { name: "设备类型" })
    .selectOption("feeder");
  await modal.getByRole("checkbox", { name: "主粮投放" }).uncheck();
  await modal.getByRole("checkbox", { name: "零食投放" }).uncheck();
  const hopper = modal.getByRole("checkbox", { name: "料仓读数" });
  await hopper.uncheck();
  assert.ok(await button(modal, "保存").isDisabled());
  await hopper.check();
  await fits(admin, 1280, "fleet-register");
  await save();
  await group(admin, "松果料仓")
    .getByText("料仓读数", { exact: true })
    .waitFor();
  await newEntry(button(home, "注册设备"), "hill-camera", "松果摄像头");
  await modal
    .getByRole("combobox", { name: "设备类型" })
    .selectOption("camera");
  await save();
  await newEntry(button(home, "新增机位"), "hill-wide", "树屋全景");
  await modal
    .getByRole("combobox", { name: "模拟画面来源" })
    .selectOption("wide");
  await save();
  await newEntry(button(home, "新增机位"), "hill-near", "进食近景");
  await modal
    .getByRole("combobox", { name: "模拟画面来源" })
    .selectOption("feeder");
  await field("设为默认机位").check();
  await save();
  const camera = group(admin, "松果摄像头");
  await camera
    .locator(".group")
    .filter({ hasText: "进食近景" })
    .getByText("默认", { exact: true })
    .waitFor();
  assert.equal(await camera.getByText("默认", { exact: true }).count(), 1);
  await refreshFleet(db, env);
  await click(admin, "fleetDesk", button(admin, "刷新"));
  await card(admin, "松果网关")
    .getByText("配置已同步", { exact: true })
    .waitFor();
  await fits(admin, 1280, "fleet-streams");
  await remove("进食近景");
  await camera.getByText("默认", { exact: true }).waitFor();
  await remove("树屋全景");
  await remove("松果摄像头");
  await remove("松果料仓");
  await remove("松果网关");
  await button(home, "场地").click();
  await remove("松果小屋");
  await remove("林间园区");
  await remove("山间基地");

  // Operator can inspect readings and hold a room, without changing inventory.
  const { page: operator } = await login("operations");
  const operatorRoom = card(operator, "Moss 的小屋");
  assert.equal(await button(operatorRoom, "设置告警规则").count(), 0);
  assert.equal(await button(operatorRoom, "小屋巡检").count(), 0);
  assert.equal(await operatorRoom.locator(".ledger-link").count(), 0);
  await button(operatorRoom, "住户档案").waitFor();
  await button(operatorRoom, "查看设备").click();
  const opView = desk(operator);
  assert.equal(await button(opView, "注册设备").count(), 0);
  const sensor = group(operator, "环境传感器");
  const read = await click(
    operator,
    "fleetProbe",
    button(sensor, "只读测试 · 环境读数"),
    "pond-sensor",
  );
  assert.equal(read.status, "ok");
  assert.equal(read.result.temperature_c, 25);
  await sensor.getByText(/测试结果.*25 ℃/).waitFor();
  await sensor.getByText(/最近指令/).click();
  await sensor.getByText("编号 " + read.id, { exact: true }).waitFor();
  const bin = group(operator, "喂食器");
  const level = await click(
    operator,
    "fleetProbe",
    button(bin, "只读测试 · 料仓读数"),
    "pond-feeder",
  );
  assert.equal(level.status, "ok");
  assert.equal(level.result.remaining_g, 1000);
  assert.equal(
    await opView.getByRole("button", { name: /只读测试/ }).count(),
    2,
  );
  await fits(operator, 1280, "fleet-devices");
  await button(opView, "小屋").click();
  await click(
    operator,
    "fleetMaintenance",
    button(operatorRoom, "暂停小屋服务"),
    "pond",
  );
  await operatorRoom.getByText("已手动暂停", { exact: true }).waitFor();
  await publicState(true);
  await refreshFleet(db, env);
  await click(operator, "fleetDesk", button(opView, "更新状态"));
  await click(
    operator,
    "fleetMaintenance",
    button(operatorRoom, "解除手动暂停"),
    "pond",
  );
  await operatorRoom.getByText("未手动暂停", { exact: true }).waitFor();
  await publicState(false);

  await inject("leak");
  const { page: keeper } = await login("keeper");
  const keeperDesk = desk(keeper);
  assert.equal(await button(keeperDesk, "暂停小屋服务").count(), 0);
  await button(card(keeper, "Moss 的小屋"), "查看设备").click();
  assert.equal(
    await keeperDesk.getByRole("button", { name: /只读测试/ }).count(),
    0,
  );
  await button(keeperDesk, "告警").click();
  const alarm = card(keeper, "环境异常").filter({ hasText: "Moss 的小屋" });
  await alarm.getByText("紧急", { exact: true }).waitFor();
  await alarm.getByText("已模拟发送值班提醒", { exact: true }).waitFor();
  await fits(keeper, 1280, "fleet-alerts");
  const [alert] = await db.tx((sql) =>
    sql(
      "select id from fleet_alerts where habitat_id='pond' and kind='environment_fault' and closed_ms is null",
    ),
  );
  await click(keeper, "ackFleetAlert", button(alarm, "确认告警"), alert.id);
  await alarm.getByText("已确认，待恢复", { exact: true }).waitFor();
  await inject("none");
  await click(keeper, "fleetDesk", button(keeperDesk, "更新状态"));
  await alarm.waitFor({ state: "hidden" });
  await button(keeperDesk, "已恢复").click();
  await alarm.waitFor();
  assert.equal(await button(alarm, "确认告警").count(), 0);

  const { page: desktop } = await login("vet", 1440);
  await fits(desktop, 1440, "fleet-desktop");
  assert.equal(await button(desk(desktop), "暂停小屋服务").count(), 0);
  const nav = admin.locator("nav.gh-nav");
  await button(nav, "系统管理分组").click();
  const audit = await click(admin, "audit", button(nav, "审计记录"));
  for (const [action, actor, count] of [
    ["saveFleet", "admin", 9],
    ["removeFleet", "admin", 8],
    ["fleetRules", "admin", 1],
    ["fleetProbe", "operations", 2],
    ["fleetMaintenance", "operations", 2],
    ["ackFleetAlert", "keeper", 1],
  ] as const) {
    assert.equal(
      audit.items.filter(
        (item: any) => item.action === action && item.actor === actor,
      ).length,
      count,
      action,
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    "1280px and 1440px Chrome fleet workspace passed: topology, capabilities, cameras, signed Python probes, holds, alert rules, acknowledgement, recovery, permissions and audit.",
  );
} finally {
  await chrome?.close();
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
