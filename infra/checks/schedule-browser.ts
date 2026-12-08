import { workspaceTarget, openWorkspace } from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type Locator,
  type Page,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import { day, nonce } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

// A fresh in-memory service and separate browser contexts keep staff sessions
// isolated. All task mutations go through the built desktop staff interface.
const root = await mkdtemp(join(tmpdir(), "gh-schedule-"));
const now = Date.parse(day(Date.now()) + "T10:30:00Z");
const db = await database();
const staffKeys = { vet: nonce(), keeper: nonce(), admin: nonce() };
const app = await server(
  db,
  {
    now: () => now,
    staffKeys,
    mediaBase: "",
    secret: nonce(),
    local: true,
    mail: async () => {
      throw new Error("Unexpected outbound email");
    },
  },
  root,
);
const errors: string[] = [];
let chrome: Browser | undefined;

try {
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const pipCard = (page: Page) =>
    page.locator("section").filter({
      has: page.getByRole("heading", { name: "Pip", level: 2, exact: true }),
    });
  const task = (page: Page, name: string) =>
    pipCard(page).filter({
      has: page.getByRole("heading", { name, level: 3, exact: true }),
    });

  async function login(role: keyof typeof staffKeys) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width: 1280, height: 920 },
      reducedMotion: "reduce",
    });
    page.on("pageerror", (err) => errors.push(err.message));
    page.setDefaultTimeout(12000);
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    await button(page, "进入工作台").click();
    await button(page, "退出").waitFor();
    if (role !== "admin")
      await page
        .getByRole("heading", { name: "今日照护", exact: true, level: 1 })
        .waitFor();
    return page;
  }

  async function fits(page: Page) {
    const [viewport, full] = await page.evaluate(async () => {
      await document.fonts.ready;
      return [window.innerWidth, document.documentElement.scrollWidth];
    });
    assert.equal(viewport, 1280);
    assert.ok(
      full <= viewport,
      "Horizontal overflow at 1280px: " + full + "px",
    );
    assert.deepEqual(await page.getByRole("alert").allTextContents(), []);
    assert.deepEqual(errors, []);
  }

  async function act(
    page: Page,
    op: keyof typeof operations,
    trigger: Locator,
    id = "",
  ) {
    const spec = operations[op];
    const path = spec.path.replace("{id}", id);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === path &&
          r.request().method() === spec.method,
      ),
      trigger.click(),
    ]);
    const value = await response.json();
    assert.equal(
      response.status(),
      200,
      op + " " + JSON.stringify(value.error),
    );
    return value;
  }

  async function checkRoom(maintenance: boolean) {
    async function read(op: "pet" | "home" | "playback", id = "") {
      const response = await fetch(
        host + operations[op].path.replace("{id}", id),
        { cache: "no-store" },
      );
      assert.equal(response.status, 200, op);
      return response.json();
    }
    const pet = await read("pet", "pip");
    const listed = (await read("home")).pets.find(
      (row: { id: string }) => row.id === "pip",
    );
    for (const state of [pet, listed]) {
      assert.equal(state.health, maintenance ? "maintenance" : "active");
      assert.equal(state.available, !maintenance);
    }
    const stream = await read("playback", pet.habitat);
    assert.equal(stream.online, !maintenance);
    assert.equal(stream.cameras.length > 0, !maintenance);
    const [stored] = await db.tx((sql) =>
      sql("select health,maintenance from pets where id='pip'"),
    );
    assert.deepEqual(stored, { health: "active", maintenance });
  }

  const vet = await login("vet");
  await openWorkspace(vet, "照护排期");
  const schedule = pipCard(vet);
  const date = schedule.getByLabel("计划日期（UTC）");
  assert.equal(await date.inputValue(), day(now));
  await fits(vet);
  async function plan(kind: "cleaning" | "checkup", name: string) {
    await schedule.getByLabel("照护项目").selectOption(kind);
    await date.fill(day(now));
    const row = await act(vet, "scheduleCare", button(schedule, "添加排期"));
    assert.equal(row.pet, "pip");
    assert.equal(row.type, kind);
    assert.equal(row.state, "scheduled");
    assert.equal(row.day, day(now));
    await button(schedule, "开始" + name).waitFor();
    return row.id as string;
  }
  const cleaningID = await plan("cleaning", "清洁维护");
  const checkupID = await plan("checkup", "称重和体检");
  assert.notEqual(cleaningID, checkupID);
  await fits(vet);
  await checkRoom(false);

  const keeper = await login("keeper");
  const cleaning = task(keeper, "清洁维护");
  const checkup = task(keeper, "称重和体检");
  await button(checkup, "开始称重和体检").waitFor();
  await fits(keeper);
  const started = await act(
    keeper,
    "startCare",
    button(cleaning, "开始清洁维护"),
    cleaningID,
  );
  assert.equal(started.state, "in_progress");
  const confirm = cleaning.getByRole("checkbox", {
    name: "已完成清洁并检查小屋",
  });
  await confirm.waitFor();
  const finishCleaning = button(cleaning, "完成清洁维护");
  assert.ok(await finishCleaning.isDisabled());
  assert.ok(await button(checkup, "开始称重和体检").isDisabled());
  await checkRoom(true);
  await confirm.check();
  await fits(keeper);
  const clean = await act(keeper, "finishCare", finishCleaning, cleaningID);
  assert.equal(clean.checked, true);
  assert.equal(clean.state, "completed");
  await cleaning.waitFor({ state: "hidden" });
  await checkRoom(false);

  await act(keeper, "startCare", button(checkup, "开始称重和体检"), checkupID);
  const grams = checkup.getByLabel("实测体重（克）");
  await grams.waitFor();
  const finishCheckup = button(checkup, "完成称重和体检");
  assert.ok(await finishCheckup.isDisabled());
  await grams.fill("12450");
  await fits(keeper);
  const weighed = await act(keeper, "finishCare", finishCheckup, checkupID);
  assert.equal(weighed.state, "completed");
  assert.equal(weighed.grams, 12450);
  assert.ok(weighed.milestone_id);
  await checkup.waitFor({ state: "hidden" });
  await checkRoom(false);
  const points = await db.tx((sql) =>
    sql(
      "select id,grams,recorded_by,at_ms::float8 from resident_milestones where pet='pip' and kind='weigh_in'",
    ),
  );
  assert.deepEqual(points, [
    {
      id: weighed.milestone_id,
      grams: 12450,
      recorded_by: "keeper",
      at_ms: now,
    },
  ]);

  await button(vet, "刷新").click();
  await schedule.getByText("已确认完成清洁。", { exact: true }).waitFor();
  await schedule
    .getByText("实测 12450 克 · 已录入成长记录", { exact: true })
    .waitFor();
  for (const title of ["清洁维护", "称重和体检"]) {
    const item = schedule
      .locator(".dispatch")
      .filter({ has: vet.getByRole("heading", { name: title, exact: true }) });
    await item.getByText("操作记录（UTC）", { exact: true }).click();
    for (const expected of ["兽医 · 排期", "饲养员 · 开始", "饲养员 · 完成"])
      await item.getByText(expected).waitFor();
  }
  await fits(vet);
  const admin = await login("admin");
  const audit = await act(
    admin,
    "audit",
    await workspaceTarget(admin, "审计记录"),
  );
  const rows = (action: string) =>
    audit.items.filter((r: any) => r.action === action);
  for (const action of ["scheduleCare", "startCare", "finishCare"]) {
    assert.equal(rows(action).length, 2, action);
    await admin.getByText(action, { exact: true }).first().waitFor();
  }
  for (const [kind, id, proof] of [
    ["cleaning", cleaningID, { checked: true }],
    ["checkup", checkupID, { grams: 12450 }],
  ] as const) {
    const planned = rows("scheduleCare").find(
      (r: any) => r.detail.kind === kind,
    );
    assert.equal(planned.actor, "vet");
    assert.deepEqual(planned.detail, { pet: "pip", kind, day: day(now) });
    for (const action of ["startCare", "finishCare"]) {
      const log = rows(action).find((r: any) => r.target === id);
      assert.equal(log.actor, "keeper");
      if (action === "finishCare") assert.deepEqual(log.detail, proof);
    }
  }
  await fits(admin);
  console.log(
    "1280px care schedule: veterinary planning, keeper handoff, maintenance and recovery, checkup milestone and staff audit passed.",
  );
} finally {
  await chrome?.close();
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
