// Production admin bundle, an in-memory database and a loopback-only test controller.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import { operations } from "../../packages/contracts/operations";
import type { WaterState } from "../../packages/contracts/water-change";
import { nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "gh-water-change-"));
const db = await database();
const admin = nonce();
const kit = uuid();
let now = Math.floor(Date.now() / 60000) * 60000 + 5000;
const shots = process.env.GH_WATER_CHANGE_SHOTS;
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
    timezoneId: "Asia/Shanghai",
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
  await setup("equipmentChange", {
    kind: "plan",
    request_id: uuid(),
    revision: 0,
    plan_id: "GH-015",
    planned: 2,
    on_hand: 1,
    zone: "龟缸",
    notes: "",
    deferred: null,
    reason: "隔离验收",
  });
  for (const [plan_id, model] of [
    ["GH-002", "演练缸"],
    ["GH-003", "测试控制器"],
    ["GH-005", "测试摄像头"],
    ["GH-015", "模拟水温探头"],
  ]) {
    const base = { plan_id, reason: "隔离验收" };
    const revision = plan_id === "GH-015" ? 1 : 0;
    await setup("equipmentChange", {
      ...base,
      request_id: uuid(),
      revision,
      kind: "register",
      model,
    });
    await setup("equipmentChange", {
      ...base,
      request_id: uuid(),
      revision: revision + 1,
      kind: "inventory",
      asset_id: plan_id + "-0001",
      inventory: {
        condition: "normal",
        in_stock: true,
        start_day: null,
        treatment: "linear36",
      },
    });
  }
  await setup("equipmentChange", {
    kind: "install",
    plan_id: "GH-003",
    asset_id: "GH-003-0001",
    revision: 2,
    reason: "隔离验收",
    request_id: uuid(),
    location: "模拟缸",
  });
  const editKit = (revision: number, kind: string, fields = {}) =>
    setup("kitChange", {
      id: kit,
      revision,
      request_id: uuid(),
      kind,
      ...fields,
    });
  await editKit(0, "generate", {
    unit: {
      name: "换水演练缸",
      container: "GH-002-0001",
      species: "剃刀龟",
      age: "成年",
      count: 1,
      purpose: "bench",
      habitat: "water",
      length: 60,
      width: 45,
      height: 40,
    },
  });
  await editKit(1, "revise", {
    parts: ["GH-003-0001", "GH-005-0001", "GH-015-0001"].map((asset) => ({
      asset,
      role: "use",
    })),
    pending: [],
    needs: [],
  });
  await editKit(2, "issue");
  await editKit(3, "activate", { confirmed: true });
  const { channel } = await setup("unitLiveSave", {
    revision: 0,
    asset: "GH-005-0001",
    enabled: true,
    pets: [],
  });
  await db.tx((sql) =>
    sql("insert into gh_unit_water values ($1,$2,$3,$4,$5)", [
      kit,
      "GH-015-0001",
      channel,
      now,
      24.7,
    ]),
  );
  await page.reload();
  await page.getByRole("button", { name: "换水演练缸", exact: true }).waitFor();
  const panel = page.locator("details.unit-water");
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const wait = (text: string | RegExp) =>
    panel
      .getByText(text, { exact: typeof text === "string" })
      .first()
      .waitFor();
  const refresh = () => button("刷新换水状态").click();
  async function capture(label: string) {
    assert.equal(
      await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1),
      false,
      label,
    );
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    // Keep the fixed workspace bar above the capture, including on tall alert states.
    const size = page.viewportSize()!;
    const height = Math.ceil((await panel.boundingBox())!.height);
    await page.setViewportSize({
      ...size,
      height: Math.max(size.height, height + 180),
    });
    await panel.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await panel.screenshot({
      path: join(shots, label + ".png"),
      animations: "disabled",
    });
    await page.setViewportSize(size);
  }
  await panel.getByText("自动换水", { exact: true }).click();
  await wait(/未绑定换水控制器/);
  assert.equal(await button("绑定控制器").isDisabled(), true);
  await panel.getByLabel("换水控制器").selectOption("GH-003-0001");
  await capture("unbound");
  await button("绑定控制器").click();
  const config = panel.getByLabel(/缸边采集机配置/);
  const { water_change } = JSON.parse(await config.inputValue());
  assert.equal(water_change.enabled, false);
  assert.equal(water_change.endpoint, host + "/app/v1/water-change/" + kit);
  await button("已保存，隐藏密钥").click();
  await wait("等待首次上报");
  assert.equal(await config.count(), 0);
  assert.equal(await button("单次换水").isDisabled(), true);
  let seq = 0;
  async function sendReport(
    key: string,
    delta: Partial<WaterState> = {},
    enabled = true,
  ) {
    const state: WaterState = {
      boot: "1234567890abcdef",
      seq: ++seq,
      phase: "idle",
      run: null,
      fault: null,
      lowWet: true,
      highWet: true,
      tankHigh: false,
      freshLow: false,
      wasteHigh: false,
      leak1: false,
      leak2: false,
      drain: false,
      fill: false,
      ready: true,
      elapsedMs: 0,
      airC: 26.4,
      humidity: 63,
      ...delta,
    };
    return page.request.put(water_change.endpoint, {
      headers: { Authorization: "Bearer " + key },
      data: { at: ++now, state, enabled },
    });
  }
  async function report(delta: Partial<WaterState> = {}, enabled = true) {
    const response = await sendReport(water_change.key, delta, enabled);
    assert.equal(response.status(), 200);
    return response.json();
  }
  assert.equal(
    (await report({ phase: "locked", ready: false }, false)).op,
    "heartbeat",
  );
  await refresh();
  await wait("已锁定");
  await wait(/待联调/);
  await wait("水温 24.7 °C");
  await wait("空气 26.4 °C");
  await capture("locked");
  const commissioned = panel.getByLabel("已完成现场联调和安全核验");
  const scheduled = panel.getByLabel("启用定时换水");
  assert.equal(await commissioned.isDisabled(), true);
  assert.equal(await scheduled.isDisabled(), true);
  await report();
  await refresh();
  await wait("待机");
  await panel.getByLabel("排水超时（秒）").fill("45");
  // A second admin session editing the same kit invalidates our stale draft.
  const peer = await context.newPage();
  await peer.goto(host + "/staff/#equipment/kits");
  await peer.getByText("自动换水", { exact: true }).click();
  await peer.getByLabel("排水超时（秒）").fill("38");
  await peer.getByRole("button", { name: "保存换水设置" }).click();
  await peer.getByText("换水设置已保存。").waitFor();
  await peer.close();
  await refresh();
  await wait(/设置已在其他窗口更新/);
  assert.equal(await button("保存换水设置").isDisabled(), true);
  await button("放弃换水修改").click();
  assert.equal(await panel.getByLabel("排水超时（秒）").inputValue(), "38");
  await panel.getByLabel("排水超时（秒）").fill("48");
  await panel.getByLabel("补水超时（秒）").fill("52");
  await commissioned.check();
  await scheduled.check();
  await panel.getByLabel("间隔（天）").fill("3");
  await panel.getByLabel("北京时间", { exact: true }).fill("08:30");
  await button("保存换水设置").click();
  await wait(/下次换水 .*08:30/);
  await capture("ready");
  // Losing the admin connection must also invalidate an open start confirmation.
  await button("单次换水").click();
  await button("确认启动").waitFor();
  const stateUrl = host + path("unitWaterRead");
  await page.route(stateUrl, (route) => route.abort());
  await refresh();
  await wait("状态未知");
  assert.equal(await button("确认启动").count(), 0);
  assert.equal(await button("单次换水").isDisabled(), true);
  assert.equal(await button("紧急停泵").isEnabled(), true);
  await page.unroute(stateUrl);
  await refresh();
  await wait("待机");
  await button("单次换水").click();
  await button("取消").click();
  assert.equal((await report()).op, "heartbeat");
  await button("单次换水").click();
  await button("确认启动").click();
  await wait("等待下发");
  assert.equal(await button("单次换水").isDisabled(), true);
  const start = await report();
  assert.equal(start.op, "start");
  assert.equal(start.drainSec, 48);
  assert.equal(start.fillSec, 52);
  now += 3200;
  const run = start.run;
  assert.equal(
    (
      await report({
        run,
        phase: "drain",
        highWet: false,
        drain: true,
        elapsedMs: 3200,
        ready: false,
      })
    ).op,
    "heartbeat",
  );
  await refresh();
  await wait("排水泵 · 开");
  await capture("running");
  const reset = panel.getByText("更换控制器或重置密钥", { exact: true });
  await reset.click();
  assert.equal(await button("重新绑定").isDisabled(), true);
  assert.equal(await button("解绑控制器").isDisabled(), true);
  await reset.click();
  await button("紧急停泵").click();
  await wait("停泵待确认");
  await wait("定时未开启");
  assert.equal(
    (
      await report({
        run,
        phase: "drain",
        highWet: false,
        drain: true,
        elapsedMs: 3400,
        ready: false,
      })
    ).op,
    "stop",
  );
  await report({
    run,
    phase: "fault",
    fault: "stopped",
    highWet: false,
    ready: false,
    elapsedMs: 3500,
  });
  await refresh();
  await wait("已停止");
  assert.equal(await scheduled.isChecked(), false);
  assert.equal(await commissioned.isChecked(), false);
  await report({ phase: "fault", fault: "leak_1", leak1: true, ready: false });
  await refresh();
  await wait(/漏水探头 1 检测到积水/);
  assert.equal(await button("单次换水").isDisabled(), true);
  await capture("leak");
  await reset.click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await button("解绑控制器").click();
  await reset.click();
  now += 10_000;
  await refresh();
  await wait("离线");
  await wait("水温 24.7 °C");
  assert.equal(await panel.getByText("无读数", { exact: true }).count(), 7);
  assert.equal(await button("紧急停泵").isEnabled(), true);
  await capture("offline");
  now += 30000;
  await refresh();
  await wait("水温 · 近 30 秒无读数");
  await page.setViewportSize({ width: 980, height: 820 });
  await capture("compact");
  await report();
  await refresh();
  await wait("待机");
  assert.equal(await button("单次换水").isDisabled(), true);
  assert.equal(await scheduled.isChecked(), false);
  await reset.click();
  assert.equal(await button("解绑控制器").isDisabled(), true);
  await reset.click();
  // A lost controller key can prevent a pending stop from ever being acknowledged.
  now += 10_000;
  await refresh();
  await wait("离线");
  await button("紧急停泵").click();
  await wait("停泵待确认");
  await reset.click();
  page.once("dialog", async (dialog) => {
    assert.match(dialog.message(), /断开两台泵的电源/);
    await dialog.accept();
  });
  await button("重新绑定").click();
  await wait("等待首次上报");
  const replacement = JSON.parse(await config.inputValue()).water_change.key;
  assert.ok(replacement !== water_change.key);
  assert.equal((await sendReport(water_change.key)).status(), 401);
  const locked = await sendReport(
    replacement,
    { phase: "locked", ready: false },
    false,
  );
  assert.equal(locked.status(), 200);
  await refresh();
  await wait("已锁定");
  async function unpair(key: string) {
    page.once("dialog", async (dialog) => {
      assert.match(dialog.message(), /GH-003-0001/);
      assert.match(dialog.message(), /断开两台泵的电源/);
      await dialog.accept();
    });
    await button("解绑控制器").click();
    await wait(/未绑定换水控制器/);
    assert.equal(await config.count(), 0);
    assert.equal((await sendReport(key)).status(), 401);
  }
  await unpair(replacement);
  await panel.getByLabel("换水控制器").selectOption("GH-003-0001");
  await button("绑定控制器").click();
  await wait("已停止");
  const finalKey = JSON.parse(await config.inputValue()).water_change.key;
  assert.ok(finalKey !== replacement);
  await reset.click();
  await unpair(finalKey);
  assert.deepEqual(errors, []);
  console.log(
    "PASS water-change admin pairing, telemetry, edit conflict, schedule, connection loss, start/cancel, emergency stop acknowledgement, fault history, offline state, recovery, unpair and key revocation",
  );
} finally {
  await browser?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
