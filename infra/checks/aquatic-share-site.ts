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
import { chromium, type Browser } from "playwright-core";

export async function checkAquaticShare(
  api: string,
  link: string,
  revoke: () => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "growinghome-aquatic-test-"));
  let chrome: Browser | undefined, site: ChildProcess | undefined;
  try {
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

    const target = base + link;
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const reply = await page.goto(target);
      assert.ok(reply && reply.ok());
      assert.match(reply.headers()["cache-control"], /no-store/);
      await page.getByRole("heading", { name: "鱼群取食观察回执" }).waitFor();
      const body = await page.locator("article").innerText();
      assert.match(body, /无法确认某条鱼/);
      assert.match(body, /模拟记录/);
      assert.match(body, /2 位伙伴/);
      assert.doesNotMatch(
        body,
        /staff-internal|private|pond|wetland|数量|买家|位置|密钥/,
      );
      assert.equal(await page.locator("article video,article img").count(), 0);
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth + 1,
        ),
        false,
      );
    }
    await revoke();
    await page.reload();
    assert.equal(
      await page.getByRole("heading", { name: "鱼群取食观察回执" }).count(),
      0,
    );
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /位伙伴共同见证|无法确认某条鱼/,
    );
    console.log(
      "Next group share ✓ 390/1280, no private details, no-store and live revocation",
    );
  } finally {
    await chrome?.close();
    if (site && site.exitCode === null) {
      const stopped = once(site, "exit");
      site.kill("SIGTERM");
      await stopped;
    }
    await rm(root, { recursive: true, force: true });
  }
}
