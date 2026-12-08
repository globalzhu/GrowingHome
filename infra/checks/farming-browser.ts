// Exercise the production admin bundle against a temporary database and simulated gateway.
// No writes to preview data, persistent caches or staff credentials.
import {
  workspaceLanding,
  workspaceTarget,
  openWorkspace,
  workspaceOptions,
  assertActiveRail,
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
import { DAY, nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

import type { Report, Snapshot } from "../../apps/admin/src/FarmData";
import { localFleet, refreshFleet } from "../../services/worker/fleet";
const root = await mkdtemp(join(tmpdir(), "gh-farming-"));
const work = process.cwd(),
  shots = process.env.GH_FARMING_SHOTS;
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
  fleet: localFleet(resolve(".tools/py312/bin/python"), root, nonce()),
  mail: async () => {
    throw Error("Unexpected external email");
  },
};
let app: Awaited<ReturnType<typeof server>> | undefined,
  chrome: Browser | undefined;
const buyer = "private-buyer-57",
  privateValues = [buyer, ...Object.values(staffKeys)];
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
  await refreshFleet(db, env);
  const path = (op: Op, id = "") =>
    operations[op].path.replace("{id}", encodeURIComponent(id));
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const secretFree = (data: unknown) => {
    const encoded = JSON.stringify(data);
    for (const value of privateValues)
      assert.ok(!encoded.includes(value), "Unexpected private data");
  };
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
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    const session = await act(page, "staffLogin", button(page, "进入工作台"));
    csrf.set(page, session.csrf);
    await button(page, "退出").waitFor();
    await workspaceLanding(page, role);
    if (role === "admin") await openWorkspace(page, "养殖经营");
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
  async function capture(page: Page, label: string, modal?: Locator) {
    await fits(page);
    secretFree(await page.content());
    if (!modal) await assertActiveRail(page);
    if (!shots) return;
    if (modal) await modal.evaluate((el) => el.scrollTo(0, 0));
    else if (label === "stages-1280")
      await page
        .locator(".farm-gradeboard")
        .first()
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    else if (label === "replay-1280")
      await page
        .locator(".farm-replay")
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    else await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: join(shots, "farming-" + label + ".png"),
      fullPage: label === "report-1440",
      animations: "disabled",
      caret: "hide",
    });
  }
  const dialog = (page: Page, name: string) =>
    page.getByRole("dialog", { name, exact: true });
  const animal = (page: Page, tag: string) =>
    page.getByRole("article", { name: tag, exact: true });
  const waitDesk = (page: Page) =>
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === path("farmingDesk") && r.ok(),
    );
  async function submit(
    p: Page,
    op: Op,
    id = "",
    evidence = "现场观察记录",
    terminal = false,
  ) {
    const form = p.getByRole("dialog");
    await form.getByLabel("记录来源").fill(evidence);
    const read = waitDesk(p);
    const saved = await act(
      p,
      op,
      button(form, terminal ? "确认并离场" : "保存记录"),
      id,
    );
    const fresh = await read;
    assert.match(fresh.headers()["cache-control"] ?? "", /no-store/);
    await form.waitFor({ state: "hidden" });
    await p.locator(".farm-banner").waitFor();
    return saved.id as string;
  }
  const open = async (p: Page, name: string, scope: Locator | Page = p) => {
    await button(scope, name).click();
    const box = dialog(p, name);
    await box.waitFor();
    await fits(p);
    return box;
  };
  const admin = await login("admin", 1280);
  await admin.getByText("暂无模拟批次").waitFor();
  const batch = await open(admin, "新建批次");
  await batch.getByLabel("批次名称").fill("春季育成组");
  await batch.getByLabel("物种").fill("剃刀龟");
  const started = new Date(Date.now() - DAY * 90).toISOString().slice(0, 16);
  await batch.getByLabel("建档时间").fill(started);
  const batchID = await submit(admin, "createFarmBatch", "", "模拟入库单 A-17");
  const ids: string[] = [];
  for (const tag of ["甲一", "甲二", "甲三"]) {
    const f = await open(admin, "登记个体");
    await f.getByLabel("个体标记").fill(tag);
    if (tag === "甲二") await f.getByLabel("关联住户").selectOption("moss");
    await f.getByLabel("建档时间").fill(started);
    ids.push(
      await submit(admin, "createFarmAnimal", batchID, "模拟苗种凭证 " + tag),
    );
  }
  await button(admin, "真实经营").click();
  await admin.getByText("暂无真实经营批次").waitFor();
  assert.doesNotMatch(
    await admin.locator("main").innerText(),
    /春季育成组|模拟入库单/,
  );
  await button(admin, "模拟数据").click();
  await animal(admin, "甲一").waitFor();
  assert.equal(await button(animal(admin, "甲一"), "登记成交").count(), 0);
  assert.equal(await button(animal(admin, "甲一"), "阶段评级").count(), 1);
  async function growth(
    page: Page,
    index: number,
    title: string,
    note: string,
    grade?: string,
  ) {
    const f = await open(
      page,
      title,
      animal(page, ["甲一", "甲二", "甲三"][index]),
    );
    if (grade)
      await f
        .getByLabel(
          title === "阶段评级"
            ? "人工确认品级"
            : title === "更新阶段"
              ? "新成长阶段"
              : "新经营去向",
        )
        .selectOption(grade);
    if (title === "记录成长") await f.getByLabel("体重").fill("280");
    if (title === "记录观察") {
      await f.getByLabel("观测设备").selectOption("pond-sensor");
      // Simulate the normal refresh that happens while a keeper fills the form.
      await refreshFleet(db, env);
    }
    await f.getByLabel("记录说明").fill(note);
    await submit(page, "recordFarmGrowth", ids[index]);
  }
  const keeper = await login("keeper", 1280);
  const loadKeeper = waitDesk(keeper);
  await openWorkspace(keeper, "养殖经营");
  const staff = (await (await loadKeeper).json()) as Snapshot;
  assert.ok(
    staff.batches.every((b) => b.source === null) &&
      staff.animals.every((a) => a.source === null),
  );
  await animal(keeper, "甲二").waitFor();
  assert.doesNotMatch(
    await keeper.locator("main").innerText(),
    /苗种凭证|经营报表|记录成本|个体核算|登记死亡|登记成交/,
  );
  await direct(keeper, "farmingReport", batchID, 403);
  await direct(keeper, "recordFarmExit", ids[0], 403, {
    request_id: uuid(),
    kind: "loss",
    at_ms: Date.now(),
    note: "无权限",
    source: "测试",
  });
  await growth(keeper, 1, "记录观察", "巡查时核对本屋温湿度与设备上报。");
  const selected = staff.pets
    .find((p) => p.id === "moss")!
    .devices.find((d) => d.id === "pond-sensor")!;
  assert.ok(selected.observation_token);
  assert.ok(selected.last_seen_ms != null);
  const [sample] = await db.tx((sql) =>
    sql(
      `select e.observed_ms::float8,d.last_seen_ms::float8 from farm_events e
    join devices d on d.id=e.device_id where e.animal_id=$1 and e.kind='observation'`,
      [ids[1]],
    ),
  );
  assert.equal(sample.observed_ms, selected.last_seen_ms);
  assert.ok(sample.last_seen_ms > sample.observed_ms);
  await growth(keeper, 1, "记录成长", "本次称重已复核。");
  await animal(keeper, "甲二").locator("summary").click();
  await animal(keeper, "甲二")
    .getByText(/网关 gw-pond · 设备 pond-sensor/)
    .waitFor();
  assert.match(await animal(keeper, "甲二").innerText(), /温度（℃）/);
  assert.match(await animal(keeper, "甲二").innerText(), /280 克/);
  await fits(keeper);
  await act(
    keeper,
    "farmCareDesk",
    button(animal(keeper, "甲二"), "查看养护观测"),
  );
  await keeper.getByRole("heading", { name: "养护计划与执行" }).waitFor();
  assert.equal(await keeper.getByLabel("选择住户").inputValue(), "moss");
  await capture(keeper, "care-1280");
  await keeper.close();
  const vet = await login("vet", 1280);
  await openWorkspace(vet, "养殖经营");
  await growth(vet, 1, "更新阶段", "兽医已核对成年记录。", "adult");
  await growth(vet, 1, "阶段评级", "人工复核为普通品级。", "standard");
  assert.equal(await button(vet, "调整去向").count(), 0);
  assert.equal(await button(vet, "物种销售规则").count(), 1);
  await direct(vet, "farmingReport", batchID, 403);
  await vet.close();
  const first = animal(admin, "甲一"),
    second = animal(admin, "甲二");
  const suggestion = await open(admin, "阶段评级", first);
  await suggestion.getByLabel("记录性质").selectOption("ai");
  await suggestion.getByLabel("AI 建议品级").selectOption("premium");
  await suggestion.getByLabel("模型版本").fill("sample-model-v1");
  await suggestion.getByLabel("影像或材料编号").fill("frame-A01");
  await suggestion.getByLabel("记录说明").fill("人工待复核的模拟建议。");
  await submit(admin, "recordFarmGrowth", ids[0]);
  assert.match(
    await first.locator(".farm-identity").innerText(),
    /幼苗 · 本阶段未评/,
  );
  assert.match(
    await admin.locator(".farm-main-kpis").innerText(),
    /精品 \/ 已评 · 0 \/ 1/,
  );
  await growth(admin, 0, "阶段评级", "首轮人工评级。", "standard");
  await growth(admin, 0, "更新阶段", "进入幼体。", "juvenile");
  assert.match(
    await first.locator(".farm-identity").innerText(),
    /幼体 · 本阶段未评/,
  );
  await growth(admin, 0, "阶段评级", "幼体评级原始记录。", "standard");
  const beforeCorrection = Date.now();
  const records = first
    .locator("summary")
    .filter({ hasText: "个体档案与记录" });
  await records.click();
  const previous = first
    .locator(".farm-events")
    .filter({ hasText: "幼体评级原始记录。" });
  const correction = await open(admin, "更正记录", previous);
  assert.equal(await correction.getByLabel("记录性质").isDisabled(), true);
  assert.equal(await correction.getByLabel("发生时间").isEditable(), false);
  await correction.getByLabel("人工确认品级").selectOption("premium");
  await correction.getByLabel("影像或材料编号").fill("frame-A02");
  await correction.getByLabel("记录说明").fill("复核原始影像，更正错录品级。");
  await submit(admin, "recordFarmGrowth", ids[0], "复核登记 A02");
  if (!(await previous.isVisible())) await records.click();
  assert.match(await previous.innerText(), /已更正/);
  assert.match(await first.innerText(), /sample-model-v1/);
  assert.match(await first.innerText(), /frame-A02/);
  assert.equal(await first.locator("a[href^='#record-']").count(), 2);
  await records.click();
  const shared = first.locator("summary").filter({ hasText: "脱敏履历与分享" });
  const preview = await act(admin, "previewPassport", shared, ids[0]);
  assert.doesNotMatch(
    JSON.stringify(preview),
    /frame-A0|sample-model|人工复核|影像|材料编号|buyer|device_id/,
  );
  assert.ok(
    preview.preview.records.some(
      (r: { revision: boolean; grade: string }) =>
        r.revision && r.grade === "premium",
    ),
  );
  await first.getByText(/模拟履历/).waitFor();
  await shared.click();
  assert.equal(await button(first, "追溯照护记录").count(), 1);
  const restrictedPhase = await open(admin, "调整去向", first);
  assert.ok(
    await restrictedPhase.locator("option[value=for_sale]").isDisabled(),
  );
  await button(restrictedPhase, "关闭").click();
  const rule = await open(admin, "物种销售规则");
  await rule
    .getByRole("group", { name: "允许销售的阶段" })
    .getByLabel("幼体", { exact: true })
    .check();
  await rule.getByLabel("已核对适用物种").check();
  await capture(admin, "rule-1280", rule);
  await submit(admin, "saveFarmRule", "", "物种审核单 A");
  await growth(admin, 0, "调整去向", "保留在养观察。", "premium_hold");
  assert.equal(await button(first, "登记成交").count(), 0);
  await growth(admin, 0, "调整去向", "返回继续养。", "growing");
  await growth(admin, 0, "调整去向", "通过待售审核。", "for_sale");
  await growth(admin, 1, "调整去向", "保留作种，继续在养。", "breeding");
  assert.equal(await button(second, "查看种源与繁殖").count(), 1);
  const retained = await open(admin, "调整去向", second);
  assert.ok(await retained.locator("option[value=for_sale]").isDisabled());
  assert.equal(
    await retained.locator("option[value=growing]").isDisabled(),
    false,
  );
  await button(retained, "关闭").click();
  await growth(admin, 1, "调整去向", "人工解除留种。", "growing");
  await growth(admin, 1, "调整去向", "重新确认留种。", "breeding");
  async function expense(
    category: string,
    amount: string,
    budget = false,
    minutes?: string,
    disposed = false,
  ) {
    const f = await open(admin, "记录成本");
    await f.getByLabel("费用类别").selectOption(category);
    if (budget) await f.getByLabel("记账口径").selectOption("budget");
    await f.getByLabel("总金额").fill(amount);
    if (minutes) await f.getByLabel("人工总分钟").fill(minutes);
    await f.getByLabel("全选可分摊个体").check();
    if (disposed) await f.getByLabel("确认仅记新增处置费").check();
    if (category === "labor") await capture(admin, "allocation-1280", f);
    await submit(
      admin,
      "recordFarmCost",
      batchID,
      budget ? "模拟预算单" : "模拟费用单 " + category,
    );
  }
  await expense("stock", "600");
  await expense("feed", "900", true);
  await button(admin, "经营报表").click();
  await admin.getByText(/实际成本尚缺/).waitFor();
  const facts = (page: Page, label: string) =>
    page
      .locator(".farm-facts>div")
      .filter({ has: page.locator("dt", { hasText: label }) })
      .locator("dd");
  assert.equal(await facts(admin, "成交收入").innerText(), "未成交");
  assert.equal(await facts(admin, "已实现利润").innerText(), "未确认");
  assert.equal(await facts(admin, "单位成本").innerText(), "暂无法核算");
  await button(admin, "个体档案").click();
  await expense("feed", "30");
  await expense("utilities", "9");
  await expense("labor", "10.01", false, "17");
  await expense("medical", "0");
  await expense("depreciation", "6");
  await expense("loss", "0");
  await expense("operations", "3");
  const loss = await open(admin, "登记死亡", animal(admin, "甲三"));
  await loss.getByLabel("记录说明").fill("登记死亡，原投入不重复计费。");
  await loss.getByRole("checkbox").check();
  await submit(admin, "recordFarmExit", ids[2], "现场核验单", true);
  await expense("loss", "2", false, undefined, true);
  const sale = await open(admin, "登记成交", animal(admin, "甲一"));
  await sale.getByLabel("实际成交价").fill("490");
  await sale.getByLabel("买家代号").fill(buyer);
  await sale.getByLabel("记录说明").fill("已核对模拟成交资料。");
  await sale.getByRole("checkbox").check();
  await submit(admin, "recordFarmExit", ids[0], "模拟交易单 S-1", true);
  await capture(admin, "register-1280");
  await admin.getByText("分阶段精品率与统计口径").click();
  const phase = admin.locator(".farm-stage-table [data-stage=juvenile]");
  assert.match(await phase.innerText(), /100%/);
  assert.match(await phase.innerText(), /入批产出率 33.3%/);
  assert.match(await phase.innerText(), /早售 1/);
  assert.match(
    await admin.locator(".farm-stage-table [data-stage=adult]").innerText(),
    /留种 1/,
  );
  await capture(admin, "stages-1280");
  const finance = await login("finance", 1440);
  await finance.getByText("批次核算", { exact: true }).waitFor();
  await finance.getByText(/模拟数据 · 人民币/).waitFor();
  const report = (await direct(finance, "farmingReport", batchID)) as Report;
  const totals = report.summary;
  assert.deepEqual(
    [
      totals.survived,
      totals.count,
      totals.premium,
      totals.graded,
      totals.sold,
      totals.lost,
      totals.active,
    ],
    [2, 3, 1, 2, 1, 1, 1],
  );
  assert.deepEqual(
    [
      totals.actual_minor,
      totals.budget_minor,
      totals.labor_minutes,
      totals.revenue_minor,
      totals.unit_cost_minor,
      totals.break_even_minor,
    ],
    [66001, 90000, 17, 49000, 33001, 17001],
  );
  assert.deepEqual(totals.missing, []);
  assert.deepEqual(
    [
      totals.early_sold,
      totals.ungraded,
      totals.premium_yield_count,
      totals.dispositions.breeding,
      totals.dispositions.sold,
      totals.dispositions.lost,
    ],
    [1, 1, 1, 1, 1, 1],
  );
  assert.equal(totals.stages.find((t) => t.stage === "hatchling")?.graded, 1);
  assert.equal(totals.stages.find((t) => t.stage === "juvenile")?.premium, 1);
  assert.equal(totals.stages.find((t) => t.stage === "adult")?.breeding, 1);
  assert.equal(
    totals.cycle_days,
    Math.ceil((report.as_of_ms - Date.parse(started + "Z")) / DAY),
  );
  const growing = report.animals.find((a) => a.id === ids[1])!;
  assert.equal(growing.grade, "standard");
  assert.equal(growing.summary.realized_profit_minor, null);
  assert.equal(totals.unsettled_minor, growing.summary.actual_minor);
  assert.equal(
    totals.realized_profit_minor,
    49000 - (66001 - growing.summary.actual_minor),
  );
  for (const c of report.costs) {
    assert.equal(
      c.allocations.reduce((acc, a) => acc + a.amount_minor, 0),
      c.amount_minor,
    );
    if (c.category === "stock")
      assert.ok(c.allocations.every((a) => a.amount_minor === 20000));
    if (c.category === "labor")
      assert.equal(
        c.allocations.reduce((acc, a) => acc + (a.minutes ?? 0), 0),
        17,
      );
  }
  const value = (n: number) =>
    new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency: "CNY",
    }).format(n / 100);
  for (const [key, text] of Object.entries({
    成活率: "66.7%",
    精品率: "50%",
    实际人工: "17 分钟",
    实际成本: value(66001),
    保本售价: value(17001),
    成交收入: value(49000),
    预算合计: value(90000),
    已实现利润: value(totals.realized_profit_minor!),
  }))
    assert.equal(await facts(finance, key).innerText(), text);
  assert.doesNotMatch(
    await finance.locator("main").innerText(),
    /登记个体|记录成本|新建批次|登记成交/,
  );
  await capture(finance, "report-1440");
  await finance.getByText("按录入时间或评级标准回看").click();
  await finance
    .getByLabel("录入截止时间")
    .fill(new Date(beforeCorrection).toISOString().slice(0, 23));
  await finance.getByLabel("评级标准版本").fill("1");
  const historical = await act(
    finance,
    "farmingReport",
    button(finance, "回看报表"),
    batchID,
  );
  assert.equal(historical.as_of_ms, beforeCorrection);
  assert.equal(historical.summary.premium, 0);
  assert.equal(historical.summary.sold, 0);
  assert.equal(historical.summary.graded, 2);
  assert.equal(await facts(finance, "精品率").innerText(), "0%");
  assert.equal(await facts(finance, "成交收入").innerText(), "未成交");
  await act(finance, "farmingReport", button(finance, "最新报表"), batchID);
  assert.equal(await facts(finance, "精品率").innerText(), "50%");
  await finance.getByLabel("核算范围").selectOption(ids[1]);
  assert.equal(await facts(finance, "已实现利润").innerText(), "未确认");
  await finance.getByLabel("核算范围").selectOption(ids[0]);
  secretFree(await finance.content());
  await button(finance, "查看成交凭据").click();
  await dialog(finance, "成交凭据")
    .getByText(buyer, { exact: false })
    .waitFor();
  const proof = await dialog(finance, "成交凭据").innerText();
  assert.match(proof, /模拟成交/);
  assert.doesNotMatch(proof, /实际成交/);
  await button(finance, "关闭").click();
  secretFree(await finance.content());
  await direct(finance, "createFarmBatch", "", 403, {
    request_id: uuid(),
    mode: "simulation",
    started_ms: Date.now(),
    name: "拒绝",
    source: "权限测试",
    species: "龟",
  });
  await act(finance, "financeDesk", await workspaceTarget(finance, "订单"));
  await act(finance, "refundDesk", await workspaceTarget(finance, "退款审批"));
  await act(
    finance,
    "financeReconciliation",
    await workspaceTarget(finance, "财务对账"),
  );
  await finance.close();
  const restricted = await login("keeper", 1280);
  const read = waitDesk(restricted);
  await openWorkspace(restricted, "养殖经营");
  const safe = (await (await read).json()) as Snapshot;
  secretFree(safe);
  assert.equal(safe.animals[0].disposition, null);
  assert.ok(
    safe.animals.every((a) =>
      a.events.every((e) => e.kind !== "disposition" && e.disposition === null),
    ),
  );
  assert.ok(safe.batches.every((b) => b.overview === null));
  assert.deepEqual(
    safe.animals.map((a) => a.id),
    [ids[1]],
  );
  assert.doesNotMatch(
    JSON.stringify(safe),
    /模拟交易单|模拟费用单|模拟苗种凭证|模拟入库单|amount_minor|buyer/,
  );
  await restricted.close();
  for (const role of ["operations", "support"] as const) {
    const p = await login(role, 1280);
    await workspaceOptions(p, ["养殖经营"]);
    await direct(p, "farmingReport", batchID, 403);
    if (role === "operations") {
      await act(p, "companionMetrics", await workspaceTarget(p, "陪伴指标"));
      await p.getByRole("heading", { name: "共同陪伴" }).waitFor();
      await capture(p, "metrics-1280");
    }
    await p.close();
  }
  // Changing the standard must not carry over old grade counts, rewrite sales,
  // or release existing breeding stock. The earlier standard remains queryable.
  const upgrade = await open(admin, "物种销售规则");
  await upgrade.getByLabel("评级标准版本").fill("2");
  await upgrade.getByLabel("已核对适用物种").check();
  await submit(admin, "saveFarmRule", "", "评级新标准 v2");
  assert.match(
    await admin.locator(".farm-main-kpis").innerText(),
    /精品 \/ 已评 · 0 \/ 0/,
  );
  assert.match(await second.locator(".farm-identity").innerText(), /留种/);
  const updated = await act(
    admin,
    "farmingReport",
    button(admin, "经营报表"),
    batchID,
  );
  assert.deepEqual(
    [
      updated.summary.standard_version,
      updated.summary.ungraded,
      updated.summary.early_sold,
      updated.summary.revenue_minor,
    ],
    [2, 3, 1, 49000],
  );
  await admin.getByText("按录入时间或评级标准回看").click();
  await admin.getByLabel("评级标准版本").fill("1");
  const old = await act(
    admin,
    "farmingReport",
    button(admin, "回看报表"),
    batchID,
  );
  assert.deepEqual(
    [
      old.summary.premium,
      old.summary.graded,
      old.summary.dispositions.breeding,
    ],
    [1, 2, 1],
  );
  assert.equal(await facts(admin, "精品率").innerText(), "50%");
  await capture(admin, "replay-1280");
  await button(admin, "个体档案").click();
  const lineage = await act(
    admin,
    "broodDesk",
    button(second, "查看种源与繁殖"),
  );
  assert.ok(lineage.candidates.some((r: { id: string }) => r.id === ids[1]));
  assert.equal(
    await admin.getByLabel("物种", { exact: true }).inputValue(),
    "剃刀龟",
  );
  await act(admin, "audit", await workspaceTarget(admin, "审计记录"));
  secretFree(await admin.content());
  await act(admin, "staffLogout", button(admin, "退出"));
  await button(admin, "进入工作台").waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "Farming Chrome 1280/1440 passed · simulated trace, AI evidence, human correction, stage eligibility, retained breeders, early sale, as-of replay, costs, loss, individual and batch profit, historical finance and role privacy.",
  );
} finally {
  await chrome?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
