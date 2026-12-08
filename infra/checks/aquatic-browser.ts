// Exercise the production admin bundle against a temporary database and simulated fish groups.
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
import type { AquaticSnapshot } from "../../packages/contracts/aquatic";
import { nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "gh-aquatic-"));
const work = process.cwd(),
  shots = process.env.GH_AQUATIC_SHOTS;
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
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    const session = await act(page, "staffLogin", button(page, "进入工作台"));
    csrf.set(page, session.csrf);
    await button(page, "退出").waitFor();
    await workspaceLanding(page, role);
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
        path: join(shots, "aquatic-" + name + ".png"),
        animations: "disabled",
        fullPage: true,
      });
  }
  const page = await login("admin", 1280);
  const go = async (p: Page) =>
    act(p, "aquaticDesk", await workspaceTarget(p, "水族经营"));
  const dialog = page.getByRole("dialog");
  const field = (k: string) => dialog.locator('[name="' + k + '"]');
  const row = (id: string) =>
    page.locator("article.aq-row").filter({ hasText: id.slice(0, 8) });
  const tab = (name: string) => button(page, name).click();
  const read = () =>
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === path("aquaticDesk") && r.ok(),
    );
  const created = Date.now() - 86400000;
  const batch = await direct(page, "createFarmBatch", "", 200, {
    request_id: uuid(),
    mode: "simulation",
    name: "龟档甲",
    species: "剃刀龟",
    started_ms: created,
    source: "T-batch",
  });
  const animal = await direct(page, "createFarmAnimal", batch.id, 200, {
    request_id: uuid(),
    tag: "甲壳 01",
    started_ms: created,
    source: "T-01",
  });
  let state: AquaticSnapshot = await go(page);
  assert.equal(state.tanks.length, 0);
  let serial = 0;
  async function write(
    name: string,
    inputs: Record<string, string> = {},
    scope: Page | Locator = page,
    extra?: () => Promise<void>,
  ) {
    await button(scope, name).click();
    await dialog.waitFor();
    for (const [key, value] of Object.entries(inputs)) {
      const locator = field(key);
      if (await locator.evaluate((el) => el.tagName === "SELECT"))
        await locator.selectOption(value);
      else await locator.fill(value);
    }
    if (extra) await extra();
    await field("source").fill("凭证-" + ++serial);
    const acknowledgement = dialog.getByRole("checkbox", {
      name: /已核对本次/,
    });
    if (await acknowledgement.count()) await acknowledgement.check();
    await fits(page);
    const prior = state.revision;
    const [snapshot, result] = await Promise.all([
      read(),
      act(page, "recordAquaticEvent", button(dialog, "确认" + name)),
    ]);
    state = await snapshot.json();
    assert.equal(state.revision, prior + 1);
    await dialog.waitFor({ state: "hidden" });
    await page.locator(".aq-header").waitFor();
    return result.id as string;
  }
  const switchTo = async (id: string) => {
    const tank = state.tanks.find((t) => t.id === id)!;
    const item = page
      .getByRole("group", { name: "切换缸位" })
      .getByRole("button")
      .filter({ has: page.getByText(tank.name, { exact: true }) });
    await item.click();
    assert.equal(await item.getAttribute("aria-pressed"), "true");
    await page.locator(".aq-board h2").filter({ hasText: tank.name }).waitFor();
  };
  const addTank = (name: string, stage = "adult", animal_kind = "fish") =>
    write("建缸", {
      name,
      animal_kind,
      stage,
      species: animal_kind === "fish" ? "孔雀鱼" : "剃刀龟",
    });
  const first = await addTank("清水一缸"),
    second = await addTank("清水二缸"),
    nursery = await addTank("育苗缸", "hatchling"),
    turtle = await addTank("龟缸", "hatchling", "turtle");
  await switchTo(first);
  const original = await write("外购入批", {
    name: "春季外购鱼",
    quantity: "100",
    amount: "100.00",
  });
  await write(
    "盘点",
    {
      quantity: "100",
      sample_size: "12",
      distribution: "分档 A 8 尾、B 4 尾",
      evidence: "sample-101",
      reviewed: "yes",
    },
    row(original),
  );
  await write(
    "人工评级",
    { scope: "sample", standard: "试评", assessed: "12", premium: "4" },
    row(original),
  );
  await tab("来源与评级");
  await page.getByText(/仅抽样.*4.*12/).waitFor();
  assert.doesNotMatch(await page.locator(".aquatic").innerText(), /33\.3%/);
  await tab("缸与鱼群");
  const other = await write(
    "拆群或转缸",
    { tank_id: second, quantity: "40" },
    row(original),
  );
  await write("人工评级", { standard: "V1", premium: "12" }, row(original));
  await tab("来源与评级");
  await page.getByText(/20%.*12\/60/).waitFor();
  await page.getByText(/12%.*12\/100/).waitFor();
  await tab("缸与鱼群");
  const breeders: string[] = [];
  for (const tag of ["亲鱼甲", "亲鱼乙"]) {
    const id = await write("提为个体", { tag }, row(original));
    breeders.push(id);
    await write("人工评级", { standard: "V1", premium: "1" }, row(id));
    await write("调整去向", { disposition: "breeding" }, row(id));
    assert.equal(await button(row(id), "登记成交").count(), 0);
  }
  await switchTo(second);
  await write("人工评级", { standard: "V1", premium: "0" }, row(other));
  await write("调整去向", { disposition: "for_sale" }, row(other));
  await write("登记成交", { quantity: "10", amount: "23.40" }, row(other));
  await write("登记损耗", { quantity: "1" }, row(other));
  function balances() {
    const s = state.summary;
    assert.deepEqual(
      [s.grouped, s.individuals, s.active, s.sold, s.lost, s.breeding],
      [87, 2, 89, 10, 1, 2],
    );
    assert.deepEqual(
      [
        s.group_minor,
        s.individual_minor,
        s.sold_minor,
        s.lost_minor,
        s.actual_minor,
      ],
      [8700, 200, 1000, 100, 10000],
    );
    assert.equal(s.realized_profit_minor, null);
  }
  balances();
  await tab("收支与凭证");
  await page.getByText("已实现损益", { exact: true }).waitFor();
  await capture(page, "ledger-1280");
  await tab("缸与鱼群");
  await switchTo(first);
  const split = await write(
    "拆群或转缸",
    { tank_id: second, quantity: "20" },
    row(original),
  );
  balances();
  await write(
    "分摊支出",
    { category: "labor", amount: "9.03", minutes: "17" },
    page,
    async () => {
      await dialog.getByLabel("同量持续天数（选填）").fill("1");
      await button(dialog, "选择全部").click();
    },
  );
  assert.equal(state.summary.minutes, 17);
  assert.equal(state.summary.actual_minor, 10903);
  await tab("收支与凭证");
  await write("冲正末笔");
  balances();
  await page.getByText("已冲正", { exact: true }).waitFor();
  await tab("缸与鱼群");
  await switchTo(nursery);
  await write(
    "自繁入批",
    { name: "自繁一批", quantity: "28" },
    page,
    async () => {
      for (const id of breeders)
        await field("parents")
          .and(page.locator('[value="' + id + '"]'))
          .check();
    },
  );
  assert.equal(state.summary.active, 117);
  assert.equal(state.summary.breeding, 2);
  await write("更新阶段", { stage: "juvenile" });
  await switchTo(second);
  const third = await write("外购入批", {
    name: "夏季二批",
    quantity: "10",
    amount: "16",
  });
  await write("合群", { other_id: third }, row(split));
  assert.equal(state.summary.active, 127);
  await page.getByText(/混群后只确认群体事实/).waitFor();
  await capture(page, "groups-1280");
  await switchTo(turtle);
  await write("关联龟个体", { animal_id: animal.id });
  await act(
    page,
    "farmingDesk",
    page.getByRole("button", { name: /甲壳 01.*查看档案/ }),
  );
  const shell = page.getByRole("article", { name: "甲壳 01" });
  await shell.getByText("当前定位").waitFor();
  await button(shell, "记录成长").click();
  await field("carapace").fill("55");
  for (const name of ["scale", "evidence"])
    assert.equal(
      await field(name).evaluate(
        (e: HTMLInputElement) => e.validity.valueMissing,
      ),
      true,
    );
  async function saveGrowth(note: string, source: string) {
    await field("note").fill(note);
    await field("source").fill(source);
    await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === path("farmingDesk") && r.ok(),
      ),
      act(page, "recordFarmGrowth", button(dialog, "保存记录"), animal.id),
    ]);
    await dialog.waitFor({ state: "hidden" });
    await shell.waitFor();
    const history = shell.locator("details").filter({
      has: page.locator("summary").filter({ hasText: "个体档案与记录" }),
    });
    if (!(await history.evaluate((el: HTMLDetailsElement) => el.open)))
      await history.locator("summary").click();
  }
  await field("scale").fill("100");
  await field("evidence").fill("shell-frame-001");
  await saveGrowth("首次记录", "T-SHELL-A");
  await shell.getByText(/背甲长 55 毫米/).waitFor();
  await button(shell, "更正记录").click();
  assert.equal(await field("scale").inputValue(), "100");
  assert.equal(await field("evidence").inputValue(), "shell-frame-001");
  await field("carapace").fill("56");
  await saveGrowth("按原影像复核", "T-SHELL-B");
  await shell.getByText(/背甲长 56 毫米/).waitFor();
  await shell.getByText("已更正", { exact: true }).waitFor();
  const finance = await login("finance", 1440);
  const readOnly = await go(finance);
  assert.equal(readOnly.summary.active, 127);
  assert.equal(await button(finance, "建缸").count(), 0);
  await button(finance, "来源与评级").click();
  await finance.getByText("自繁一批", { exact: true }).waitFor();
  await capture(finance, "lots-1440");
  await button(finance, "收支与凭证").click();
  assert.equal(await button(finance, "冲正末笔").count(), 0);
  await finance.getByText(/sample-101/).waitFor();
  await fits(finance);
  const real = await act(finance, "aquaticDesk", button(finance, "真实经营"));
  assert.equal(real.tanks.length, 0);
  assert.equal(real.events.length, 0);
  const keeper = await login("keeper", 1280);
  await workspaceOptions(keeper, ["水族经营"]);
  assert.deepEqual(errors, []);
  console.log(
    "Aquatic Chrome 1280/1440 passed • 100-fish conservation, quality and sampling, transfers, partial sale, losses, breeding, allocation, reversal, turtle evidence and correction, isolated read-only finance.",
  );
} finally {
  await chrome?.close();
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
