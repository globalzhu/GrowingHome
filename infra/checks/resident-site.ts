// A standalone production build, disposable database and loopback Chromium.
// No development previews, credentials, media or databases are reused.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type Page } from "playwright-core";
import sharp from "sharp";
import { day, nonce, uuid } from "../../services/api/base";
import { operations } from "../../packages/contracts/operations";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "growinghome-resident-site-"));
const db = await database(),
  now = Date.parse("2026-12-10T19:15:00Z");
const staffKeys = { admin: nonce() };
const env = {
  now: () => now,
  secret: nonce(),
  mediaBase: "",
  staffKeys,
  local: true,
  mail: async () => {
    throw new Error("Unexpected external email");
  },
};
const app = await server(db, env, root);
let chrome: Browser | undefined, site: ChildProcess | undefined;
try {
  await app.listen(0, "127.0.0.1");
  const api = await app.getUrl();
  env.mediaBase = api + "/media";
  const dir = join(root, "apps/site");
  await mkdir(dir, { recursive: true });
  for (const path of ["app", "public", "tsconfig.json", "next.config.mjs"])
    await cp(join("apps/site", path), join(dir, path), { recursive: true });
  await cp("packages/contracts", join(root, "packages/contracts"), {
    recursive: true,
  });
  await cp("package.json", join(root, "package.json"));
  await symlink(resolve("node_modules"), join(root, "node_modules"), "dir");
  const run = (args: string[]) =>
    spawn(
      process.execPath,
      [resolve("node_modules/next/dist/bin/next"), ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          GH_API_ORIGIN: api,
          NEXT_TELEMETRY_DISABLED: "1",
          TZ: "UTC",
        },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
  const build = run(["build", "apps/site", "--webpack"]);
  assert.equal(
    (await once(build, "exit"))[0],
    0,
    "Temporary site build failed",
  );

  const spec = operations.staffLogin;
  const login = await fetch(api + spec.path, {
    method: spec.method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "admin", password: staffKeys.admin }),
  });
  assert.equal(login.status, 200);
  const { csrf } = await login.json(),
    cookie = login.headers.get("set-cookie")!.split(";")[0];
  async function staff(op: keyof typeof operations, id: string, body: object) {
    const s = operations[op];
    const response = await fetch(api + s.path.replace("{id}", id), {
      method: s.method,
      headers: {
        "content-type": "application/json",
        cookie,
        "x-csrf-token": csrf,
      },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, op + " " + JSON.stringify(result.error));
    return result;
  }
  const privateNote = "case-private-81@example.test",
    origin = "origin-hidden-99",
    inside = "internal-habitat-key";
  const intro = "傍晚喜欢在温暖的石头上晒背。";
  const basics = {
    name: "Moss",
    habitat: "pond",
    species: "turtle",
    breed: "水龟",
    sex: "female",
    birthday_est: "2023-02-13",
    arrival: "2024-04-19",
    origin,
    tags: ["安静", "爱晒背"],
    intro,
    revision: 1,
  };
  await staff("saveResident", "moss", basics);
  const photo = await sharp("apps/site/public/pond.svg").png().toBuffer();
  await sharp(photo).toFile(join(root, "poster-moss.png"));
  await staff("residentPhoto", "moss", {
    reviewed: true,
    revision: 2,
    photo_base64: photo.toString("base64"),
  });
  const save = (grams: number, at_ms: number, public_summary: string | null) =>
    staff("saveVetRecord", "moss", {
      kind: "weight",
      note: privateNote,
      at_ms,
      grams,
      public_summary,
      request_id: uuid(),
    });
  const shared = await save(758, now - 30000, "recorded");
  await save(9991, now - 10000, null);
  await db.tx(async (sql) => {
    await sql(
      "insert into habitats(id,zone_id,name,kind) values($1,'garden','QA','cat')",
      [inside],
    );
    await sql("insert into hoppers(pet) values('moss') on conflict do nothing");
    await sql(
      "insert into jobs(id,pet,slot,state,due_ms,created_ms,served_ms) values('served-secret','moss',$1,'served',$2,$2,$2)",
      ["moss-" + day(now) + "-meal", now - 4500000],
    );
    await sql(
      "insert into hopper_dispenses values('served-secret','moss',19,$1)",
      [now - 4500000],
    );
  });
  await staff("saveResident", "fern", {
    ...basics,
    name: "Fern",
    species: "cat",
    breed: "短毛猫",
    revision: 0,
    habitat: inside,
    intro: "爱在窗边打盹。",
    tags: ["慢热"],
  });
  const socket = net.createServer();
  await new Promise<void>((ok) => socket.listen(0, "127.0.0.1", ok));
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>((ok) => socket.close(() => ok()));
  site = run([
    "start",
    "apps/site",
    "--hostname",
    "127.0.0.1",
    "-p",
    String(port),
  ]);
  const base = "http://127.0.0.1:" + port;
  let ready = false;
  for (let i = 0; i < 100 && site.exitCode === null; i++) {
    if (
      await fetch(base + "/stories")
        .then((r) => r.ok)
        .catch(() => false)
    ) {
      ready = true;
      break;
    }
    await sleep(200);
  }
  assert.ok(ready, "Isolated Next server failed to start");
  chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  });
  const page = await chrome.newPage({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(10000);
  async function inspect(p: Page) {
    const html = await p.content();
    for (const secret of [
      privateNote,
      origin,
      inside,
      "served-secret",
      shared.id,
      "recorded_by",
      "request_digest",
      "birthday_est",
      "weight_min_g",
      "2023-02-13",
    ])
      assert.ok(!html.includes(secret), "Leaked " + secret);
    assert.doesNotMatch(html, /9991\s*克|grams[^0-9]{1,10}9991\b/);
    assert.ok(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
      "Page overflows",
    );
  }
  const capture = async (suffix: string) => {
    const output = process.env.GH_RESIDENT_SITE_EVIDENCE;
    if (output) {
      await mkdir(output, { recursive: true });
      await page.screenshot({
        path: join(output, suffix + ".png"),
        fullPage: true,
        animations: "disabled",
      });
    }
  };
  let avatar = "";
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const index = await page.goto(base + "/stories");
    assert.equal(index?.status(), 200);
    assert.match(index!.headers()["cache-control"], /no-store/);
    await page.getByRole("heading", { name: /Fern/ }).waitFor();
    await inspect(page);
    await capture("stories-" + width);
    await page.getByRole("link", { name: /Fern/ }).click();
    await page.waitForURL("**/highlights/resident/fern");
    await page.getByText("爱在窗边打盹。").waitFor();
    await inspect(page);
    for (const [path, name] of [
      ["/highlights/resident/pip", "Pip"],
      ["/clover", "Clover"],
      ["/moss", "Moss"],
    ]) {
      const response = await page.goto(base + path);
      assert.equal(response?.status(), 200);
      assert.match(response!.headers()["cache-control"], /no-store/);
      await page
        .getByRole("heading", { name: new RegExp(name) })
        .first()
        .waitFor();
      await page.getByRole("heading", { name: "今日照护" }).waitFor();
      await inspect(page);
    }
    const article = await page.locator("article").innerText();
    for (const expected of [
      intro,
      "爱晒背",
      "水龟",
      "雌性",
      "约 3 岁",
      "2024-04-19",
      "健康摘要",
      "758 克",
      "今日粮仓台账",
      "19 克",
      "18:00 UTC",
      "1 餐",
      "0 / 3 份",
    ])
      assert.ok(article.includes(expected), expected + " missing: " + article);
    const image = page.getByRole("img", { name: "Moss 的头像" });
    avatar = await image.evaluate(async (el: HTMLImageElement) => {
      await el.decode();
      if (!el.naturalWidth) throw Error();
      return el.src;
    });
    const jpeg = await fetch(avatar);
    assert.equal(jpeg.headers.get("content-type"), "image/jpeg");
    assert.match(jpeg.headers.get("cache-control") ?? "", /no-store/);
    await capture("moss-" + width);
  }
  await page.goto(base + "/guide");
  await staff("withdrawVetRecord", shared.id, {
    request_id: uuid(),
    version: shared.version,
    reason: "private review",
  });
  await staff("residentPhoto", "moss", {
    reviewed: true,
    revision: 3,
    photo_base64: null,
  });
  assert.equal((await fetch(avatar)).status, 404);
  await page.goBack();
  await page.waitForURL("**/moss");
  await page.getByText("暂无公开的健康记录。").waitFor();
  assert.equal(await page.getByRole("img", { name: "Moss 的头像" }).count(), 0);
  assert.ok(!(await page.content()).includes("758 克"));
  await inspect(page);
  await staff("departResident", "moss", {
    reason: "retired",
    confirm_name: "Moss",
    tribute: "谢谢你的陪伴。",
  });
  for (const path of ["/moss", "/highlights/resident/moss"]) {
    await page.goto(base + path);
    await page.waitForURL("**/memorial/moss");
    await page.getByRole("heading", { name: /Moss 的纪念页/ }).waitFor();
    await inspect(page);
  }
  assert.equal(
    (await page.goto(base + "/highlights/resident/not-a-resident"))?.status(),
    404,
  );
  console.log(
    "Resident site passed at 390 and 1280 px: public fields, new residents, health, avatar removal, ledger, withdrawal, memorial and not-found.",
  );
} finally {
  await chrome?.close();
  if (site && site.exitCode === null) {
    const stopped = once(site, "exit");
    site.kill("SIGTERM");
    await stopped;
  }
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
