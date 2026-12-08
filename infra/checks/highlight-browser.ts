import { openWorkspace } from "./workspace-nav";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { nonce, sha, DAY } from "../../services/api/base";
import {
  HighlightWorker,
  highlightEncoder,
} from "../../services/worker/highlights";
import { child } from "../../services/worker/gateway";
const dir = await mkdtemp(join(tmpdir(), "gh-films-")),
  db = await database();
await child(
  ".tools/py312/bin/python",
  ["services/worker/media.py", "fixtures"],
  "",
  { ...process.env, GH_MEDIA_DIR: dir },
  120000,
);
const env = {
  now: Date.now,
  mediaBase: "",
  local: true,
  secret: nonce(),
  mail: async () => {},
  staffKeys: { keeper: nonce(), operations: nonce() },
  snapshot: async () =>
    (await readFile(join(dir, "poster-pip.png"))).toString("base64"),
};
const app = await server(db, env, dir);
await app.listen(0, "127.0.0.1");
const host = await app.getUrl();
env.mediaBase = host + "/media";
const sock = net.createServer();
await new Promise<void>((ok) => sock.listen(0, "127.0.0.1", ok));
const port = (sock.address() as net.AddressInfo).port;
await new Promise<void>((ok) => sock.close(() => ok()));
const site = spawn(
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
    env: { ...process.env, GH_API_ORIGIN: host, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
const base = "http://127.0.0.1:" + port;
const browser = await chromium.launch({
  headless: true,
  ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
});
try {
  const token = nonce(),
    owner = nonce();
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,email,created_ms,guest) values($1,'青苔','localtest@example.test',$2,false)",
      [owner, env.now()],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values('qa',$1,$2,$2,$3,$3)",
      [owner, sha(token), env.now() + DAY],
    );
  });
  async function request(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
  ) {
    const r = await fetch(host + "/api/v1/" + path, {
      method,
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "idempotency-key": "camera",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 200, path);
    return await r.json();
  }
  await request("pets/pip/adopt", { agreement: true });
  const viewport = { width: 390, height: 844 };
  const desk = await browser.newPage({
    viewport: { width: 1280, height: 920 },
    locale: "zh-CN",
  });
  desk.setDefaultTimeout(8000);
  const button = (name: string) =>
    desk.getByRole("button", { name, exact: true });
  const card = desk
    .locator("section")
    .filter({ has: desk.getByRole("heading", { name: "Pip", exact: true }) });
  async function login(role: keyof typeof env.staffKeys) {
    await desk.goto(host + "/staff/");
    await desk.getByLabel("当班角色").selectOption(role);
    await desk.getByLabel("本地开发密码").fill(env.staffKeys[role]);
    await button("进入工作台").click();
    await button("退出").waitFor();
  }
  async function width(p: typeof desk) {
    assert.ok(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  const worker = new HighlightWorker(
    db,
    env.now,
    highlightEncoder(".tools/py312/bin/python", dir),
  );
  for (let i = 0; i < 3; i++) await worker.tick();
  assert.equal((await request("highlights")).items.length, 0);
  await login("operations");
  await openWorkspace(desk, "投票活动");
  await card.getByText("新建投票").click();
  await card.getByLabel("活动类型").selectOption("birthday");
  await card.getByLabel("投票问题").fill("生日会在哪个角落举办？");
  await card.getByLabel("选项 1").fill("花园");
  await card.getByLabel("选项 2").fill("树荫下");
  await card.getByRole("button", { name: "发布投票" }).click();
  await card.getByText("生日会在哪个角落举办？", { exact: true }).waitFor();
  const polls = await request("pets/pip/polls");
  assert.equal(polls.items.length, 1);
  await request("polls/" + polls.items[0].id + "/vote", { choice: 1 });
  await width(desk);
  console.log("1280px poll creation, adopter list and vote passed.");
  await openWorkspace(desk, "精彩瞬间");
  for (const [pet, title] of [
    ["Moss", "池边的午后"],
    ["Pip", "树下等风来"],
  ]) {
    const row = desk
      .locator("section")
      .filter({ has: desk.getByRole("heading", { name: pet, exact: true }) });
    await row.getByRole("button", { name: "预览候选片" }).click();
    const player = row.locator("video");
    await player.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await row.getByLabel("短片标题").fill(title);
    await width(desk);
    if (process.env.GH_HIGHLIGHT_EVIDENCE && pet === "Pip") {
      await player.scrollIntoViewIfNeeded();
      await row.screenshot({ path: "docs/evidence/highlight-desk.png" });
    }
    await row.getByRole("button", { name: "发布到精彩瞬间" }).click();
    await row.getByRole("button", { name: "撤下短片" }).waitFor();
  }
  const clips = (await request("highlights")).items;
  assert.equal(clips.length, 2);
  const web = await browser.newPage({
    viewport,
    locale: "zh-CN",
    reducedMotion: "reduce",
  });
  web.setDefaultTimeout(10000);
  for (let n = 0; n < 30; n++) {
    if (
      await fetch(base + "/highlights/feed")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await sleep(250);
  }
  await web.goto(base + "/highlights");
  const active = web.locator('section[aria-hidden="false"]');
  await active.getByText("树下等风来").waitFor();
  await web.waitForFunction(() => {
    const vs = document.querySelectorAll("video");
    return (
      vs.length === 2 &&
      !vs[0].paused &&
      vs[0].currentTime > 0 &&
      vs[1].paused &&
      vs[1].readyState >= 2
    );
  });
  await width(web);
  if (process.env.GH_HIGHLIGHT_EVIDENCE)
    await web.screenshot({ path: "docs/evidence/highlight-web.png" });
  await web.keyboard.press("ArrowDown");
  await active.getByText("池边的午后").waitFor();
  await web.waitForFunction(
    () =>
      [...document.querySelectorAll("video")].filter((v) => !v.paused)
        .length === 1,
  );
  await web.keyboard.press("ArrowUp");
  await active.getByText("树下等风来").waitFor();
  await active.getByRole("link", { name: /去看它/ }).click();
  await web.waitForURL("**/highlights/resident/pip");
  await web.getByRole("heading", { name: /Pip/ }).first().waitFor();
  await width(web);
  await web.goto(base + "/");
  await width(web);
  await web.getByRole("link", { name: "精彩瞬间", exact: true }).click();
  await web.waitForURL(base + "/highlights");
  await active.getByText("树下等风来").waitFor();
  await card.getByRole("button", { name: "撤下短片" }).click();
  await card.waitFor({ state: "detached" });
  await web.getByRole("button", { name: "刷新短片" }).click();
  await active.getByText("池边的午后").waitFor();
  assert.equal(await web.getByText("树下等风来").count(), 0);
  for (const key of ["poster", "video_url", "low_url"]) {
    const r = await fetch(clips[0][key], { headers: { Range: "bytes=0-127" } });
    assert.equal(r.status, 404);
  }
  console.log(
    "1280px staff and 390px public: reviewed and published two silent demo films, verified live H.264 playback, next preload, keyboard paging, resident CTA, homepage and stale URL revocation.",
  );
} finally {
  await browser.close();
  site.kill("SIGTERM");
  await app.close();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
