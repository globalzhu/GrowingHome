import { workspaceTarget, openWorkspace } from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type Locator,
  type Page,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import { database } from "../../services/api/db";
import { day, nonce } from "../../services/api/base";
import { server } from "../../services/api/server";
import { carePhoto } from "../../tests/care-photo-fixture";
import { child } from "../../services/worker/gateway";

// Run against built staff assets with a disposable in-memory PGlite service.
// Every state change is made through the corresponding desktop staff page.
const root = await mkdtemp(join(tmpdir(), "gh-care-"));
const now = Date.parse(day(Date.now()) + "T10:30:00Z");
const db = await database();
const staffKeys = { keeper: nonce(), vet: nonce(), admin: nonce() };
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
const note = "模拟上报：Pip 今天的活动和平时不同，已附上小屋留影，请复核。";
const resolution = "已复核当班记录，安排下一班继续观察 Pip 的活动情况。";
const errors: string[] = [];
let chrome: Browser | undefined;
try {
  await mkdir("docs/evidence", { recursive: true });
  const demoPhoto = (
    await child(
      ".tools/py312/bin/python",
      [
        "-c",
        "from media import frame; import base64,io; data=io.BytesIO(); frame('pip',21).save(data,format='PNG'); print(base64.b64encode(data.getvalue()).decode())",
      ],
      "",
      { ...process.env, GH_MEDIA_DIR: root, PYTHONPATH: "services/worker" },
      30000,
    )
  ).trim();
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (target: Page | Locator, name: string) =>
    target.getByRole("button", { name, exact: true });
  const card = (page: Page, name: string | RegExp) =>
    page.locator("section").filter({
      has: page.getByRole("heading", {
        name,
        exact: typeof name === "string",
        level: 2,
      }),
    });
  async function login(role: keyof typeof staffKeys) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width: 1280, height: 920 },
      reducedMotion: "reduce",
    });
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(12000);
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    await button(page, "进入工作台").click();
    await button(page, "退出").waitFor();
    if (role !== "admin") {
      await page
        .getByRole("heading", { level: 1, name: "今日照护", exact: true })
        .waitFor();
    }
    return page;
  }
  async function act(
    page: Page,
    op: keyof typeof operations,
    trigger: Locator,
    id = "",
  ) {
    const spec = operations[op];
    const path = spec.path.replace("{id}", id);
    const [r] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === path &&
          r.request().method() === spec.method,
      ),
      trigger.click(),
    ]);
    const value = await r.json();
    assert.equal(r.status(), 200, op + ": " + JSON.stringify(value.error));
    return value;
  }
  async function proof(section: Locator, source = carePhoto) {
    await section.getByLabel("现场照片", { exact: true }).setInputFiles({
      name: "inspection.png",
      mimeType: "image/png",
      buffer: Buffer.from(source, "base64"),
    });
    await section
      .getByAltText("待提交的现场照片")
      .evaluate(async (image: HTMLImageElement) => image.decode());
  }
  async function fits(page: Page) {
    const [viewport, full] = await page.evaluate(() => [
      window.innerWidth,
      document.documentElement.scrollWidth,
    ]);
    assert.equal(viewport, 1280, "Unexpected desktop viewport width");
    assert.ok(
      full <= viewport,
      "Horizontal overflow: " + full + "px on a " + viewport + "px viewport",
    );
    assert.deepEqual(errors, []);
  }
  async function capture(page: Page, name: string) {
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    await fits(page);
    await page.screenshot({
      path: "docs/evidence/" + name + ".png",
      fullPage: true,
      animations: "disabled",
      caret: "hide",
    });
  }

  const keeper = await login("keeper");
  const inspection = card(keeper, "Pip · 上午巡检");
  await inspection.getByText("开始巡检", { exact: true }).click();
  const normal = inspection.getByRole("radio", { name: "正常", exact: true });
  assert.equal(await normal.count(), 4);
  for (const radio of await normal.all()) await radio.check();
  const complete = button(inspection, "完成巡检");
  assert.equal(
    await complete.isDisabled(),
    true,
    "A photo is required for a normal check",
  );
  await proof(inspection);
  await fits(keeper);
  const done = await act(keeper, "submitInspection", complete, "pip");
  assert.ok(done.photo_id);
  assert.equal(done.case_id, null);
  await inspection.waitFor({ state: "hidden" });
  await keeper.getByRole("button", { name: /^记录/ }).click();
  await inspection.getByText("查看巡检凭证", { exact: true }).click();
  await inspection.getByText(/饮水和水具.*正常/).waitFor();
  await button(inspection, "查看现场照片").click();
  await inspection
    .getByAltText("已归档的现场照片")
    .evaluate(async (image: HTMLImageElement) => image.decode());

  await keeper.getByRole("button", { name: /^上报异常/ }).click();
  const incident = card(keeper, "Pip").filter({ hasText: "异常上报" });
  await incident.getByText("立即上报异常", { exact: true }).click();
  await incident.getByLabel("异常情况（必填）").fill(note);
  const report = button(incident, "上报并通知兽医");
  assert.ok(await report.isDisabled(), "An incident requires a photo");
  await proof(incident, demoPhoto);
  await fits(keeper);
  const alert = await act(keeper, "reportIncident", report, "pip");
  assert.ok(
    alert.case_id && alert.photo_id && alert.photo_id !== done.photo_id,
  );
  await incident
    .getByText("异常已上报，兽医待办已建立。", { exact: true })
    .waitFor();

  const vet = await login("vet");
  await openWorkspace(vet, "小屋");
  await button(vet, "1 项异常待认领，查看兽医待办").click();
  const item = card(vet, "Pip").filter({ hasText: "兽医待办" });
  await item.getByText(note, { exact: true }).waitFor();
  await button(item, "查看现场照片").click();
  await item
    .getByAltText("已归档的现场照片")
    .evaluate(async (image: HTMLImageElement) => image.decode());
  const claim = await act(
    vet,
    "claimIncident",
    button(item, "认领待办"),
    alert.case_id,
  );
  assert.equal(claim.state, "claimed");
  await item.getByText(/你已认领/).waitFor();
  const finish = button(item, "确认结案");
  assert.ok(await finish.isDisabled());
  await item.getByLabel("结案记录").fill(resolution);
  if (!(await item.getByAltText("已归档的现场照片").isVisible())) {
    await button(item, "查看现场照片").click();
    await item
      .getByAltText("已归档的现场照片")
      .evaluate(async (image: HTMLImageElement) => image.decode());
  }
  await item.getByLabel("结案记录").blur();
  await capture(vet, "vet-case");
  assert.equal(
    (await act(vet, "closeIncident", finish, alert.case_id)).state,
    "closed",
  );
  await item.waitFor({ state: "hidden" });
  await vet.getByRole("button", { name: /^记录/ }).click();
  await item.getByText(resolution, { exact: true }).waitFor();
  assert.equal(await button(item, "确认结案").count(), 0);

  const admin = await login("admin");
  await openWorkspace(admin, "料仓管理");
  const hopper = card(admin, /^Pip · 余量/);
  await hopper.getByText("调整模拟容量和余量", { exact: true }).click();
  assert.equal(await hopper.getByLabel("料仓容量（克）").inputValue(), "1000");
  await hopper.getByLabel("模拟剩余克数").fill("150");
  await act(admin, "setHopper", button(hopper, "保存模拟读数"), "pip");
  await hopper
    .getByRole("heading", { name: "Pip · 余量 15%", exact: true })
    .waitFor();
  await fits(admin);
  const [pending] = await db.tx((sql) =>
    sql(
      "select id from hopper_refills where pet='pip' and completed_ms is null",
    ),
  );
  assert.ok(pending);

  const refillPage = await login("keeper");
  const refill = card(refillPage, "Pip · 余量 15%");
  await refill.getByText("低于 20%", { exact: true }).waitFor();
  await card(refillPage, "Moss · 上午巡检").waitFor();
  await capture(refillPage, "care-today");
  const grams = refill.getByLabel("本次补料净重（克）");
  await grams.fill("450");
  const save = button(refill, "确认补料");
  assert.ok(await save.isDisabled(), "Refill cannot finish without evidence");
  await proof(refill);
  await grams.fill("49");
  assert.ok(await save.isDisabled(), "A refill must reach at least 20%");
  await grams.fill("450");
  await fits(refillPage);
  await act(refillPage, "refillHopper", save, pending.id);
  await refill.waitFor({ state: "hidden" });
  await button(admin, "刷新").click();
  await hopper
    .getByRole("heading", { name: "Pip · 余量 60%", exact: true })
    .waitFor();

  const logs = await act(
    admin,
    "audit",
    await workspaceTarget(admin, "审计记录"),
  );
  const expected: Record<string, string> = {
    submitInspection: "keeper",
    reportIncident: "keeper",
    claimIncident: "vet",
    closeIncident: "vet",
    setHopper: "admin",
    refillHopper: "keeper",
  };
  for (const [action, actor] of Object.entries(expected)) {
    const matches = logs.items.filter(
      (row: any) => row.action === action && row.actor === actor,
    );
    assert.equal(matches.length, 1, action);
  }
  const log = logs.items.find((r: any) => r.action === "refillHopper");
  assert.equal(log.target, pending.id);
  assert.equal(log.detail.grams, 450);
  assert.equal(log.detail.photo, true);
  assert.ok(
    logs.items.some(
      (r: any) =>
        r.action === "carePhoto" &&
        r.actor === "vet" &&
        r.target === alert.photo_id,
    ),
  );
  const rendered = JSON.stringify(logs.items);
  for (const privateData of [
    note,
    resolution,
    carePhoto,
    demoPhoto,
    "photo_base64",
  ])
    assert.ok(!rendered.includes(privateData));
  await admin.getByText("refillHopper", { exact: true }).first().waitFor();
  await fits(admin);
  await db.tx(async (sql) => {
    const [saved] = await sql("select * from hopper_refills where id=$1", [
      pending.id,
    ]);
    assert.ok(
      saved.photo_id &&
        saved.completed_ms != null &&
        saved.grams === 450 &&
        saved.actor === "keeper",
    );
    assert.equal(
      (await sql("select id from care_photos where pet='pip'")).length,
      3,
    );
    const [resolved] = await sql(
      "select report_id,closed_ms,resolution from vet_cases where report_id=$1",
      [alert.case_id],
    );
    assert.equal(resolved.resolution, resolution);
    assert.ok(resolved.closed_ms != null);
  });
  console.log(
    "1280px care desk: on-shift inspection, immediate report, private photo, veterinary claim and closure, low hopper, weighed refill and redacted audit passed.",
  );
} finally {
  await chrome?.close();
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
