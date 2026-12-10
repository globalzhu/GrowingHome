// Exercise the production admin bundle against a temporary database and local equipment records.
// No writes to preview data, persistent caches or staff credentials.
import {
  workspaceLanding,
  workspaceTarget,
  workspaceOptions,
} from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import {
  chromium,
  type Browser,
  type Page,
  type Locator,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import type { EquipmentSnapshot } from "../../packages/contracts/equipment";
import { nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "gh-equipment-"));
const work = process.cwd(),
  shots = process.env.GH_EQUIPMENT_SHOTS;
const staffKeys = {
  admin: nonce(),
  finance: nonce(),
  operations: nonce(),
  keeper: nonce(),
  vet: nonce(),
  support: nonce(),
};
const db = await database();
const env = {
  local: true,
  now: Date.now,
  secret: nonce(),
  staffKeys,
  mediaBase: "",

  mail: async () => {
    throw Error("Unexpected external email");
  },
};
let app: Awaited<ReturnType<typeof server>> | undefined,
  chrome: Browser | undefined;
const errors: string[] = [];
type Op = keyof typeof operations;
try {
  await build({
    configFile: false,
    root: resolve("apps/admin"),
    base: "/staff/",
    logLevel: "error",
    build: { outDir: join(root, "apps/admin/dist") },
  });
  // The API resolves its staff static folder once at startup.
  process.chdir(root);
  try {
    app = await server(db, env, root);
  } finally {
    process.chdir(work);
  }
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  if (shots) await mkdir(shots, { recursive: true });

  const path = (op: Op, id = "") =>
    operations[op].path.replace("{id}", encodeURIComponent(id));
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const csrf = new Map<Page, string>();
  async function act(
    page: Page,
    op: Op,
    trigger: Locator,
    id = "",
    expected = 200,
  ) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === path(op, id) &&
          r.request().method() === operations[op].method,
      ),
      trigger.click(),
    ]);
    const data = await response.json();
    assert.equal(
      response.status(),
      expected,
      op + " " + JSON.stringify(data.error),
    );
    if (op !== "staffLogin")
      assert.match(response.headers()["cache-control"] ?? "", /no-store/);
    return data;
  }
  async function direct(
    page: Page,
    op: Op,
    id = "",
    expected = 200,
    body?: object,
  ) {
    const r = await page.request.fetch(host + path(op, id), {
      method: operations[op].method,
      data: body,
      headers: { "x-csrf-token": csrf.get(page)! },
    });
    const data = await r.json();
    assert.equal(r.status(), expected, op + " " + JSON.stringify(data.error));
    return data;
  }

  async function login(role: keyof typeof staffKeys, width: number) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width, height: 920 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (
        [
          path("catalogueDesk"),
          path("feedingDesk"),
          path("visitDesk"),
          path("mealMessageDesk"),
        ].includes(new URL(r.url()).pathname)
      )
        errors.push("obsolete desk");
      if (!["admin", "finance"].includes(role) && r.url().endsWith("/report"))
        errors.push("unauthorized report");
    });
    await page.goto(host + "/staff/" + (role === "admin" ? "#equipment" : ""));
    if (role === "admin")
      assert.equal(await page.getByLabel("当班角色").inputValue(), "admin");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    const session = await act(page, "staffLogin", button(page, "进入工作台"));
    csrf.set(page, session.csrf);
    await button(page, "退出").waitFor();
    await workspaceLanding(
      page,
      role,
      role === "admin" ? "设备台账" : undefined,
    );
    return page;
  }
  async function fits(page: Page) {
    const sizes = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        w: innerWidth,
        doc: document.documentElement.scrollWidth,
        modal: [...document.querySelectorAll("dialog[open]")].map(
          (r) => r.scrollWidth - r.clientWidth,
        ),
      };
    });
    assert.ok(
      sizes.w === page.viewportSize()!.width &&
        sizes.doc <= sizes.w &&
        sizes.modal.every((x) => x <= 1),
      "Overflow " + JSON.stringify(sizes),
    );
    assert.deepEqual(errors, []);
  }
  async function capture(p: Page, name: string) {
    await fits(p);
    if (shots)
      await p.screenshot({
        path: join(shots, "equipment-" + name + ".png"),
        animations: "disabled",
        fullPage: true,
      });
  }
  const page = await login("admin", 1280);
  await page.getByRole("heading", { name: "设备台账", exact: true }).waitFor();
  assert.ok(page.url().endsWith("#equipment"));
  await button(page, "盘点、入库与设备维护").click();
  const detail = (p: Page, id: string) =>
    p.getByRole("article", { name: id, exact: true });
  const dialog = page.getByRole("dialog");
  const input = (name: string) => dialog.locator('[name="' + name + '"]');
  const search = (p: Page) => p.getByLabel("查找物品或资产");
  const planId = "GH-015";
  const row = detail(page, planId);
  const asset = (id: string) =>
    row.getByRole("group", { name: id, exact: true });
  const filter = (name: string) => button(page, name).click();
  const snapshot = async (p: Page) =>
    (await direct(p, "equipmentDesk")) as EquipmentSnapshot;
  const read = () =>
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === path("equipmentDesk") && r.ok(),
    );
  const date = (days = 0) =>
    new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const check = (v: unknown) =>
    assert.doesNotMatch(
      JSON.stringify(v),
      /password|private_key|secret|bind_token|gateway_key|mqtt_key|api_key/i,
    );
  let state = await snapshot(page);
  check(state);
  assert.equal(state.plans.length, 43);
  assert.equal(state.history.length, 0);
  assert.equal(state.plans.find((p) => p.id === planId)?.on_hand, null);
  assert.ok(state.summary.pending > 0 && state.summary.deferred > 0);
  await row.waitFor();
  const main = page.locator(".equipment");
  assert.equal(await main.locator('input[type="file"]').count(), 0);
  assert.doesNotMatch(await main.innerText(), /Excel|导出|导入|下载/);
  await capture(page, "start-1280");
  await filter("暂缓");
  assert.equal(await main.getByRole("article").count(), state.summary.deferred);
  assert.equal(await main.getByRole("article", { name: planId }).count(), 0);
  const deferred = detail(page, "GH-007");
  await button(deferred, "查看").click();
  assert.equal(await button(deferred, "登记下单").count(), 0);
  await filter("待盘点");
  assert.equal(await main.getByRole("article").count(), state.summary.pending);
  assert.match(await row.innerText(), /未知/);
  await filter("全部");
  await search(page).fill(planId);
  await button(row, "查看").click();
  assert.equal(await button(row, "登记下单").count(), 0);
  const current = () => state.plans.find((p) => p.id === planId)!;
  let count = 0;
  const write = async (
    label: string,
    props: Record<string, string>,
    scope: Locator = row,
    extra?: () => Promise<void>,
  ) => {
    await button(scope, label).click();
    await dialog.waitFor();
    for (const [key, value] of Object.entries(props)) {
      const l = input(key);
      if (await l.evaluate((e) => e.tagName === "SELECT"))
        await l.selectOption(value);
      else await l.fill(value);
    }
    if (extra) await extra();
    await input("reason").fill("模拟核对-" + ++count);
    const tick = dialog.getByRole("checkbox", { name: /已核对实物/ });
    if (await tick.count()) await tick.check();
    await fits(page);
    const [r, reply] = await Promise.all([
      read(),
      act(page, "equipmentChange", button(dialog, "确认" + label)),
    ]);
    state = await r.json();
    check(state);
    assert.equal(state.history.length, count);
    assert.equal(state.plans.length, 43);
    await dialog.waitFor({ state: "hidden" });
    await main.locator(".eq-index").waitFor();
    return reply.asset_ids as string[];
  };
  await write("盘点与计划", {
    planned: "3",
    on_hand: "0",
    notes: "演示验证，待核对替换件。",
  });
  assert.equal(current().gap, 3);
  assert.equal(current().on_hand, 0);
  assert.doesNotMatch(await row.innerText(), /未知/);
  await write("登记下单", {
    quantity: "3",
    reference: "PO-01",
    price: "38.60",
  });
  assert.equal(current().in_transit, 3);
  assert.equal(current().gap, 0);
  assert.equal(current().paid_minor, 0);
  assert.equal(current().on_hand, 0);
  await filter("在途");
  await row.waitFor();
  await filter("全部");
  const ids = await write(
    "登记到货",
    { quantity: "2", price: "22.35", model: "水温探头 01" },
    row,
    async () => {
      await dialog.locator("summary").filter({ hasText: "逐件填写" }).click();
      await input("serial-0").fill("SN-15-A");
      await input("serial-1").fill("SN-15-B");
      await input("model-1").fill("水温探头 02");
    },
  );
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(
    state.assets
      .filter((a) => a.plan_id === planId)
      .map((a) => a.paid_minor)
      .sort(),
    [1117, 1118],
  );
  assert.deepEqual(
    [
      current().registered,
      current().in_transit,
      current().on_hand,
      current().paid_minor,
    ],
    [2, 1, 2, 2235],
  );
  await write("取消在途余量", {});
  assert.equal(current().in_transit, 0);
  assert.equal(current().gap, 1);
  const one = asset(ids[0]),
    two = asset(ids[1]);
  const place = (p: Page) =>
    p.getByRole("combobox", { name: "安装位置", exact: true });
  const status = (p: Page) =>
    p.getByRole("combobox", { name: "资产状态", exact: true });
  await place(page).selectOption("none");
  await status(page).selectOption("received");
  await one.waitFor();
  await two.waitFor();
  await place(page).selectOption("");
  await status(page).selectOption("");
  assert.equal(await button(one, "校准验收").count(), 0);
  await write("安装与绑定", { location: "模拟区 01" }, one);
  await write("安装与绑定", { location: "模拟区 02" }, two);
  await place(page).selectOption({ label: "模拟区 01" });
  await status(page).selectOption("installed");
  await one.waitFor();
  assert.equal(await two.count(), 0);
  await place(page).selectOption("");
  await status(page).selectOption("");
  const record = () => state.assets.find((a) => a.id === ids[0])!;
  assert.equal(record().state, "installed");
  assert.equal(record().device_id, null);
  await db.tx((sql) =>
    sql(
      "update devices set online=true,readings=$1,last_seen_ms=$2 where id='pond-sensor'",
      [
        JSON.stringify({
          temperature_c: 25,
          private_key: "not-for-staff",
          secret_number: 11998833,
        }),
        Date.now(),
      ],
    ),
  );
  await write(
    "安装与绑定",
    { location: "模拟区 01", device: "pond-sensor" },
    one,
    async () => {
      assert.equal(await input("gateway").inputValue(), "gw-pond");
    },
  );
  assert.equal(record().device_id, "pond-sensor");
  assert.equal(record().online, true);
  assert.deepEqual(record().readings, { temperature_c: 25 });
  await one.locator("summary").filter({ hasText: "最近读数" }).click();
  assert.match(await one.innerText(), /温度 ℃.*25/);
  assert.doesNotMatch(await main.innerText(), /not-for-staff|11998833/);
  await write("校准验收", { due_day: date(45), reference: "CAL-1" }, one);
  assert.equal(record().state, "accepted");
  await status(page).selectOption("accepted");
  await place(page).selectOption({ label: "模拟区 02" });
  assert.equal(
    await row.count(),
    0,
    "An accepted sibling in another location must not match",
  );
  await place(page).selectOption({ label: "模拟区 01" });
  await one.waitFor();
  await status(page).selectOption("");
  await place(page).selectOption("");
  await write("维护记录", { fault: "yes", due_day: date(4) }, one);
  assert.equal(record().state, "maintenance");
  assert.equal(record().calibration_due, null);
  assert.equal(current().maintenance_due, 1);
  await filter("待维护");
  await one.waitFor();
  assert.equal(await two.count(), 0);
  await place(page).selectOption({ label: "模拟区 02" });
  await status(page).selectOption("installed");
  assert.equal(
    await row.count(),
    0,
    "Maintenance must be due on the same asset",
  );
  await place(page).selectOption({ label: "模拟区 01" });
  assert.equal(await row.count(), 0);
  await status(page).selectOption("maintenance");
  await one.waitFor();
  assert.equal(await two.count(), 0);
  assert.match(await one.innerText(), /维护中/);
  await capture(page, "maintenance-1280");
  await status(page).selectOption("");
  await place(page).selectOption("");
  await filter("全部");
  await write("校准验收", { due_day: date(60), reference: "CAL-2" }, one);
  assert.equal(current().maintenance_due, 0);
  await write("停用", {}, one);
  assert.equal(record().state, "disabled");
  await status(page).selectOption("disabled");
  await one.waitFor();
  assert.equal(await two.count(), 0);
  await status(page).selectOption("");
  await write("退役", {}, one);
  assert.equal(record().state, "retired");
  assert.equal(current().on_hand, 1);
  assert.equal(await one.getByRole("button").count(), 0);
  await write("退货退款", { price: "11.17" }, two);
  assert.equal(current().on_hand, 0);
  assert.equal(current().paid_minor, 1118);
  assert.equal(await two.getByRole("button").count(), 0);
  await row
    .locator("summary")
    .filter({ hasText: /操作记录/ })
    .click();
  assert.match(await row.innerText(), /CAL-1/);
  assert.match(await row.innerText(), /模拟核对-1/);
  await search(page).fill("GH-001");
  const hub = detail(page, "GH-001");
  await button(hub, "查看").click();
  await write("已有实物编号", { model: "本地测试机" }, hub);
  const prior = state.plans.find((p) => p.id === "GH-001")!;
  assert.equal(prior.registered, 1);
  assert.equal(prior.on_hand, 1);
  assert.equal(await button(hub, "已有实物编号").count(), 0);
  await search(page).fill("GH-007");
  await button(deferred, "查看").click();
  await write(
    "盘点与计划",
    { deferred: "", planned: "1", on_hand: "0" },
    deferred,
  );
  assert.equal(state.plans.find((p) => p.id === "GH-007")?.gap, 1);
  await write("盘点与计划", { deferred: "safety" }, deferred);
  assert.equal(state.plans.find((p) => p.id === "GH-007")?.gap, 0);
  await fits(page);
  await button(page, "返回硬件台账").click();
  await page
    .locator(".gh-inventory")
    .getByText("本地测试机", { exact: true })
    .waitFor();
  await button(page, "更新 GH-001-0001").click();
  await input("condition").selectOption("normal");
  await input("treatment").selectOption("consume");
  await input("reason").fill("隔离测试");
  await act(page, "equipmentChange", button(dialog, "确认检测与折旧"));
  await page
    .locator(".gh-inventory tbody tr")
    .filter({ hasText: "本地测试机" })
    .getByText("正常", { exact: true })
    .waitFor();
  state = await direct(page, "equipmentDesk");
  assert.equal(
    state.assets.find((a) => a.id === "GH-001-0001")?.inventory?.treatment,
    "consume",
  );
  await fits(page);
  const finance = await login("finance", 1440);
  const data = await act(
    finance,
    "equipmentDesk",
    await workspaceTarget(finance, "设备台账"),
  );
  assert.ok(finance.url().endsWith("#equipment"));
  check(data);
  assert.deepEqual(data.summary, state.summary);
  await finance.locator(".gh-inventory").waitFor();
  assert.equal(await finance.locator(".gh-inventory button").count(), 0);
  await button(finance, "盘点、入库与设备维护").click();
  await search(finance).fill("SN-15-A");
  const readOnly = detail(finance, planId);
  await button(readOnly, "查看").click();
  await readOnly.getByText(/已退役/).waitFor();
  await status(finance).selectOption("returned");
  assert.equal(
    await readOnly.count(),
    0,
    "An asset search and status must match one physical item",
  );
  await search(finance).fill(planId);
  await place(finance).selectOption({ label: "模拟区 02" });
  await readOnly.getByRole("group", { name: ids[1], exact: true }).waitFor();
  assert.equal(
    await readOnly.getByRole("group", { name: ids[0], exact: true }).count(),
    0,
  );
  await status(finance).selectOption("retired");
  assert.equal(await readOnly.count(), 0);
  await place(finance).selectOption({ label: "模拟区 01" });
  await readOnly.getByRole("group", { name: ids[0], exact: true }).waitFor();
  assert.equal(await button(readOnly, "盘点与计划").count(), 0);
  assert.equal(await button(readOnly, "登记下单").count(), 0);
  await capture(finance, "detail-1440");
  await direct(finance, "equipmentChange", "", 403, {
    ...state.history[0].data,
    request_id: uuid(),
  });
  await button(page, "饲养单元与硬件套装").click();
  await button(page, "添加容器或硬件品类").click();
  await input("name").fill("测试玻璃缸");
  await act(page, "kitCatalog", button(dialog, "确认保存"));
  await page
    .locator(".kit-desk")
    .getByText(/先为已有容器/)
    .waitFor();
  await button(page, "新建饲养单元").click();
  for (const [field, value] of Object.entries({
    name: "测试单元",
    species: "东部锦龟",
    age: "成年",
    count: "3",
    length: "40",
    width: "30",
    height: "30",
  }))
    await input(field).fill(value);
  await input("container").selectOption({ index: 1 });
  await input("purpose").selectOption("living");
  await act(page, "kitChange", button(dialog, "生成硬件套装"));
  await page
    .locator(".kit-warn")
    .getByText(/容器空间不足/)
    .waitFor();
  await capture(page, "kit-1280");
  const priorURL = page.url();
  const sessionCookie = (await page.context().cookies()).find(
    (c) => c.name === "gh_staff",
  )!;
  assert.ok(
    sessionCookie.httpOnly &&
      sessionCookie.sameSite === "Strict" &&
      sessionCookie.expires > Date.now() / 1000 + 604000,
  );
  await page.reload();
  await page
    .locator(".kit-warn")
    .getByText(/容器空间不足/)
    .waitFor();
  assert.equal(page.url(), priorURL);
  const reopened = await browser.newPage({
    storageState: await page.context().storageState(),
  });
  await reopened.goto(priorURL);
  await reopened
    .locator(".kit-warn")
    .getByText(/容器空间不足/)
    .waitFor();
  await reopened.close();
  assert.ok(page.url().endsWith("#equipment/kits"));
  await button(page, "调整套装与采购项").click();
  await input("GH-012").fill("2");
  await act(page, "kitChange", button(dialog, "确认保存"));
  await page
    .locator(".kit-card")
    .getByText("去皮电子秤 × 2", { exact: true })
    .waitFor();
  await button(page, "修改单元并重新生成").click();
  await input("purpose").selectOption("bench");
  await act(page, "kitChange", button(dialog, "生成硬件套装"));
  await button(page, "调整套装与采购项").click();
  for (const field of await dialog.locator('input[type="number"]').all()) {
    if (Number(await field.inputValue()) > 0) await field.fill("0");
  }
  for (const field of await dialog.locator("select").all()) {
    if (await field.inputValue()) await field.selectOption("");
  }
  for (const field of await dialog.getByRole("checkbox").all()) {
    if (await field.isChecked()) await field.uncheck();
  }
  await input("GH-012").fill("2");
  await act(page, "kitChange", button(dialog, "确认保存"));
  await button(page, "下发采购单").click();
  await dialog.getByRole("checkbox").check();
  await act(page, "kitChange", button(dialog, "确认保存"));
  const stockRow = page
    .locator(".kit-card .flow")
    .filter({ hasText: "去皮电子秤" });
  for (const received of [1, 2]) {
    await button(stockRow, "登记入库").click();
    await input("model").fill("测试电子秤");
    await input("qty").fill("1");
    await input("paid").fill("10.25");
    await act(page, "kitChange", button(dialog, "确认保存"));
    await stockRow
      .getByText(new RegExp("已入库 " + received + " / 2"))
      .waitFor();
    assert.ok(await button(page, "启用套装").isDisabled());
  }
  const lines = page.locator(".kit-line");
  assert.equal(await lines.count(), 3);
  for (const line of await lines.all()) {
    await button(line, "核验").click();
    await input("condition").selectOption("normal");
    await input("treatment").selectOption("linear36");
    await input("reason").fill("本机测试实物核验");
    await act(page, "equipmentChange", button(dialog, "确认检测与折旧"));
    await line.getByText("正常", { exact: true }).waitFor();
  }
  await button(page, "启用套装").click();
  await dialog.getByRole("checkbox").check();
  await act(page, "kitChange", button(dialog, "确认保存"));
  await page
    .locator(".kit-banner")
    .getByText(/已启用/)
    .waitFor();
  const kit = (await direct(page, "kitList")).items[0];
  const ledger: EquipmentSnapshot = await direct(page, "equipmentDesk");
  assert.equal(kit.phase, "active");
  assert.equal(kit.parts.length, 2);
  const applied = ledger.assets.filter((a) => a.order_id === kit.issued[0]);
  assert.equal(applied.length, 2);
  assert.ok(
    applied.every(
      (a) => a.inventory?.start_day && a.inventory.condition === "normal",
    ),
  );
  assert.equal(
    applied.reduce((n, a) => n + (a.paid_minor ?? 0), 0),
    2050,
  );
  await button(page, "暂停套装").click();
  await act(page, "kitChange", button(dialog, "确认保存"));
  await page
    .locator(".kit-banner")
    .getByText(/已暂停/)
    .waitFor();
  console.log(
    "PASS · PC revise, issue, two partial receipts, block before inspection, activate and pause with asset costs and depreciation",
  );
  await button(page, "添加容器或硬件品类").click();
  await input("name").fill("第二只玻璃缸");
  await act(page, "kitCatalog", button(dialog, "确认保存"));
  await button(page, "新建饲养单元").click();
  for (const [field, value] of Object.entries({
    name: "第二个测试单元",
    species: "孔雀鱼",
    age: "成年",
    count: "2",
    length: "100",
    width: "60",
    height: "50",
  }))
    await input(field).fill(value);
  const secondContainer = await input("container")
    .getByRole("option", { name: /第二只玻璃缸/ })
    .getAttribute("value");
  assert.ok(secondContainer);
  await input("container").selectOption(secondContainer);
  await act(page, "kitChange", button(dialog, "生成硬件套装"));
  await button(page, "测试单元").click();
  const chosen = page.getByRole("button", {
    name: "测试单元",
    exact: true,
    pressed: true,
  });
  await chosen.waitFor();
  const priorContainer = page
    .locator(".kit-line")
    .filter({ hasText: "测试玻璃缸" });
  await button(priorContainer, "核验").click();
  await input("reason").fill("复检当前选择的单元");
  await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === path("kitList") &&
        r.request().method() === "GET",
    ),
    act(page, "equipmentChange", button(dialog, "确认检测与折旧")),
  ]);
  await priorContainer.waitFor();
  await chosen.waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "第二个测试单元" })
      .getAttribute("aria-pressed"),
    "false",
  );
  console.log(
    "PASS · inspecting a device retains the selected unit with two units present",
  );
  await direct(finance, "kitList", "", 403);
  await act(page, "staffLogout", button(page, "退出"));
  await page.reload();
  await page.getByLabel("本地开发密码").waitFor();
  assert.equal(await page.locator(".kit-desk").count(), 0);

  const keeper = await login("keeper", 1280);
  await workspaceOptions(keeper, ["设备台账"]);
  await direct(keeper, "equipmentDesk", "", 403);
  assert.deepEqual(errors, []);
  console.log(
    "Equipment Chrome 1280/1440 passed • 43 native plan lines, unknown and zero, deferred, partial arrival, independent IDs, non-network assets, calibration, failure, retirement, refund, history, no file workflow and access controls.",
  );
} finally {
  await chrome?.close();
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
