// Volatile database only. Forward the fixture port exclusively under a temporary HTTPS prefix.
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { database } from "../../services/api/db";
import { nonce } from "../../services/api/base";
import { server } from "../../services/api/server";

const origin = "https://petgrowing.com",
  fixture = process.env.GH_UI_FIXTURE_ID ?? randomUUID(),
  password = nonce();
assert.match(fixture, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const checkOnly = process.argv.includes("--check");
const port = Number(process.env.GH_UI_FIXTURE_PORT ?? 4186);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
const root = ".tools/mobile-ui-fixture" + (port === 4186 ? "" : "-" + port);
const out = checkOnly ? root + "/check-" + fixture : root;
await mkdir(out, { recursive: true, mode: 0o700 });
const db = await database();
const app = await server(
  db,
  {
    local: false,
    singleRoom: true,
    now: Date.now,
    secret: nonce(),
    staffKeys: { admin: password },
    mediaBase: "",
    mail: async () => {
      throw Error("Unexpected mail");
    },
  },
  out,
  { staffOrigin: origin, mobile: true },
);
await app.listen(0, "127.0.0.1");
const base = await app.getUrl();
const bridge = createServer((req, res) => {
  const prefix = "/trial-check/" + fixture;
  const path = req.url?.startsWith(prefix + "/") ? req.url.slice(prefix.length) : req.url;
  if (!path?.startsWith("/app/v1/")) {
    res.writeHead(404).end();
    return;
  }
  const forward = () => {
    const stream = request(
      base + path,
      {
        method: req.method,
        headers: { ...req.headers, host: "petgrowing.com" },
      },
      (r) => {
        res.writeHead(r.statusCode!, {
          ...r.headers,
          "x-trial-fixture": fixture,
        });
        r.pipe(res);
      },
    );
    stream.on("error", () => res.writeHead(502).end());
    req.pipe(stream);
  };
  if (req.headers["x-trial-delay"] === "timeout" && req.method === "GET")
    setTimeout(forward, 10500);
  else forward();
});
await new Promise<void>((resolve) =>
  bridge.listen(checkOnly ? 0 : port, "127.0.0.1", resolve),
);
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    locale: "zh-CN",
  });
  // Every browser request is fulfilled locally, including the Secure staff cookie.
  await page.route("**/*", async (route) => {
    const r = route.request(),
      url = new URL(r.url());
    if (url.origin !== origin) {
      await route.abort();
      return;
    }
    const headers = await r.allHeaders();
    if (r.method() !== "GET") headers.origin = origin;
    const response = await route.fetch({
      url: base + url.pathname + url.search,
      headers: { ...headers, host: url.host },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
  await page.goto(origin + "/staff/#mobile-trial");
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "进入工作台", exact: true }).click();
  const editor = page.locator(".trial-columns form");
  const marker = "来自 PC 的水边手记";
  await editor.getByLabel("首页介绍").fill("验收夹具-" + fixture.slice(0, 8));
  await editor.getByLabel("标题", { exact: true }).fill(marker);
  await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url().includes("/admin/v1/mobile-trial") &&
        r.request().method() === "GET",
    ),
    editor.getByRole("button", { name: "保存发布状态与内容" }).click(),
  ]);
  assert.equal(
    await editor.getByLabel("标题", { exact: true }).inputValue(),
    marker,
  );
  await page.screenshot({ path: out + "/pc-editor.png" });
  await page.getByLabel("生成单次码数量").fill("10");
  await page.getByRole("button", { name: "签发邀请码" }).click();
  const codes = (await page.locator(".trial-editor output").innerText()).match(
    /[0-9A-F]{16}/g,
  );
  assert.ok(codes?.length === 10 && new Set(codes).size === 10);
  async function register(invite: string, role: string) {
    const username = role + "-" + fixture.slice(0, 8) + "@example.invalid",
      pass = "Trial-" + nonce() + "3";
    const result = await page.request.post(base + "/app/v1/register", {
      headers: { Host: "petgrowing.com", Origin: origin },
      data: { username, password: pass, invite },
    });
    assert.equal(result.status(), 200);
    const data = await result.json();
    const nickname = role === "owner" ? "内测演示认养人" : "内测演示访客";
    await db.tx((sql) =>
      sql("update gh_trial_profiles set nickname=$1 where public_id=$2", [
        nickname,
        data.home.me.id,
      ]),
    );
    return {
      email: username,
      password: pass,
      id: data.home.me.id,
      nickname,
    };
  }
  const owner = await register(codes.shift()!, "owner"),
    neutral = await register(codes.shift()!, "neutral");
  await editor.getByLabel("查找注册用户（昵称或公开 ID）").fill(owner.id);
  await editor
    .getByRole("combobox", { name: /^认养人/ })
    .selectOption(owner.id);
  async function save() {
    await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().endsWith("/admin/v1/mobile-trial") &&
          r.request().method() === "GET",
      ),
      editor.getByRole("button", { name: "保存发布状态与内容" }).click(),
    ]);
  }
  await save();
  await page.screenshot({
    path: out + "/pc-adoption.png",
    mask: [page.locator(".trial-editor output")],
  });
  await page.getByRole("button", { name: /小锦 · 东部锦龟/ }).click();
  await editor.getByLabel("开放认养").check();
  await save();
  for (const [index, invite] of codes.entries()) {
    await writeFile(
      out + (index === 0 ? "/fixture.json" : "/fixture-" + index + ".json"),
      JSON.stringify({ fixture, invite, owner, neutral }),
      { mode: 0o600 },
    );
  }
  assert.ok(await editor.getByLabel("开放认养").isChecked());
  await page.unrouteAll({ behavior: "wait" });
  console.log("READY · isolated PC published title and issued invite");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (checkOnly || process.exitCode) {
    await app.close();
    bridge.close();
    await db.close();
  }
}
