// Production admin bundle, an in-memory database and a loopback-only test controller.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import { operations } from "../../packages/contracts/operations";
import { feederReport } from "../../services/api/unit-feeder";
import { nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "gh-feeder-"));
const db = await database();
const admin = nonce();
const kit = uuid();
let now = Date.now();
const shots = process.env.GH_FEEDER_SHOTS;
let app: Awaited<ReturnType<typeof server>> | undefined;
let browser: Browser | undefined;

try {
  await build({
    root: resolve("apps/admin"),
    configFile: false,
    base: "/staff/",
    logLevel: "error",
    build: { outDir: join(root, "apps/admin/dist") },
  });
  const work = process.cwd();
  try {
    process.chdir(root);
    app = await server(
      db,
      {
        local: true,
        now: () => now,
        secret: nonce(),
        staffKeys: { admin },
        mediaBase: "",
        mail: async () => {
          throw Error("Unexpected email");
        },
      },
      root,
    );
  } finally {
    process.chdir(work);
  }
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  browser = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: "zh-CN",
    // Ensure the staff view always renders Beijing time, even on a UTC desktop.
    timezoneId: "UTC",
  });
  const page = await context.newPage();
  context.setDefaultTimeout(12000);
  const errors: string[] = [];
  context.on("weberror", (e) => errors.push(e.error().message));
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === host) return route.continue();
    errors.push("Unexpected connection outside the fixture");
    return route.abort();
  });
  const path = (op: keyof typeof operations, id = kit) =>
    operations[op].path.replace("{id}", id);
  await page.goto(host + "/staff/#equipment/kits");
  await page.getByLabel("当班角色").selectOption("admin");
  await page.locator("input[type=password]").fill(admin);
  const [login] = await Promise.all([
    page.waitForResponse(host + path("staffLogin")),
    page.getByRole("button", { name: "进入工作台", exact: true }).click(),
  ]);
  assert.equal(login.status(), 200);
  const { csrf } = await login.json();
  async function setup(op: keyof typeof operations, data: object) {
    const response = await page.request.fetch(host + path(op), {
      method: operations[op].method,
      headers: { "X-CSRF-Token": csrf },
      data,
    });
    assert.equal(
      response.status(),
      200,
      op + " " + (await response.json()).error?.code,
    );
    return response.json();
  }
  const equipment = (plan_id: string, revision: number, fields: object) =>
    setup("equipmentChange", {
      plan_id,
      request_id: uuid(),
      reason: "隔离验收",
      revision,
      ...fields,
    });
  await equipment("GH-002", 0, { kind: "register", model: "演练缸" });
  const name = "喂食演练缸";
  await setup("kitChange", {
    id: kit,
    revision: 0,
    request_id: uuid(),
    kind: "generate",
    unit: {
      name,
      container: "GH-002-0001",
      species: "剃刀龟",
      age: "成年",
      count: 1,
      purpose: "occupied",
      habitat: "water",
      length: 60,
      width: 45,
      height: 40,
    },
  });
  const item = "GH-040",
    device = "fixture-usb";
  await equipment(item, 0, {
    kind: "plan",
    planned: 1,
    on_hand: 1,
    zone: "龟缸",
    notes: "",
    deferred: null,
  });
  const {
    asset_ids: [asset],
  } = await equipment(item, 1, { kind: "register", model: "隔离单路喂食器" });
  await equipment(item, 2, {
    kind: "inventory",
    asset_id: asset,
    inventory: {
      condition: "unchecked",
      in_stock: true,
      start_day: null,
      treatment: "linear36",
    },
  });
  await equipment(item, 3, {
    kind: "install",
    asset_id: asset,
    location: name + " · 涂鸦喂食器 · " + device,
  });
  const { key } = await setup("unitPowerFeederPair", { asset, device });
  let halfSecond = false;
  async function report(extra: object = {}) {
    now = Math.max(Date.now(), now + 1);
    const result = await db.tx((sql) =>
      feederReport(
        sql,
        "Bearer " + key,
        {
          asset,
          at: now,
          on: false,
          v: 2,
          pulse: 1,
          ...(halfSecond && { halfSecond }),
          ...extra,
        },
        now,
      ),
    );
    return "command" in result ? result.command : null;
  }
  assert.equal(await report({ pulse: null }), null);
  await page.reload();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("设备开关").click();
  const panel = page.getByRole("region", { name: "自动喂食器" });
  await panel.waitFor();
  await panel.getByText("暂无已下发的投喂记录。").waitFor();
  const feed = button("喂食 1 秒");
  assert.ok(await feed.isDisabled());
  await button("喂食设置").click();
  await panel.getByLabel("允许远程喂食").check();
  await panel.getByLabel("自动喂食", { exact: true }).check();
  await button("＋ 添加时刻").click();
  await panel.getByLabel("第1餐时间").fill("11:00");
  await panel.getByLabel("每天最多", { exact: false }).fill("6");
  await button("＋ 添加时刻").click();
  await panel.getByLabel("第2餐时间").fill("17:00");
  assert.ok(await panel.getByLabel("为每餐预留 1 次").isChecked());
  const enable = button("保存并启用");
  assert.ok(await enable.isDisabled());
  await report();
  await panel.getByText("设备点动 1 秒").waitFor();
  const full = panel.getByRole("radio", { name: "1 秒", exact: true });
  const half = panel.getByRole("radio", { name: "0.5 秒", exact: true });
  assert.ok(await full.isChecked());
  assert.ok(await half.isDisabled(), "A 1 s pulse alone cannot enable 0.5 s");
  const consent = panel.getByRole("checkbox", { name: /我已核对/ });
  await consent.check();
  assert.ok(await enable.isEnabled());
  if (shots) {
    await mkdir(shots, { recursive: true });
    await panel.screenshot({ path: join(shots, "settings.png") });
  }
  await enable.click();
  await panel.getByText("设置已保存。").waitFor();
  for (let i = 1; i <= 4; i++) {
    // Change the target twice within one quota period. Keep exercising
    // collectors without the capability on the first manual portion.
    const seconds = i === 2 ? 0.5 : 1;
    if (i === 2 || i === 3) {
      halfSecond = true;
      assert.equal(await report(), null);
      await button("喂食设置").click();
      await consent.check();
      await (seconds === 0.5 ? half : full).check();
      assert.ok(!(await consent.isChecked()));
      assert.ok(await enable.isDisabled());
      await consent.check();
      if (seconds === 0.5) {
        await panel.getByText(/提前关停，硬件仍以 1 秒点动兜底/).waitFor();
        if (shots) await panel.screenshot({ path: join(shots, "half.png") });
      }
      await enable.click();
      await panel.getByText("设置已保存。").waitFor();
    }
    await button(`喂食 ${seconds} 秒`).click();
    assert.equal(await report(), null);
    await panel.getByText(`确认按 ${seconds} 秒的目标喂食？`).waitFor();
    if (seconds === 0.5)
      await panel.getByText(/实际通电时长可能有偏差。实际克数未测/).waitFor();
    await button(`确认喂食 ${seconds} 秒`).click();
    await panel.getByText(/请求已提交/).waitFor();
    const start = await report();
    assert.ok(start && start.kind === "feed" && start.seconds === seconds);
    assert.equal(await report(), null);
    const onAt = now;
    if (i === 4) now += 1057;
    const timing = {
      onAt: i >= 3 ? onAt : null,
      offAt: now,
      durationMs: i === 4 ? 1056 : null,
    };
    assert.equal(
      await report({
        receipt: {
          id: start.id,
          status: "off",
          timing: i > 1 ? timing : undefined,
        },
      }),
      null,
    );
    await panel
      .getByText("手动已用 " + i + " / 4 次 · 定时预留 2 次")
      .waitFor();
  }
  await panel.getByText(/已达今日手动喂食上限/).waitFor();
  assert.ok(await feed.isDisabled());
  const log = panel.getByRole("table", { name: "投喂回读明细" });
  const rows = log.locator("tbody tr");
  await log.getByText("1056 毫秒").waitFor();
  await log.getByText("1000 毫秒", { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await log.getByText("1.056 秒").waitFor();
  await log.getByText("手动", { exact: true }).waitFor();
  if (shots) await panel.screenshot({ path: join(shots, "consumed.png") });
  await button("紧急关停并暂停").click();
  await panel.getByText(/已请求关停/).waitFor();
  const stop = await report();
  assert.ok(stop && stop.kind === "stop" && stop.seconds === 0);
  assert.equal(await report({ receipt: { id: stop.id, status: "off" } }), null);
  await panel.getByText("自动已暂停").waitFor();
  assert.ok(await feed.isDisabled());
  await button("展开记录").click();
  assert.equal(await rows.count(), 4, "A stop is not a feed");
  assert.equal(
    await rows.nth(1).getByText("未采集").count(),
    1,
    "Do not infer duration from timestamps",
  );
  assert.equal(await rows.nth(2).getByText("未采集").count(), 2);
  await rows.nth(2).getByText("500 毫秒", { exact: true }).waitFor();
  assert.equal(await rows.nth(3).getByText("未采集").count(), 3);

  // Fill the cursor boundary in the transient database only. Include a
  // midnight transition and a zero-duration sample (distinct from missing).
  const midnight = Date.parse("2020-01-01T15:59:59.980Z");
  const seed = async (at: number, count: number) =>
    db.tx(async (sql) => {
      for (let i = 0; i < count; i++) {
        const t = at - i * 86400000;
        await sql(
          `insert into gh_feeder_runs(id,kit_id,revision,kind,actor,status,created_ms,sent_ms,expires_ms,daily_limit,gap_minutes,on_ms,off_ms,duration_ms)
        values ($1,$2,1,'feed','automatic','off',$3,$4,$5,6,0,$6,$7,$8)`,
          [
            uuid(),
            kit,
            t - 100,
            t - 90,
            t + 12000,
            t,
            t + (i ? 0 : 1038),
            i ? 0 : 1037,
          ],
        );
      }
    });
  await seed(midnight, 27);
  const more = button("查看更早");
  await more.waitFor();
  assert.equal(await rows.count(), 30);
  const automatic = rows.nth(4);
  await automatic.getByText("自动", { exact: true }).waitFor();
  assert.match(
    await automatic.locator("td").nth(3).innerText(),
    /2020\/01\/01\s*23:59:59\.980/,
  );
  assert.match(
    await automatic.locator("td").nth(4).innerText(),
    /2020\/01\/02\s*00:00:01\.018/,
  );
  await automatic.getByText("1037 毫秒").waitFor();
  await automatic.getByText("未记录", { exact: true }).waitFor();
  await rows.nth(5).getByText("0.000 秒").waitFor();
  assert.ok(
    await log.evaluate(
      (t) => t.scrollWidth <= t.parentElement!.clientWidth + 1,
    ),
  );
  if (shots) await panel.screenshot({ path: join(shots, "history.png") });
  const [older] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("?feederBefore=")),
    more.click(),
  ]);
  assert.equal(older.status(), 200);
  await panel.getByText("第 2 页").waitFor();
  assert.equal(await rows.count(), 1);
  await seed(now + 100, 1);
  await panel.getByText("有新记录").waitFor();
  assert.equal(
    await rows.count(),
    1,
    "Live updates must not reset older pages",
  );
  await button("上一页").click();
  assert.equal(await rows.count(), 30);
  await rows.first().getByText("1056 毫秒").waitFor();
  await button("返回最近").click();
  await rows.first().getByText("1037 毫秒").waitFor();
  await button("收起记录").click();
  assert.equal(await rows.count(), 1);
  assert.deepEqual(errors, []);
  console.log(
    "PASS isolated feeder setup, 1 s and 0.5 s targets, quota, stop, Beijing millisecond readbacks, missing samples and cursor navigation",
  );
} finally {
  await browser?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
