// Build an isolated local admin bundle and drive only the disposable API.
import { workspaceTarget, workspaceOptions } from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "vite";
import {
  chromium,
  type Browser,
  type Page,
  type Locator,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { nonce } from "../../services/api/base";
import { localFleet, refreshFleet } from "../../services/worker/fleet";

const root = await mkdtemp(join(tmpdir(), "gh-protection-"));
const work = process.cwd(),
  shots = resolve("docs/evidence");
const db = await database(),
  staffKeys = { admin: nonce(), keeper: nonce(), finance: nonce() };
const env = {
  now: Date.now,
  local: true,
  staffKeys,
  secret: nonce(),
  mediaBase: "",
  fleet: localFleet(resolve(".tools/py312/bin/python"), root, nonce()),
  mail: async () => {
    throw Error("No external email");
  },
};
let app: Awaited<ReturnType<typeof server>> | undefined,
  browser: Browser | undefined;
const button = (p: Page | Locator, name: string) =>
  p.getByRole("button", { name, exact: true });
const errors: string[] = [];
type Op = keyof typeof operations;
try {
  await build({
    root: resolve("apps/admin"),
    configFile: false,
    base: "/staff/",
    logLevel: "error",
    build: { outDir: join(root, "apps/admin/dist") },
  });
  process.chdir(root);
  try {
    app = await server(db, env, root);
  } finally {
    process.chdir(work);
  }
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  await mkdir(shots, { recursive: true });
  await refreshFleet(db, env);
  const chrome = (browser = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  async function act(page: Page, op: Op, el: Locator, status = 200) {
    const spec = operations[op],
      pattern = new RegExp("^" + spec.path.replace("{id}", "[^/]+") + "$");
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          pattern.test(new URL(r.url()).pathname) &&
          r.request().method() === spec.method,
      ),
      el.click(),
    ]);
    const body = await response.json();
    assert.equal(
      response.status(),
      status,
      op + " " + JSON.stringify(body.error),
    );
    if (op !== "staffLogin")
      assert.match(response.headers()["cache-control"] || "", /no-store/);
    return body;
  }
  async function login(role: keyof typeof staffKeys, width: number) {
    const p = await chrome.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width, height: 936 },
      reducedMotion: "reduce",
    });
    p.setDefaultTimeout(15000);
    p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(host + "/staff/");
    await p.getByLabel("当班角色").selectOption(role);
    await p.getByLabel("本地开发密码").fill(staffKeys[role]);
    await act(p, "staffLogin", button(p, "进入工作台"));
    await button(p, "退出").waitFor();
    if (role === "finance") {
      await workspaceOptions(p, ["分区防护"]);
      assert.equal(
        (await p.request.get(host + operations.fleetProtection.path)).status(),
        403,
      );
    } else {
      await act(p, "fleetProtection", await workspaceTarget(p, "分区防护"));
      await p.getByRole("heading", { name: "故障隔离与恢复" }).waitFor();
    }
    return p;
  }
  const card = (p: Page, id: string) =>
    p.locator(".farm-list article").filter({ hasText: id });
  async function capture(p: Page) {
    await p.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    const width = p.viewportSize()!.width;
    const sizes = await p.evaluate(() => ({
      w: innerWidth,
      scroll: document.documentElement.scrollWidth,
      cols: [...document.querySelectorAll(".production .pane")].filter(
        (n) => n.scrollWidth > n.clientWidth + 2,
      ).length,
    }));
    assert.equal(sizes.w, width);
    assert.ok(sizes.scroll <= width && sizes.cols === 0, JSON.stringify(sizes));
    const html = await p.content();
    for (const value of Object.values(staffKeys))
      assert.ok(!html.includes(value));
    assert.deepEqual(errors, []);
    await p.screenshot({
      path: join(shots, "protection-" + width + ".png"),
      fullPage: true,
      animations: "disabled",
      caret: "hide",
    });
  }
  const admin = await login("admin", 1440);
  for (const [gateway, area] of [
    ["gw-pond", "pond"],
    ["gw-meadow", "meadow"],
    ["gw-orchard", "orchard"],
  ]) {
    const entry = card(admin, gateway);
    await entry.locator("summary").click();
    for (const [key, value] of Object.entries({
      power: "power-" + area,
      water: area === "orchard" ? "line-east" : "water-main",
      network: "lan-" + area,
      air: "air-" + area,
      controller: "ctl-" + area,
      equipment: "unit-" + area,
    })) {
      await entry.locator('input[name="' + key + '"]').fill(value);
    }
    await act(admin, "setFleetDependencies", button(entry, "保存设施映射"));
    await entry.getByText("查看共用设施", { exact: true }).waitFor();
  }
  const keeper = await login("keeper", 1280);
  assert.equal(await button(keeper, "保存设施映射").count(), 0);
  assert.equal(await button(keeper, "启动单区试运行").count(), 0);
  await keeper.getByLabel("故障范围").selectOption("water/water-main");
  await keeper.getByText("影响网关 · gw-meadow、gw-pond").waitFor();
  await keeper.getByLabel("现场原因").fill("水路异常，现场核查中");
  await db.tx((sql) =>
    sql("update pets set fault='offline' where habitat='pond'"),
  );
  await act(keeper, "stopFleetScope", button(keeper, "暂停所选范围的执行"));
  await button(keeper, "确认现场接管").waitFor();
  await refreshFleet(db, env);
  await act(keeper, "fleetProtection", button(keeper, "刷新签收状态"));
  await card(keeper, "gw-pond").getByText("隔离待签收，需现场确认").waitFor();
  await card(keeper, "gw-meadow").getByText("隔离配置已签收").waitFor();
  await card(keeper, "gw-orchard").getByText("在线", { exact: true }).waitFor();
  await capture(keeper);
  await act(keeper, "takeFleetIncident", button(keeper, "确认现场接管"));
  await keeper.getByText(/现场已接管/).waitFor();
  assert.equal(await keeper.getByRole("button", { name: /仅恢复/ }).count(), 0);
  await act(admin, "fleetProtection", button(admin, "刷新签收状态"));
  await admin.getByText(/现场已接管/).waitFor();
  await admin.getByLabel("故障范围").selectOption("water/water-main");
  await capture(admin);
  await admin.getByLabel(/已核实 水岸区/).check();
  const denial = await act(
    admin,
    "releaseFleetIncident",
    button(admin, "仅恢复 水岸区"),
    409,
  );
  assert.equal(denial.error.code, "FLEET_STOP_UNCONFIRMED");
  await admin.getByLabel(/已核实 花园区/).check();
  await act(admin, "releaseFleetIncident", button(admin, "仅恢复 花园区"));
  await admin.getByText("本区已单独恢复，其余区域仍保持隔离。").waitFor();
  await card(admin, "gw-meadow").getByText("在线", { exact: true }).waitFor();
  await card(admin, "gw-pond").getByText("隔离待签收，需现场确认").waitFor();
  const finance = await login("finance", 1440);
  await finance.close();
  assert.deepEqual(errors, []);
  console.log(
    "Protection Chrome passed · shared water, offline stop, acknowledgement, per-zone recovery and roles at 1280/1440",
  );
} finally {
  process.chdir(work);
  await browser?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
