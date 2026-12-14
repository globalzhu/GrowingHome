// Volatile database only. Forward the fixture port exclusively under a temporary HTTPS prefix.
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { uploadTrialMedia } from "../../services/api/trial-media";
import { database } from "../../services/api/db";
import { nonce } from "../../services/api/base";
import { server } from "../../services/api/server";
import { seedScaleCatalog } from "./catalog-scale-data";

import { publicationBrowser } from "./trial-publication-browser";
let publicationStep: ReturnType<typeof publicationBrowser> | undefined;
const origin = "https://petgrowing.com",
  fixture = process.env.GH_UI_FIXTURE_ID ?? randomUUID(),
  password = nonce();
assert.match(fixture, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const checkOnly = process.argv.includes("--check");
const publicationUI = process.argv.includes("--publication-ui");
const photoAvatar = process.argv.includes("--photo-avatar");
const avatarRequests = { saves: 0, reads: 0 };
const remoteAlbums = process.argv.includes("--albums");
const scaled = process.argv.includes("--scale");
const requests = {
  first: 0,
  following: 0,
  unbounded: 0,
  memberFull: 0,
  searches: 0,
  searchMore: 0,
  patches: 0,
  maxPatchBytes: 0,
};
const port = Number(process.env.GH_UI_FIXTURE_PORT ?? 4186);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
const root = ".tools/mobile-ui-fixture" + (port === 4186 ? "" : "-" + port);
const out = checkOnly ? root + "/check-" + fixture : root;
await mkdir(out, { recursive: true, mode: 0o700 });
let elapsed = 0;
const db = await database();
const opening = "infra/checks/fixtures/editorial.mp4";
const fixtureClip = await uploadTrialMedia(out, "mp4", (await readFile(opening)).toString("base64"));
await db.tx(async sql => {
  await sql("update gh_trial_pets set content=jsonb_set(content,'{clip}',to_jsonb($1::text)) where content->>'format'='video'",[fixtureClip.name]);
  await sql(`update gh_trial_pets set content=jsonb_set(content,'{sound}','{"mode":"preset","preset":"nest"}'::jsonb) where content->>'format'='album'`);
});
const app = await server(
  db,
  {
    local: false,
    singleRoom: true,
    now: () => Date.now() + elapsed,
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
  const path = req.url?.startsWith(prefix + "/")
    ? req.url.slice(prefix.length)
    : req.url;
  // Explicit opt-in for the simulator seeded with a project image. Keep
  // counters only, never retain a copy of the body or the authorization.
  if (photoAvatar && req.method === "GET" && req.url === prefix + "/avatar-check") {
    res.writeHead(200, {
      "content-type": "application/json", "cache-control": "no-store", "x-trial-fixture": fixture,
    }).end(JSON.stringify(avatarRequests));
    return;
  }
  if (scaled && req.method === "GET" && req.url === prefix + "/page-counts") {
    res
      .writeHead(200, {
        "content-type": "application/json",
        "x-trial-fixture": fixture,
      })
      .end(JSON.stringify(requests));
    return;
  }
  if (publicationStep && req.method === "POST" && req.url?.startsWith(prefix + "/publication-step/")) {
    void publicationStep(req.url.slice((prefix + "/publication-step/").length)).then(ids => {
      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify(ids));
    }).catch(error => { console.error(error); res.writeHead(500).end(); });
    return;
  }
  if (!path?.startsWith("/app/v1/")) {
    res.writeHead(404).end();
    return;
  }
  if (scaled && req.method === "GET") {
    const url = new URL(path, base);
    if (url.pathname === "/app/v1/feed") {
      if (url.searchParams.get("limit") !== "24") requests.unbounded++;
      else if (url.searchParams.has("after")) requests.following++;
      else requests.first++;
    }
    if (url.pathname === "/app/v1/search") {
      requests.searches++;
      if (url.searchParams.has("after")) requests.searchMore++;
    }
    if (
      url.pathname === "/app/v1/home" &&
      !url.searchParams.has("limit") &&
      req.headers["x-gh-catalog"] !== "window-v1"
    )
      requests.memberFull++;
  }
  const forward = () => {
    const stream = request(
      base + path,
      {
        method: req.method,
        headers: { ...req.headers, host: "petgrowing.com" },
      },
      (r) => {
        if (photoAvatar && r.statusCode === 200 && req.url?.startsWith(prefix + "/") &&
            req.headers.authorization?.startsWith("Bearer ")) {
          if (req.method === "POST" && path === "/app/v1/account/avatar") avatarRequests.saves++;
          if (req.method === "GET" && path.startsWith("/app/v1/account/avatar/") &&
              r.headers["content-type"]?.startsWith("image/jpeg")) {
            r.on("end", () => { avatarRequests.reads++; });
          }
        }
        if (
          scaled &&
          req.headers["x-gh-catalog"] === "window-v1" &&
          (path === "/app/v1/interact" || path === "/app/v1/read") &&
          r.statusCode === 200
        ) {
          requests.patches++;
          let bytes = 0;
          r.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
          });
          r.on("end", () => {
            requests.maxPatchBytes = Math.max(requests.maxPatchBytes, bytes);
          });
        }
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
  else if (scaled && path === "/app/v1/search?q=qzx") setTimeout(forward, 3500);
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
  async function save(
    trigger = editor.getByRole("button", { name: "保存发布状态与内容" }),
  ) {
    await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/admin/v1/mobile-trial" &&
          r.request().method() === "GET",
      ),
      trigger.click(),
    ]);
  }
  await save();
  assert.equal(
    await editor.getByLabel("标题", { exact: true }).inputValue(),
    marker,
  );
  await page.screenshot({ path: out + "/pc-editor.png" });
  await page.getByLabel("生成单次码数量").fill("18");
  await page.getByRole("button", { name: "签发邀请码" }).click();
  const codes = (await page.locator(".trial-editor output").innerText()).match(
    /[0-9A-F]{16}/g,
  );
  assert.ok(codes?.length === 18 && new Set(codes).size === 18);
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
  const ownerCode = codes.shift()!;
  const owner = await register(ownerCode, "owner"),
    neutral = await register(codes.shift()!, "neutral");
  await editor.getByLabel("查找注册用户（昵称或公开 ID）").fill(owner.id);
  await editor
    .getByRole("combobox", { name: /^认养人/ })
    .selectOption(owner.id);
  await save();
  await page.screenshot({
    path: out + "/pc-adoption.png",
    mask: [page.locator(".trial-editor output")],
  });
  await page.getByRole("button", { name: /小锦 · 东部锦龟/ }).click();
  await editor.getByLabel("开放认养").check();
  await save();
  if (checkOnly) {
    const table = page.getByRole("table");
    await table
      .getByRole("cell", { name: "已用", exact: true })
      .first()
      .waitFor();
    const retired = codes.shift()!;
    const row = table.getByRole("row").filter({ hasText: retired.slice(-6) });
    await row.getByRole("button", { name: "停用" }).click();
    await row.getByRole("cell", { name: "已停用" }).waitFor();
    for (const [i, invite] of [ownerCode, retired].entries()) {
      const rejected = await page.request.post(base + "/app/v1/register", {
        headers: { Host: "petgrowing.com", Origin: origin },
        data: {
          username: `unavailable-${i}@example.invalid`,
          password: "Test-" + nonce() + "8",
          invite,
        },
      });
      assert.equal(rejected.status(), 422);
      assert.equal((await rejected.json()).code, "INVITE");
    }

    const publicRead = (path: string, headers: Record<string, string> = {}) =>
      page.request.get(base + "/app/v1/" + path, {
        headers: { Host: "petgrowing.com", ...headers },
      });
    const title = "隔离验收短视频";
    async function publishedWork(workTitle = title) {
      const response = await publicRead("feed");
      assert.equal(response.status(), 200);
      const feed = await response.json();
      return feed.groups.find(
        (work: { title?: string }) => work.title === workTitle,
      );
    }
    const newVideo = page
      .locator("details")
      .filter({ has: page.getByText("添加作品", { exact: true }) });
    await newVideo.locator("summary").click();
    const subject = await newVideo.getByLabel("关联爱宠").inputValue();
    await newVideo.getByLabel("视频标题").fill(title);
    await newVideo
      .getByLabel("视频介绍及素材署名")
      .fill("本机隔离验收，使用随包测试短片。");
    await newVideo
      .getByLabel("视频文件")
      .setInputFiles("apps/ios/GrowingHome/Bloom.mp4");
    await newVideo.getByText("已选视频").waitFor();
    await save(newVideo.getByRole("button", { name: "保存视频" }));
    assert.equal(await publishedWork(), undefined);
    const existing = page
      .locator("details")
      .filter({ has: page.locator("summary").filter({ hasText: title }) });
    await existing.locator("summary").click();
    await existing.getByLabel("声音来源").selectOption("preset");
    await existing.getByLabel("内置曲目").selectOption("tide");
    const tune = existing.locator("audio");
    await tune.evaluate(async (el:HTMLAudioElement) => { await el.play(); el.pause(); });
    await existing.getByLabel("在手机展示").check();
    await save(existing.getByRole("button", { name: "保存视频" }));
    const work = await publishedWork();
    assert.ok(
      work &&
        work.petId === subject &&
        /^asset-[a-f0-9]{64}\.mp4$/.test(work.clip),
    );
    const asset = "assets/" + work.clip;
    const firstBytes = await publicRead(asset, { Range: "bytes=0-23" });
    assert.equal(firstBytes.status(), 206);
    assert.equal((await firstBytes.body()).toString("ascii", 4, 8), "ftyp");
    await editor.getByLabel("发布至移动端").uncheck();
    await save();
    assert.equal(await publishedWork(), undefined);
    assert.equal((await publicRead(asset)).status(), 404);
    const albumTitle = "隔离验收饲养图记";
    await editor.getByLabel("内容形式").selectOption("album");
    await editor.getByLabel("声音来源").selectOption("original");
    await editor.getByLabel("声音来源").selectOption("preset");
    assert.equal(await editor.getByLabel("内置曲目").inputValue(), "willow");
    await editor.getByLabel("标题", { exact: true }).fill(albumTitle);
    await editor.getByLabel("声音来源").selectOption("custom");
    await editor.getByLabel(/自定义音轨（/).setInputFiles("services/api/media/presets/preset-morning.m4a");
    await editor.getByRole("button",{name:"试听",exact:true}).click();
    await editor.locator("audio").evaluate(async (el:HTMLAudioElement) => {await el.play(); el.pause();});
    await editor
      .getByLabel(/上传第 1 页图片/)
      .setInputFiles("apps/ios/GrowingHome/BloomDusk.jpg");
    await editor
      .getByRole("option", { name: "已上传图片" })
      .first()
      .waitFor({ state: "attached" });
    const photo = await editor.getByLabel("第 1 页插画").inputValue();
    assert.match(photo, /^asset-[a-f0-9]{64}\.jpg$/);
    await editor.getByLabel("图说").first().fill("第一张观察记录");
    await editor.getByRole("button", { name: "添加一页" }).click();
    await editor.getByLabel("图说").last().fill("最新观察记录");
    await editor.getByLabel("发布至移动端").check();
    await save();
    const album = await publishedWork(albumTitle);
    assert.equal(album.id, subject);
    assert.equal(album.format, "album");
    assert.match(album.audio, /^asset-[a-f0-9]{64}\.m4a$/);
    assert.equal((await publicRead("assets/"+album.audio)).status(),200);
    assert.deepEqual(album.pages[0], { image: photo, text: "第一张观察记录" });
    assert.equal(album.pages.at(-1).text, "最新观察记录");
    const thumbnail = await publicRead("assets/" + photo, {
      Range: "bytes=0-2",
    });
    assert.equal(thumbnail.status(), 206);
    assert.equal((await thumbnail.body()).toString("hex"), "ffd8ff");
    console.log(
      "PASS · PC multi-page photo upload and captions published on the correct pet",
    );
    assert.equal((await publishedWork()).id, work.id);
    await existing.locator("summary").click();
    await existing.getByLabel("在手机展示").uncheck();
    await save(existing.getByRole("button", { name: "保存视频" }));
    assert.equal(await publishedWork(), undefined);
    assert.equal((await publicRead(asset)).status(), 404);
    console.log(
      "PASS · used and disabled invitations rejected; PC video upload, draft, publish, parent visibility, asset Range and withdrawal",
    );
  }
  let scale: { last: string; next: string } | undefined;
  if (scaled || remoteAlbums) {
    const headers = { Host: "petgrowing.com", Origin: origin };
    const login = await page.request.post(base + "/admin/v1/auth/login", {
      headers,
      data: { role: "admin", password },
    });
    assert.equal(login.status(), 200);
    const staff = {
      ...headers,
      Cookie: login.headers()["set-cookie"].split(";")[0],
      "x-csrf-token": (await login.json()).csrf,
    };
    async function asset(format: "mp4" | "jpg", file: string) {
      const data = await readFile("apps/ios/GrowingHome/" + file);
      const res = await page.request.post(base + "/admin/v1/trial-media", {
        headers: staff,
        data: { format, data: data.toString("base64") },
      });
      assert.equal(res.status(), 200);
      return (await res.json()).name as string;
    }
    if (remoteAlbums) {
      const pages = await Promise.all(
        ["OpeningAquarium.jpg", "BloomDusk.jpg", "BloomPoster.jpg"].map(
          async (file, i) => ({
            image: await asset("jpg", file),
            text: `水边观察 ${i + 1}`,
          }),
        ),
      );
      await db.tx((sql) =>
        sql(
          "update gh_trial_pets set content = content || jsonb_build_object('format','album','pages',$1::jsonb) where id in ('painted-1','painted-2')",
          [JSON.stringify(pages)],
        ),
      );
    }
    if (scaled) {
      const clip = await asset("mp4", "Bloom.mp4"),
        poster = await asset("jpg", "BloomDusk.jpg");
      await db.tx((sql) => seedScaleCatalog(sql, clip, poster, Date.now()));
      const read = async (after?: string) => {
        const resp = await page.request.get(
          base +
            "/app/v1/feed?limit=24" +
            (after ? "&after=" + encodeURIComponent(after) : ""),
          { headers },
        );
        assert.equal(resp.status(), 200);
        const batch = await resp.json();
        assert.equal(batch.groups.length, 24);
        assert.ok(batch.nextCursor);
        return batch;
      };
      const first = await read(),
        second = await read(first.nextCursor);
      scale = { last: first.groups.at(-1).id, next: second.groups[0].id };
    }
  }
  const phoneInvites = codes.splice(Math.floor(codes.length / 2));
  for (const [index, invite] of codes.entries()) {
    await writeFile(
      out + (index === 0 ? "/fixture.json" : "/fixture-" + index + ".json"),
      JSON.stringify({
        fixture,
        invite,
        phoneInvite: phoneInvites[index],
        scale,
        owner,
        neutral,
      }),
      { mode: 0o600 },
    );
  }
  assert.ok(await editor.getByLabel("开放认养").isChecked());
  if (checkOnly) {
    const day = 86_400_000;
    const cookie = (await page.context().cookies()).find(
      (v) => v.name === "gh_staff",
    );
    assert.ok(
      cookie?.httpOnly && cookie.secure && cookie.sameSite === "Strict",
    );
    elapsed = 7 * day - 3600_000;
    await page.reload();
    await page.getByRole("heading", { name: "邀请码使用记录" }).waitFor();
    elapsed = 7 * day + 1000;
    const [expired] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/admin/v1/auth/session")),
      page.reload(),
    ]);
    assert.equal(expired.status(), 401);
    await page.locator('input[type="password"]').waitFor();
    console.log(
      "PASS · PC production-shaped Secure session survives refresh before 7 days and expires at the server after 7 days",
    );
  }
  if (publicationUI) {
    publicationStep = publicationBrowser(page, base, opening);
    console.log("READY · isolated publication browser");
    await new Promise<void>(resolve => { process.once("SIGTERM", resolve); });
  }
  await page.unrouteAll({ behavior: "wait" });
  console.log("READY · isolated PC published title and issued invite");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (checkOnly || publicationUI || process.exitCode) {
    await app.close();
    bridge.close();
    await db.close();
  }
}
