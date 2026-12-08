import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWorkspace } from "./workspace-nav";
import { operations } from "../../packages/contracts/operations";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { chromium } from "playwright-core";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { day } from "../../services/api/base";
const db = await database(),
  now = Date.now(),
  pcm = (await readFile("tests/fixtures/good-morning.s16le")).toString(
    "base64",
  );
const media = await mkdtemp(join(tmpdir(), "gh-voice-"));
const app = await server(
  db,
  {
    now: Date.now,
    secret: "ephemeral",
    local: true,
    mediaBase: "",
    mail: async () => {},
    staffKeys: { operations: "local-voice-fixture" },
  },
  media,
);
await app.listen(0, "127.0.0.1");
await db.tx(async (sql) => {
  await sql(
    "insert into users(id,nickname,created_ms) values('reader','Reader',$1)",
    [now],
  );
  await sql(
    "insert into voice_notes(id,user_id,pet,day,created_ms,language,duration_ms,state,pcm,transcript,source) values('sample','reader','pip',$1,$2,'en',$3,'review',$4,'good morning','offline-asr')",
    [day(now), now, Math.ceil(Buffer.from(pcm, "base64").length / 32), pcm],
  );
});
const browser = await chromium.launch({
  headless: true,
  args: ["--mute-audio"],
  ...(process.env.GH_CHROME_CHANNEL
    ? { channel: process.env.GH_CHROME_CHANNEL }
    : process.platform === "darwin"
      ? { channel: "chrome" }
      : {}),
});
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 920 },
  });
  let release!: () => void, landingStarted!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve)),
    started = new Promise<void>((resolve) => (landingStarted = resolve));
  await page.route("**" + operations.fleetDesk.path, async (route) => {
    const response = await route.fetch();
    landingStarted();
    await blocked;
    await route.fulfill({ response });
  });
  await page.goto((await app.getUrl()) + "/staff/");
  await page.getByLabel("当班角色").selectOption("operations");
  await page.getByLabel("本地开发密码").fill("local-voice-fixture");
  await page.getByRole("button", { name: "进入工作台" }).click();
  await started;
  await openWorkspace(page, "语音审核");
  const approve = page.getByRole("button", { name: "通过审核" });
  await approve.waitFor();
  const late = page.waitForResponse((r) =>
    r.url().endsWith(operations.fleetDesk.path),
  );
  release();
  await (await late).finished();
  assert.equal(await approve.count(), 1);
  assert.equal(await approve.isDisabled(), true);
  await page.getByRole("button", { name: "加载原音" }).click();
  const audio = page.locator("audio");
  await audio.waitFor();
  await audio.evaluate(async (a: HTMLAudioElement) => {
    a.muted = true;
    await a.play();
  });
  await page.waitForFunction(() => document.querySelector("audio")?.ended);
  assert.equal(await approve.isEnabled(), true);
  await page.getByRole("textbox").fill("Good morning. Welcome home.");
  await approve.click();
  await page.getByText("暂无记录").waitFor();
  await db.tx(async (sql) => {
    let [n] = await sql(
      "select state,source from voice_notes where id='sample'",
    );
    assert.deepEqual(n, { state: "approved", source: "human" });
  });
  console.log(
    "1280px staff desk decoded and played the original PCM fixture, enabled approval after playback, and saved the corrected transcript.",
  );
} finally {
  await browser.close();
  await app.close();
  await db.close();
  await rm(media, { recursive: true, force: true });
}
