import {
  workspaceTarget,
  workspaceOptions,
  assertActiveRail,
} from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type Page,
  type Locator,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import { DAY, day, nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

import { Worker } from "../../services/worker/worker";
const root = await mkdtemp(join(tmpdir(), "gh-feeding-plans-"));
const db = await database(),
  staffKeys = {
    operations: nonce(),
    admin: nonce(),
    vet: nonce(),
    finance: nonce(),
    keeper: nonce(),
  };
let now = Date.parse(day(Date.now()) + "T09:15:00Z");
const env = {
  now: () => now,
  local: true,
  secret: nonce(),
  staffKeys,
  mediaBase: "",
  mail: async () => {
    throw Error("Unexpected outbound email");
  },
};
const app = await server(db, env, root);
const shots = process.env.GH_FEEDING_SHOTS;
let chrome: Browser | undefined;
const errors: string[] = [];
type Op = keyof typeof operations;

try {
  if (shots) await mkdir(shots, { recursive: true });
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();

  // Use the real planner and staff roles, an isolated local store and a fake
  // clock. No device hardware, payment provider or shared preview is used.
  const csrf = new Map<Page, string>();
  const effective = day(now + 3 * DAY);
  const guest = await fetch(host + operations.guest.path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const headers = {
    authorization: "Bearer " + (await guest.json()).access_token,
    "content-type": "application/json",
  };
  async function products(date: string) {
    const response = await fetch(
      host + operations.watchMeals.path.replace("{id}", "pip"),
      { headers },
    );
    assert.equal(response.status, 200);
    const items = (await response.json()).items;
    assert.doesNotMatch(
      JSON.stringify(items),
      /price|amount_minor|capacity|order_id/,
    );
    const eligible = items.filter((r: any) => r.can_join).map((r: any) => r.id);
    return db.tx((sql) =>
      sql(
        `select s.*,coalesce(p.preparation,'automatic') preparation from slots s left join meal_preparations p on p.slot=s.id
     where s.day=$1 and s.id=any($2::text[])`,
        [date, eligible],
      ),
    );
  }
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const dialog = (page: Page, name: string) =>
    page.getByRole("dialog", { name, exact: true });
  const view = (page: Page) => page.locator(".feeding");
  const card = (page: Page, text: string) =>
    view(page).locator("article").filter({ hasText: text });
  async function act(page: Page, op: Op, trigger: Locator, id = "") {
    const spec = operations[op];
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === spec.path.replace("{id}", id) &&
          r.request().method() === spec.method,
      ),
      trigger.click(),
    ]);
    const data = await res.json();
    assert.equal(res.status(), 200, op + " " + JSON.stringify(data.error));
    return data;
  }
  async function open(page: Page, label: string, op: Op) {
    const result = await act(page, op, await workspaceTarget(page, label));
    await view(page).waitFor();
    await assertActiveRail(page);
    return result;
  }
  async function fits(page: Page, photo: string) {
    const widths = await page.evaluate(async () => {
      await document.fonts.ready;
      return [
        window.innerWidth,
        document.documentElement.scrollWidth,
        ...[...document.querySelectorAll("dialog[open]")].map(
          (x) => x.scrollWidth - x.clientWidth,
        ),
      ];
    });
    assert.equal(widths[0], page.viewportSize()!.width);
    assert.ok(
      widths[1] <= widths[0] && widths.slice(2).every((n) => n === 0),
      photo + " overflow " + widths,
    );
    assert.deepEqual(errors, []);
    if (shots)
      await page.screenshot({
        path: join(shots, photo + ".png"),
        caret: "hide",
        animations: "disabled",
        fullPage: false,
      });
  }
  async function login(role: keyof typeof staffKeys, width = 1280) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
      acceptDownloads: true,
    });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    const auth = await act(page, "staffLogin", button(page, "进入工作台"));
    csrf.set(page, auth.csrf);
    await button(page, "退出").waitFor();
    return page;
  }
  const ops = await login("operations");
  const dry = "orchard-grain",
    wet = "orchard-wet",
    plan = "orchard-day";
  const creations = [
    [dry, "每日主粮"],
    [wet, "湿粮餐盒"],
  ];
  await open(ops, "饲料管理", "feedingDesk");
  for (const [id, name] of creations) {
    await button(view(ops), "＋ 新增饲料").click();
    const box = dialog(ops, "新增饲料");
    await box.getByLabel("适用物种").selectOption("dog");
    await box.getByLabel("饲料名称").fill(name);
    await box.getByText("自定义编号（选填）", { exact: true }).click();
    await box.getByLabel("自定义编号", { exact: true }).fill(id);
    await box.getByLabel("可供排期").check();
    assert.doesNotMatch(await box.innerText(), /价格|认领|拼单|上架|零食/);
    await act(ops, "saveFeedProduct", button(box, "创建饲料"), id);
    await box.waitFor({ state: "hidden" });
    await card(ops, id).waitFor();
  }
  await fits(ops, "feeding-products");
  await act(ops, "feedingDesk", button(view(ops), "前往养护餐表"));
  const pick = (p: Page) => view(p).getByLabel("选择住户");
  await pick(ops).selectOption("pip");
  assert.equal(await button(ops, "授权使用").count(), 0);
  await button(ops, "餐表模板").click();
  assert.equal(await button(ops, "新增餐表模板").count(), 0);
  const reject = await ops.request.post(
    host + operations.authorizeFeedProduct.path.replace("{id}", "pip"),
    {
      headers: { "X-CSRF-Token": csrf.get(ops)! },
      data: { product_id: dry, allowed: true, version: 0, request_id: uuid() },
    },
  );
  assert.equal(reject.status(), 403);
  assert.equal((await reject.json()).error.code, "FORBIDDEN");
  const vet = await login("vet");
  await open(vet, "饲料管理", "feedingDesk");
  await card(vet, dry).waitFor();
  assert.equal(await button(vet, "＋ 新增饲料").count(), 0);
  assert.equal(await button(vet, "编辑饲料").count(), 0);
  await open(vet, "养护餐表", "feedingDesk");
  await pick(vet).selectOption("clover");
  assert.equal(
    await card(vet, dry).count(),
    0,
    "A rabbit cannot be authorized for a dog meal",
  );
  await pick(vet).selectOption("pip");
  await button(vet, "餐表模板").click();
  await button(vet, "新增餐表模板").click();
  const editor = dialog(vet, "新增餐表模板");
  await editor.getByLabel("模板名称").fill("果园每日两餐");
  await editor.getByText("自定义编号（选填）").click();
  await editor.getByLabel("自定义编号", { exact: true }).fill(plan);
  await editor.getByText("自定义编号（选填）").click();
  const line = (name: string) =>
    editor.getByRole("group", { name, exact: true });
  async function meal(
    n: number,
    id: string,
    time: string,
    grams: string,
    prep: string,
  ) {
    const row = line("第 " + n + " 餐");
    await row.getByLabel("饲料").selectOption(id);
    await row.getByLabel("用餐时间（UTC）").fill(time);
    await row.getByLabel("备餐方式").selectOption(prep);
    await row.getByLabel("整餐克数").fill(grams);
  }
  await meal(1, dry, "08:00", "20", "automatic");
  await button(editor, "添加一餐").click();
  await meal(2, wet, "08:00", "25", "wet");
  await editor.getByText("每餐时间不能重复。").waitFor();
  const save = button(editor, "保存模板");
  assert.ok(await save.isDisabled());
  await line("第 2 餐").getByLabel("用餐时间（UTC）").fill("18:15");
  assert.doesNotMatch(await editor.innerText(), /价格|认领|拼单|零食/);
  await editor.getByText(/合计 45 克/).waitFor();
  await fits(vet, "feeding-editor");
  await act(vet, "saveMealTemplate", save, plan);
  const cardPlan = card(vet, plan);
  await cardPlan.waitFor();
  assert.ok(await button(cardPlan, "安排餐表").isDisabled());
  await button(vet, "饲料授权").click();
  async function grant(id: string, enable: boolean) {
    await button(card(vet, id), enable ? "授权使用" : "撤销授权").click();
    const box = dialog(vet, enable ? "授权饲料" : "撤销饲料授权"),
      submit = button(box, enable ? "确认授权" : "确认撤销");
    assert.ok(await submit.isDisabled());
    await box.getByLabel("已核对住户、饲料和影响").check();
    await act(vet, "authorizeFeedProduct", submit, "pip");
    await box.waitFor({ state: "hidden" });
    await card(vet, id)
      .getByText(enable ? "已授权" : "未授权", { exact: true })
      .waitFor();
  }
  await grant(dry, true);
  await grant(wet, true);
  await fits(vet, "feeding-grants");

  await button(vet, "餐表模板").click();
  await button(cardPlan, "安排餐表").click();
  const confirm = dialog(vet, "安排餐表");
  const date = confirm.getByLabel("生效日（UTC）");
  assert.equal(await date.inputValue(), effective);
  await date.fill(day(now + 2 * DAY));
  await confirm.getByLabel("已核对住户、时间与整餐克数").check();
  assert.ok(await button(confirm, "确认安排").isDisabled());
  await date.fill(effective);
  await confirm.getByLabel("已核对住户、时间与整餐克数").check();
  await fits(vet, "feeding-confirm");
  const previous = (await products(effective))[0];
  const joinedMeal = await fetch(
    host + operations.joinMeal.path.replace("{id}", previous.id),
    { method: "POST", headers, body: "{}" },
  );
  assert.equal(joinedMeal.status, 200);
  await act(vet, "bindMealTemplate", button(confirm, "确认安排"), "pip");
  await view(vet).getByText("待生效", { exact: true }).waitFor();
  await fits(vet, "feeding-timeline");
  const list = await products(effective);
  const first = list.find((r) => r.product_id === dry)!,
    second = list.find((r) => r.product_id === wet)!;
  assert.equal(list.length, 2);
  assert.deepEqual(
    list
      .map((r) => [
        r.amount_minor,
        r.grams,
        r.capacity,
        new Date(Number(r.due_ms)).toISOString().slice(11, 16),
        r.preparation,
      ])
      .sort((a, b) => Number(a[1]) - Number(b[1])),
    [
      [null, 20, 1, "08:00", "automatic"],
      [null, 25, 1, "18:15", "wet"],
    ],
  );
  assert.equal(
    (await db.tx((sql) => sql("select 1 from meal_witnesses"))).length,
    0,
  );
  assert.equal(
    (
      await db.tx((sql) =>
        sql("select 1 from notices where kind='meal.changed' and ref=$1", [
          previous.id,
        ]),
      )
    ).length,
    1,
  );
  assert.ok(
    (await products(day(now + DAY))).every((r) => r.product_id == null),
  );
  await act(vet, "mealPreparation", button(vet, "查看正餐安排"));
  const room = (page: Page) =>
    page
      .locator(".cards section")
      .filter({ has: page.getByRole("heading", { name: "Pip", exact: true }) });
  const kitchen = room(vet);
  await kitchen.getByLabel("用餐日期").selectOption(second.id);
  assert.equal(await kitchen.getByLabel("备餐方式").inputValue(), "wet");
  assert.ok(await kitchen.getByLabel("备餐方式").isDisabled());
  await kitchen.getByText(/整餐 25 克/).waitFor();
  await vet.evaluate(() => window.scrollTo(0, 0));
  await kitchen.scrollIntoViewIfNeeded();
  await fits(vet, "feeding-preparation");
  const legacy = (await products(day(now + DAY))).find(
    (r) => r.kind === "meal",
  )!;
  await act(vet, "mealPreparation", await workspaceTarget(vet, "正餐安排"));
  await kitchen.getByLabel("用餐日期").selectOption(legacy.id);
  await kitchen.getByLabel("备餐方式").selectOption("fresh");
  await act(vet, "planMeal", button(kitchen, "保存备餐方式"), legacy.id);
  const admin = await login("admin", 1440);
  await open(admin, "养护餐表", "feedingDesk");
  await pick(admin).selectOption("pip");
  await button(admin, "餐表模板").click();
  await card(admin, plan).waitFor();
  await fits(admin, "feeding-desktop");
  await open(vet, "养护餐表", "feedingDesk");
  await pick(vet).selectOption("pip");
  await grant(dry, false);
  assert.deepEqual(
    (await products(effective)).map((r) => r.product_id),
    [wet],
  );
  await grant(dry, true);
  assert.equal((await products(effective)).length, 2);
  assert.equal((await db.tx((sql) => sql("select 1 from orders"))).length, 0);
  const finance = await login("finance");
  await workspaceOptions(finance, ["饲料管理", "养护餐表", "正餐安排"]);
  // Use the scheduler at the actual opening of the wet meal's 30 minute
  // window. The stubbed simulator has no connection to a physical feeder.
  const worker = new Worker(
    db,
    env,
    async () => ({ status: "served", units: 1 }),
    async (job) => ({ kind: "video", media: { portrait: job + ".mp4" } }),
  );
  now = Number(second.due_ms) - 30 * 60000;
  await worker.tick();
  const keeper = await login("keeper");
  await workspaceOptions(keeper, ["饲料管理", "养护餐表"]);
  const task = keeper.locator(".task-manual").filter({ hasText: "湿粮餐盒" });
  await task.getByText(/整餐 25 克/).waitFor();
  await task.getByText(/计划于 .*18:15 UTC/).waitFor();
  await task.scrollIntoViewIfNeeded();
  await fits(keeper, "feeding-manual");
  await act(
    keeper,
    "mealPreparation",
    await workspaceTarget(keeper, "正餐安排"),
  );
  await room(keeper).getByLabel("用餐日期").selectOption(first.id);
  assert.ok(await room(keeper).getByLabel("备餐方式").isDisabled());
  const audit = await db.tx((sql) => sql("select actor,action from audit"));
  for (const action of [
    "saveFeedProduct",
    "saveMealTemplate",
    "authorizeFeedProduct",
    "bindMealTemplate",
    "planMeal",
  ])
    assert.ok(
      audit.some((r) => r.action === action),
      action,
    );
  assert.deepEqual(errors, []);
  console.log(
    "Feeding desk passed in 1280px and 1440px Chrome: unpriced feeds, veterinary permissions, multi-meal schedules, witness cancellations, manual task and legacy preparation.",
  );
} finally {
  await chrome?.close();
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
