import { workspaceLanding, openWorkspace } from "./workspace-nav";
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
import { Worker } from "../../services/worker/worker";
import { child } from "../../services/worker/gateway";
const dir = await mkdtemp(join(tmpdir(), "gh-plaza-")),
  db = await database();
await child(
  ".tools/py312/bin/python",
  ["services/worker/media.py", "fixtures"],
  "",
  { ...process.env, GH_MEDIA_DIR: dir },
  120000,
);
let now = Date.parse("2026-12-07T17:59:00Z");
const env = {
  now: () => now,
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
  await request("pets/pip/pat", {});
  const photo = await request("pets/pip/snapshots", {
    camera: "wide",
    frame: "garden",
    sticker: "none",
  });
  const caption = "刚进小屋的时候，Pip 正好抬起头。把这一刻留在这里。";
  const pending = await request("posts", {
    body: caption,
    pet: "pip",
    photo_id: photo.id,
  });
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
    await workspaceLanding(desk, role);
  }
  async function width(p: typeof desk) {
    assert.ok(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await login("keeper");
  await openWorkspace(desk, "亲友团");
  await card.getByLabel("公告内容").fill("今天请给 Pip 多一点安静的休息时间。");
  await card.getByRole("button", { name: "发布并置顶" }).click();
  await card.getByRole("button", { name: "撤下公告" }).waitFor();
  assert.match((await request("pets/pip/family")).announcement.body, /休息/);
  await card.getByText("陪伴周榜", { exact: true }).click();
  await card.getByText(/青苔 · 2 陪伴值/).waitFor();
  await width(desk);
  if (process.env.GH_COMMUNITY_EVIDENCE)
    await card.screenshot({ path: "docs/evidence/circle-keeper.png" });
  await openWorkspace(desk, "官方动态");
  await card.getByLabel("动态类型").selectOption("diary");
  await card.getByLabel("正文").fill("午后的小屋很安静。");
  await card.getByRole("button", { name: "发布官方动态" }).click();
  await card.getByRole("button", { name: "撤下动态" }).waitFor();
  assert.equal(
    (await request("feed?scope=official")).items[0].official,
    "keeper",
  );
  await button("退出").click();
  await button("进入工作台").waitFor();
  await login("operations");
  await openWorkspace(desk, "亲友团");
  await card.getByText(/^本周目标.*已锁定/).waitFor();
  await card.getByText(/下周目标 · 2026-12-14/).click();
  assert.equal(await card.getByLabel("下周目标项目").count(), 0);
  await card.getByLabel("下周目标次数").fill("15");
  await card.getByRole("button", { name: "保存下周目标" }).click();
  await card.getByText(/下周目标.*摸摸 15 次/).waitFor();
  await width(desk);
  assert.equal((await request("pets/pip/family")).goal.kind, "pat");
  await openWorkspace(desk, "内容审核");
  await desk.getByText(caption).waitFor();
  assert.ok(await button("审核通过").isDisabled());
  await button("预览附件").click();
  await desk.locator("img.review-media").waitFor();
  await desk.waitForFunction(
    () =>
      document.querySelector<HTMLImageElement>("img.review-media")
        ?.naturalWidth === 480,
  );
  await width(desk);
  if (process.env.GH_COMMUNITY_EVIDENCE)
    await desk.screenshot({
      path: "docs/evidence/community-review.png",
      fullPage: true,
    });
  await button("审核通过").click();
  await desk.getByText("暂无记录").waitFor();
  const publicView = await browser.newPage({ viewport, locale: "zh-CN" });
  for (let i = 0; i < 100; i++) {
    if (site.exitCode !== null) throw Error("Next.js exited early");
    try {
      await fetch(base);
      break;
    } catch {
      await sleep(100);
    }
  }
  const page = await publicView.goto(base + "/post/" + pending.id);
  assert.equal(page?.status(), 200);
  await publicView.getByText(caption).waitFor();
  const markup = await publicView.content();
  for (const secret of [owner, photo.id, "localtest@example.test", token])
    assert.ok(!markup.includes(secret));
  await publicView.waitForFunction(() =>
    [...document.images].some((i) => i.naturalWidth === 480),
  );
  await width(publicView);
  if (process.env.GH_COMMUNITY_EVIDENCE)
    await publicView.screenshot({
      path: "docs/evidence/community-web.png",
      fullPage: true,
    });
  await request("me/snapshots/" + photo.id, undefined, "DELETE");
  assert.equal((await publicView.reload())?.status(), 404);
  assert.ok(!(await publicView.content()).includes(caption));
  // Create a simulated, silent 24-second receipt and verify the staff-only preview,
  // the public player and revocation through the same workflow as a member.
  const supportsH264 = await desk.evaluate(
    () =>
      !!document
        .createElement("video")
        .canPlayType('video/mp4; codecs="avc1.42E01E"'),
  );
  if (supportsH264) {
    const plan = (await request("pets/pip/planned-meals")).items.find(
      (m: { can_join: boolean }) => m.can_join,
    );
    assert.equal(plan.id, "pip-2026-12-07-meal");
    const join = "planned-meals/" + plan.id + "/join";
    assert.equal((await request(join, {})).joined, true);
    assert.equal((await request(join, {})).participants, 1);
    now = plan.due_ms;
    const worker = new Worker(
      db,
      env,
      async () => ({ status: "served", units: 1 }),
      async (job, names, pet) =>
        JSON.parse(
          await child(
            ".tools/py312/bin/python",
            ["services/worker/media.py", "clip"],
            JSON.stringify({ job, names, pet }),
            { ...process.env, GH_MEDIA_DIR: dir },
            60000,
          ),
        ),
    );
    await worker.tick();
    const receipt = (await request("me/receipts")).items[0];
    assert.equal(receipt.kind, "video");
    const witnessed = (await request("pets/pip/planned-meals")).items.find(
      (m: { id: string }) => m.id === plan.id,
    );
    assert.equal(witnessed.receipt_id, receipt.id);
    assert.equal(
      (await db.tx((sql) => sql("select id from orders"))).length,
      0,
    );
    assert.equal(
      (
        await db.tx((sql) =>
          sql("select id from jobs where slot=$1", [plan.id]),
        )
      ).length,
      1,
    );
    const clip = await request("posts", {
      body: "一起见证 Pip 的晚餐。",
      pet: "pip",
      receipt_id: receipt.id,
    });
    await button("刷新").click();
    await button("预览附件").click();
    const player = desk.locator("video.review-media");
    await player.waitFor();
    assert.ok(await button("审核通过").isDisabled());
    await player.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      v.playbackRate = 8;
      await v.play();
    });
    await desk.waitForFunction(
      () =>
        document.querySelector<HTMLVideoElement>("video.review-media")?.ended,
      undefined,
      { timeout: 20000 },
    );
    assert.equal(
      Math.round(await player.evaluate((v: HTMLVideoElement) => v.duration)),
      24,
    );
    await button("审核通过").click();
    await desk.getByText("暂无记录").waitFor();
    assert.equal(
      (await publicView.goto(base + "/post/" + clip.id))?.status(),
      200,
    );
    const published = publicView.locator("video");
    await published.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      await v.play();
    });
    await publicView.waitForFunction(() => {
      const v = document.querySelector("video");
      return v && v.currentTime > 0.15 && v.videoWidth === 480;
    });
    const src = await published.evaluate((v: HTMLVideoElement) => v.src);
    const encoder = highlightEncoder(".tools/py312/bin/python", dir);
    const highlights = new HighlightWorker(db, env.now, {
      ...encoder,
      scan: async () => [],
    });
    // Several residents share the same dinner time. Drain the real encoder
    // queue up to this post, independent of UUID ordering between candidates.
    let candidate = false;
    for (let i = 0; i < 8 && !candidate; i++) {
      await highlights.tick();
      candidate = await db.tx(
        async (sql) =>
          (
            await sql(
              "select id from available_highlights where kind='receipt' and post_id=$1 and state='pending'",
              [clip.id],
            )
          ).length === 1,
      );
    }
    assert.ok(
      candidate,
      "The witnessed meal video must reach the review queue.",
    );
    await openWorkspace(desk, "精彩瞬间");
    const row = desk.locator("section").filter({ hasText: "公开回执" });
    await row.getByRole("button", { name: "预览候选片" }).click();
    await row.locator("video").evaluate(async (v: HTMLVideoElement) => {
      await v.play();
    });
    await row.getByLabel("短片标题").fill("午餐后的好时光");
    await row.getByRole("button", { name: "发布到精彩瞬间" }).click();
    await row.getByRole("button", { name: "撤下短片" }).waitFor();
    const film = (await request("highlights")).items[0];
    assert.equal(film.kind, "receipt");
    assert.equal(film.duration_ms, 24000);
    const short = await browser.newPage({ viewport });
    await short.goto(base + "/highlights");
    await short.waitForFunction(() => {
      const v = document.querySelector("video");
      return v && v.currentTime > 0 && Math.round(v.duration) === 24;
    });
    await request("posts/" + clip.id, undefined, "DELETE");
    await short.getByRole("button", { name: "刷新短片" }).click();
    await short.getByText("暂时没有公开短片").waitFor();
    for (const url of [film.video_url, film.low_url, film.poster])
      assert.equal(
        (await fetch(url, { headers: { Range: "bytes=0-99" } })).status,
        404,
      );
    await short.close();
    await openWorkspace(desk, "内容审核");
    await desk.getByText("暂无记录").waitFor();
    console.log(
      "Public receipt shown in portrait highlights. Withdrawing the original post removed all variants and the poster.",
    );
    assert.equal(
      (await fetch(src, { headers: { range: "bytes=0-20" } })).status,
      404,
    );
    assert.equal((await publicView.reload())?.status(), 404);
    console.log(
      "A 24-second simulated receipt played through staff review and public sharing. Subsequent range requests returned 404 after withdrawal.",
    );
  } else {
    console.log("H.264 unavailable on this browser. Photo review only.");
  }
  await request("posts", { pet: "pip", body: "call me at 555-123-4567" });
  await button("刷新").click();
  await desk.getByText("联系方式", { exact: true }).waitFor();
  await desk.getByText("限制发言").click();
  await desk.getByLabel("处置原因").fill("反复索取联系方式");
  await button("确认禁言").click();
  await desk.getByText(/已禁言至/).waitFor();
  await button("拒绝发布").click();
  await desk.getByText("暂无记录").waitFor();
  await openWorkspace(desk, "禁言管理");
  await button("解除禁言").click();
  await desk.getByText("暂无记录").waitFor();
  const audit = await db.tx((sql) => sql("select action from audit"));
  for (const a of [
    "pinCircle",
    "setCircleGoal",
    "officialPost",
    "reviewAttachment",
    "moderate",
    "muteMember",
    "unmuteMember",
  ])
    assert.ok(audit.some((r) => r.action === a));
  console.log(
    "1280px staff and 390px public: pinned a circle note, checked its ranking, published a keeper post, previewed and approved a photo, verified the shared page and revocation, muted and restored a member. All writes audited.",
  );
} finally {
  await browser.close();
  site.kill("SIGTERM");
  await app.close();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
