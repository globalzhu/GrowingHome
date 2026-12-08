import { openWorkspace } from "./workspace-nav";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type Page } from "playwright-core";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { nonce, sha, DAY, day } from "../../services/api/base";
import { dispatchAnniversaries } from "../../services/api/anniversaries";
import { dispatchNotifications } from "../../services/api/notifications";
import { child } from "../../services/worker/gateway";

const evidence = process.env.GH_LIFECYCLE_EVIDENCE === "1";
const dir = await mkdtemp(join(tmpdir(), "gh-family-lifecycle-"));
const now = Date.parse(day(Date.now()) + "T12:00:00Z");
const birthday = new Date(now);
birthday.setUTCFullYear(birthday.getUTCFullYear() - 4);
const db = await database();
const env = {
  now: () => now,
  mediaBase: "",
  local: true,
  secret: nonce(),
  mail: async () => {
    throw new Error("Unexpected external email");
  },
  staffKeys: { keeper: nonce(), admin: nonce(), operations: nonce() },
};
const app = await server(db, env, dir);
let chrome: Browser | undefined, site: ChildProcess | undefined;
try {
  if (evidence) await mkdir("docs/evidence", { recursive: true });
  await child(
    ".tools/py312/bin/python",
    [
      "-c",
      "from media import frame, ROOT; frame('pip', 0).save(ROOT / 'poster-pip.png')",
    ],
    "",
    { ...process.env, GH_MEDIA_DIR: dir, PYTHONPATH: "services/worker" },
    30000,
  );
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  env.mediaBase = host + "/media";
  const owner = nonce(),
    token = nonce(),
    nickname = "测试家人不应公开";
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,created_ms,guest) values($1,$2,$3,false)",
      [owner, nickname, now - DAY],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values('qa',$1,$2,$2,$3,$3)",
      [owner, sha(token), now + DAY],
    );
  });
  async function member(path: string, body?: object, status = 200) {
    const r = await fetch(host + "/api/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
        "idempotency-key": "lifecycle-" + path,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const v = await r.json();
    assert.equal(r.status, status, path + ": " + JSON.stringify(v.error));
    return v;
  }
  const { certificate } = await member("pets/pip/adopt", { agreement: true });
  assert.ok(certificate);
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const options = {
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    timezoneId: "UTC",
    reducedMotion: "reduce" as const,
  };
  const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
  const pip = (page: Page) =>
    page.locator("section").filter({
      has: page.getByRole("heading", { name: "Pip", exact: true }),
    });
  async function login(role: keyof typeof env.staffKeys) {
    // Each login gets its own cookie jar, with no privilege carried across roles.
    const page = await browser.newPage({
      ...options,
      viewport: { width: 1280, height: 920 },
    });
    page.setDefaultTimeout(10000);
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(env.staffKeys[role]);
    await button(page, "进入工作台").click();
    await button(page, "退出").waitFor();
    return page;
  }
  async function fits(page: Page) {
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      page.url() + " overflows at " + page.viewportSize()?.width + "px",
    );
  }
  const keeper = await login("keeper"),
    home = pip(keeper);
  await openWorkspace(keeper, "小屋");
  const arrival = now - 800 * DAY;
  await home.getByText("记录住户里程碑", { exact: true }).click();
  await home.getByRole("combobox", { name: "事件" }).selectOption("arrival");
  await home
    .getByLabel("当地时间")
    .fill(new Date(arrival).toISOString().slice(0, 16));
  await home.getByRole("button", { name: "确认记录" }).click();
  await home.getByText("里程碑已记录", { exact: true }).waitFor();
  await home.getByText("记录住户里程碑", { exact: true }).click();
  await home.getByText("生日和入园周年", { exact: true }).click();
  await home.getByRole("button", { name: "查看登记日期" }).click();
  await home.getByLabel(/出生日期/).fill(day(birthday.getTime()));
  await home.getByRole("button", { name: "保存出生日期" }).click();
  await home.getByText("出生日期已保存。", { exact: true }).waitFor();
  await fits(keeper);
  await db.tx(async (sql) => {
    await dispatchAnniversaries(sql, now);
    await dispatchAnniversaries(sql, now);
    await dispatchNotifications(sql, now);
  });
  const { items: cards } = await member("pets/pip/anniversaries");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].kind, "birthday");
  assert.equal(cards[0].years, 4);
  assert.equal(cards[0].day, day(now));
  const { items: inbox } = await member("notifications?category=relationship");
  assert.equal(
    inbox.filter(
      (n: any) =>
        n.kind === "anniversary.birthday" &&
        n.ref === cards[0].id &&
        n.pet === "pip",
    ).length,
    1,
  );
  assert.deepEqual(await member("me/anniversaries/" + cards[0].id), cards[0]);

  const admin = await login("admin");
  await openWorkspace(admin, "认养管理");
  await admin.getByLabel("每人同时认养上限").fill("1");
  await button(admin, "保存认养上限").click();
  await admin
    .getByRole("heading", { name: "每人最多认养 1 只", exact: true })
    .waitFor();
  await fits(admin);
  assert.deepEqual(await member("me/adoption-quota"), {
    maximum: 1,
    used: 1,
    remaining: 0,
  });
  assert.equal(
    (await member("pets/moss/adopt", { agreement: true }, 409)).error.code,
    "ADOPTION_LIMIT",
  );

  const operations = await login("operations"),
    resident = pip(operations);
  await openWorkspace(operations, "离园管理");
  await resident.getByText("登记永久离园", { exact: true }).click();
  await resident.getByLabel("离园原因").selectOption("retired");
  const tribute =
    "谢谢 Pip 陪我们度过许多个午后。愿你在新家自在散步，安心晒太阳。";
  await resident.getByLabel("公开寄语").fill(tribute);
  const confirm = resident.getByLabel("输入住户名字以核对");
  await confirm.fill("Moss");
  const review = resident.getByRole("button", { name: "核对离园信息" });
  assert.equal(await review.isDisabled(), true);
  await confirm.fill("Pip");
  await review.click();
  await resident
    .getByRole("alert")
    .filter({ hasText: "此操作不可撤回" })
    .waitFor();
  assert.equal((await fetch(host + "/api/v1/pets/pip/memorial")).status, 404);
  await fits(operations);
  if (evidence)
    await resident.screenshot({
      path: "docs/evidence/departure-desk.png",
      animations: "disabled",
    });
  await resident.getByRole("button", { name: "确认永久离园" }).click();
  await resident.getByText("住户档案 · 已退休", { exact: true }).waitFor();
  await resident.getByText(tribute, { exact: true }).waitFor();
  await fits(operations);
  assert.deepEqual(await member("me/adoption-quota"), {
    maximum: 1,
    used: 0,
    remaining: 1,
  });
  assert.ok(
    (await member("me/adoptions")).items.some(
      (a: any) => a.pet === "pip" && a.certificate === certificate,
    ),
  );
  const publicResult = await fetch(host + "/api/v1/pets/pip/memorial");
  assert.equal(publicResult.status, 200);
  const memorial = await publicResult.json();
  assert.equal(memorial.name, "Pip");
  assert.equal(memorial.reason, "retired");
  assert.equal(memorial.tribute, tribute);
  assert.equal(memorial.departed_ms, now);
  assert.equal(memorial.arrival_ms, arrival);
  const noSecrets = (content: string) => {
    for (const secret of [owner, token, certificate, nickname, cards[0].id])
      assert.ok(
        !content.includes(secret),
        "Private family data on memorial page",
      );
    assert.doesNotMatch(content, /\b(?:user_id|owner_id|recorded_by)\b/);
  };
  noSecrets(JSON.stringify(memorial));

  const socket = net.createServer();
  await new Promise<void>((ok) => socket.listen(0, "127.0.0.1", ok));
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>((ok) => socket.close(() => ok()));
  site = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "apps/site",
      "--hostname",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    {
      env: {
        ...process.env,
        GH_API_ORIGIN: host,
        NEXT_TELEMETRY_DISABLED: "1",
        TZ: "UTC",
      },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const url = "http://127.0.0.1:" + port + "/memorial/pip";
  let ready = false;
  for (let n = 0; n < 60 && site.exitCode == null; n++) {
    if (
      await fetch(url)
        .then((r) => r.ok)
        .catch(() => false)
    ) {
      ready = true;
      break;
    }
    await sleep(250);
  }
  assert.ok(ready, "Built memorial page did not become available");
  const web = await browser.newPage(options);
  web.setDefaultTimeout(10000);
  await web.goto(url);
  await web.getByRole("heading", { name: /Pip/ }).first().waitFor();
  await web.getByText(tribute, { exact: false }).first().waitFor();
  const article = web.locator("article").filter({ hasText: tribute });
  await article
    .getByRole("img", { name: "Pip 的小屋留影" })
    .evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      if (!image.naturalWidth) throw new Error("Missing memorial photo");
    });
  for (const instant of [arrival, now]) {
    await article
      .locator('time[datetime="' + new Date(instant).toISOString() + '"]')
      .waitFor();
  }
  const visible = await article.innerText();
  assert.match(visible, /退休/);
  const [year, month, date] = day(now).split("-").map(Number);
  const calendar = new RegExp(
    year + "\\D{1,6}0?" + month + "\\D{1,6}0?" + date + "(?!\\d)",
  );
  assert.match(visible, calendar);
  await fits(web);
  noSecrets(await web.content());
  if (evidence)
    await web.screenshot({
      path: "docs/evidence/memorial-web.png",
      fullPage: true,
      animations: "disabled",
    });
  await web.goto("http://127.0.0.1:" + port + "/highlights/resident/pip");
  await web.waitForURL("**/memorial/pip");
  await web.getByRole("heading", { name: /Pip/ }).first().waitFor();
  assert.equal(
    (await web.goto("http://127.0.0.1:" + port + "/memorial/moss"))?.status(),
    404,
  );
  assert.equal(
    (await web.goto("http://127.0.0.1:" + port + "/moss"))?.status(),
    200,
  );
  await web.getByRole("heading", { name: /Moss/ }).first().waitFor();
  // Separate temporary fixture, with no production or shared preview changes.
  await db.tx(async (sql) => {
    await sql("update users set adult=true where id=$1", [owner]);
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('fern','grove','Fern','dog','garden','{}')",
    );
  });
  await member("pets/fern/adopt", { agreement: true });
  const blocked = await member(
    "pets/fern/real-adoption",
    { agreement: true },
    409,
  );
  assert.equal(blocked.error.code, "FEATURE_CLOSED");
  await openWorkspace(admin, "真正领养");
  await admin.getByLabel("模拟场地已通过领养资质核验").check();
  await button(admin, "开启领养演示").click();
  await button(admin, "关闭领养演示").waitFor();
  const fern = (p: Page) =>
    p
      .locator("section")
      .filter({ has: p.getByRole("heading", { name: "Fern", exact: true }) });
  await fern(admin).getByLabel("模拟来源与资格").selectOption("open");
  await fern(admin).getByRole("button", { name: "保存领养资格" }).click();
  await fern(admin)
    .getByText(/犬.*可受理/)
    .waitFor();
  assert.equal(
    (await member("pets/fern/real-adoption", { agreement: true })).state,
    "submitted",
  );
  await openWorkspace(operations, "真正领养");
  const placement = fern(operations);
  await placement.getByLabel(/核对当地领养流程/).check();
  await placement.getByRole("button", { name: "通过模拟审核" }).click();
  await placement.getByLabel(/核实领养手续/).check();
  const finish = placement.getByRole("button", {
    name: "确认模拟交接并办理离园",
  });
  assert.ok(await finish.isDisabled());
  await placement.getByLabel("输入住户名字确认交接").fill("Fern");
  await fits(operations);
  await finish.click();
  await placement.getByText(/犬.*已离园/).waitFor();
  assert.equal(
    (await member("pets/fern/real-adoption")).applications[0].state,
    "completed",
  );
  assert.equal((await member("pets/fern/memorial")).reason, "adopted");
  console.log(
    "Local placement passed: closed by default, rescue eligibility, review and verified handoff, automatic departure.",
  );
  console.log(
    "1280px staff and 390px public family lifecycle passed: birthday card, adoption limit, reviewed retirement, retained certificate, released quota and private-data-free memorial.",
  );
} finally {
  await chrome?.close();
  site?.kill("SIGTERM");
  await app.close();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
