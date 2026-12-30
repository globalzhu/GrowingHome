// Production admin bundle, an in-memory database and a loopback-only test controller.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import { operations } from "../../packages/contracts/operations";
import { feederReport } from "../../services/api/unit-feeder";
import { edgePoll } from "../../services/api/unit-power";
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
      species: "东部锦龟",
      age: "成年",
      count: 3,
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
  const allowManual = panel.getByLabel("允许远程手动喂食");
  const dailyLimit = panel.getByLabel("定时餐每天最多");
  await allowManual.check();
  await panel.getByLabel("自动喂食", { exact: true }).check();
  await button("＋ 添加时刻").click();
  await panel.getByLabel("第1餐时间").fill("11:00");
  await dailyLimit.fill("2");
  await panel.getByLabel("定时餐最短间隔").fill("60");
  await button("＋ 添加时刻").click();
  await panel.getByLabel("第2餐时间").fill("17:00");
  assert.equal(await panel.getByLabel("为每餐预留 1 次").count(), 0);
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
  const toggleAutomatic = async (enabled: boolean, seconds: 0.5 | 1) => {
    await button(enabled ? "开启自动喂食" : "关闭自动喂食").click();
    await panel
      .getByText(enabled ? "自动已开启" : "自动已关闭", { exact: true })
      .waitFor();
    await panel.getByText("每天 11:00、17:00（北京时间）").waitFor();
    await panel.getByText("手动已授权 · 不限次数").waitFor();
    assert.ok(await button(`喂食 ${seconds} 秒`).isEnabled());
    assert.equal(
      await report(),
      null,
      "Changing a timer must never dispense food",
    );
  };
  await toggleAutomatic(false, 1);
  for (let i = 1; i <= 4; i++) {
    // Feed by hand before and after re-enabling automatic meals, including
    // more than two manual portions within the 60-minute scheduled gap.
    if (i === 3) await toggleAutomatic(true, 0.5);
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
    await panel.getByText("今日手动 " + i + " 次").waitFor();
    await panel.getByText("今日自动 0 次").waitFor();
  }
  const log = panel.getByRole("table", { name: "投喂回读明细" });
  const rows = log.locator("tbody tr");
  await log.getByText("1056 毫秒").waitFor();
  assert.ok(await feed.isEnabled());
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
  await panel.getByText("自动已关闭", { exact: true }).waitFor();
  assert.ok(await feed.isDisabled());
  assert.ok(await button("开启自动喂食").isDisabled());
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

  // Add a simulated four-outlet strip to the same in-memory enclosure. The
  // earlier emergency stop must prevent the smart schedule taking over food.
  const strip = "fixture-strip";
  const assets = ["heat", "air", "lamp"];
  const baskingAsset = "basking";
  const relay = "test-relay";
  await db.tx(async (sql) => {
    const parts = [strip, ...assets, baskingAsset];
    for (const [i, id] of parts.entries()) {
      const plan = ["GH-039", "GH-027", "GH-044", "GH-045", "GH-030"][i];
      await sql(
        "insert into equipment_plans values($1,1,'{}') on conflict do nothing",
        [plan],
      );
      const location = i
        ? `${name} · 排插 ${strip} · 插孔 ${i} · 涂鸦 ${relay} / switch_${i}`
        : name + " · 涂鸦 CT3AM · " + relay;
      await sql("insert into equipment_assets values($1,$2,$3)", [
        id,
        plan,
        JSON.stringify({
          state: "installed",
          location,
          inventory: { in_stock: true, condition: "normal" },
        }),
      ]);
    }
    await sql(
      "update gh_unit_kits set data=jsonb_set(data,'{parts}',$2::jsonb) where id=$1",
      [kit, JSON.stringify(parts.map((asset) => ({ asset, role: "use" })))],
    );
  });
  const power = await setup("unitPowerPair", {
    strip,
    assets,
    baskingAsset,
    device: relay,
  });
  now = Math.max(Date.now(), now + 1);
  const sample = await db.tx((sql) =>
    edgePoll(
      sql,
      "Bearer " + power.key,
      {
        device: relay,
        at: now,
        heatReady: false,
        states: [true, false, true, false],
      },
      now,
    ),
  );
  assert.equal(sample.command, null);
  await page.getByText("小比兜 · 关爱计划", { exact: true }).click();
  await button("智能饲养计划").click();
  const dialog = page.getByRole("dialog", { name: "智能饲养计划" });
  const start = dialog.getByLabel("应用设备模式");
  const saveSmart = dialog.getByRole("button", { name: "保存并应用" });
  const checked = dialog.getByLabel(/我已确认四项设备模式/);
  const mode = (device: string, choice: "自动" | "手动") =>
    dialog
      .getByRole("group", { name: device + "模式" })
      .getByRole("button", { name: choice });
  const submitPlan = async (label: string) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url() === host + path("keeperPlanEdit") &&
          r.request().method() === "POST",
      ),
      dialog.getByRole("button", { name: label, exact: true }).click(),
    ]);
    assert.equal(response.status(), 200);
    await dialog.waitFor({ state: "hidden" });
    return (await response.json()).plan;
  };
  await start.check();
  for (const d of ["照明灯", "晒背灯", "氧气泵", "喂食器"])
    assert.equal(await mode(d, "自动").getAttribute("aria-pressed"), "true");
  assert.ok(await checked.isDisabled());
  assert.ok(await saveSmart.isDisabled());
  await mode("喂食器", "手动").click();
  assert.ok(await checked.isEnabled());
  assert.equal(
    await dialog.getByRole("group", { name: "投喂时刻" }).count(),
    0,
  );
  await dialog.getByRole("button", { name: "取消" }).click();
  await report();
  await button("喂食设置").click();
  await half.check();
  await allowManual.check();
  await dailyLimit.fill("6");
  await consent.check();
  await enable.click();
  await panel.getByText("设置已保存。").waitFor();
  await button("刷新计划与记录").click();
  await button("智能饲养计划").click();
  await start.check();
  await dialog.locator('[name="baskOff"]').fill("09:30");
  await dialog.getByText(/至少持续 1 小时/).waitFor();
  assert.ok(await saveSmart.isDisabled());
  await dialog.locator('[name="baskOff"]').fill("18:30");
  await dialog.getByText(/全缸分 4 小份.*每次 0.5 秒.*电机共 2 秒/).waitFor();
  await dialog.getByRole("button", { name: "移除第 4 份" }).click();
  await dialog.getByRole("button", { name: "添加一份" }).click();
  const last = dialog.getByLabel("第 4 份", { exact: true });
  await last.fill("14:45");
  await dialog.getByText(/请按先后顺序安排/).waitFor();
  assert.ok(await saveSmart.isDisabled());
  await last.fill("16:30");
  await checked.check();
  await dialog.getByRole("button", { name: "周三" }).click();
  assert.ok(!(await checked.isChecked()));
  assert.ok(await saveSmart.isDisabled());
  await checked.check();
  const keeper = await submitPlan("保存并应用");
  assert.equal(keeper.enabled, true);
  assert.deepEqual(keeper.smart.devices, {
    light: true,
    bask: true,
    oxygen: true,
  });
  assert.equal(keeper.tasks.length, 9);
  assert.ok(keeper.tasks.every((t: { mode: string }) => t.mode === "设备自动"));
  assert.equal(keeper.smart.baskOff, "18:30");
  assert.deepEqual(keeper.smart.weekdays, [1, 2, 4, 5, 6, 7]);
  assert.deepEqual(
    [keeper.mealAt, ...keeper.smart.extraTimes],
    ["10:00", "12:00", "14:00", "16:30"],
  );
  assert.ok(keeper.painted.feeder.active);
  assert.ok(keeper.painted.feeder.remote);
  await button("调整智能计划").waitFor();
  assert.equal(await button("调整关爱计划").count(), 0);
  await panel.getByText(/智能饲养计划已关联.*联动已启用/).waitFor();
  assert.ok(await button("喂食 0.5 秒").isEnabled());
  await button("暂停自动执行").click();
  await panel.getByText(/智能饲养计划已关联.*联动已暂停/).waitFor();
  await button("启用自动执行").click();
  assert.equal(await dialog.locator('[name="baskOff"]').inputValue(), "18:30");
  assert.equal(await last.inputValue(), "16:30");
  assert.ok(await saveSmart.isDisabled());
  // No outlet schedule is needed to dispense food. Manual devices neither
  // require a time nor constrain the meal window or add inspection tasks.
  for (const name of ["照明灯", "晒背灯", "氧气泵"])
    await mode(name, "手动").click();
  assert.equal(await dialog.locator('input[type="time"]').count(), 4);
  assert.equal(await dialog.getByText(/本地过热关断保护/).count(), 0);
  await dialog.getByLabel("第 1 份", { exact: true }).fill("07:00");
  await checked.check();
  const foodOnly = await submitPlan("保存并应用");
  assert.equal(foodOnly.enabled, true);
  assert.deepEqual(
    foodOnly.tasks.map((t: { time: string }) => t.time),
    ["07:00", "12:00", "14:00", "16:30"],
  );
  assert.ok(foodOnly.painted.feeder.active);
  await button("调整智能计划").click();
  await mode("喂食器", "手动").click();
  assert.equal(await dialog.locator('input[type="time"]').count(), 0);
  await checked.check();
  const manual = await submitPlan("应用全部手动");
  assert.equal(manual.enabled, false);
  assert.equal(manual.painted.feeder.automatic, false);
  assert.deepEqual(manual.tasks, []);
  // An independent timer survives saving a paused plan. Applying the same
  // manual selection explicitly stops that timer while preserving permission.
  await setup("unitPowerFeederAction", {
    request: uuid(),
    revision: manual.painted.feeder.revision,
    kind: "save",
    confirmed: true,
    plan: {
      automatic: true,
      remote: true,
      seconds: 0.5,
      dailyLimit: 6,
      minGapMinutes: 0,
      times: ["12:00"],
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      reserveAutomatic: true,
    },
  });
  await button("刷新计划与记录").click();
  await page
    .locator(".care-power")
    .getByText(/喂食器仍有独立定时/)
    .waitFor();
  await button("调整智能计划").click();
  await dialog.getByLabel("只保存并暂停").check();
  const saved = await submitPlan("保存并暂停");
  assert.equal(saved.painted.feeder.automatic, true);
  await button("调整智能计划").click();
  await start.check();
  await checked.check();
  const applied = await submitPlan("应用全部手动");
  assert.equal(applied.painted.feeder.automatic, false);
  assert.equal(applied.painted.feeder.remote, true);
  assert.deepEqual(applied.tasks, []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS isolated feeder setup, independent manual feeds and timers, stop, readbacks, cursor, automatic devices, food only, no inspection tasks and manual modes",
  );
} finally {
  await browser?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
