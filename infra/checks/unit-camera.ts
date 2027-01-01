// End-to-end with an isolated database, real PC form, edge process and H.264 HLS.
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { database } from "../../services/api/db";
import {
  nonce,
  sign,
  uuid,
  type Runtime,
  type Context,
} from "../../services/api/base";
import { equipment } from "../../services/api/equipment";
import { unitKits } from "../../services/api/unit-kits";
import { powerAdmin } from "../../services/api/unit-power";
import { feederMonitor, feederReport } from "../../services/api/unit-feeder";
import { server } from "../../services/api/server";
import { inviteDigest } from "../../services/api/mobile-trial";

const gestures = process.argv.includes("--gestures");
const smart = process.argv.includes("--smart");
const powerOnly = process.argv.includes("--power");
const painted = smart || powerOnly;
const lowSource = process.argv.includes("--low-source");
if (lowSource) {
  assert.ok(process.argv.includes("--ios") && process.env.GH_CAMERA_SIM, "--low-source requires --ios and GH_CAMERA_SIM");
  assert.ok(!powerOnly && !gestures && !smart && !process.argv.includes("--portrait"));
}
if (powerOnly) assert.ok(process.argv.includes("--ios") && !gestures && !smart && process.env.GH_CAMERA_SIM);
if (smart) assert.ok(process.argv.includes("--ios") && !gestures && process.env.GH_CAMERA_SIM);
const diaryOnly = process.argv.includes("--diary");
if (diaryOnly) {
  assert.ok(process.argv.includes("--ios") && process.env.GH_CAMERA_SIM && !painted && !lowSource && !gestures);
  assert.equal(process.env.GH_UI_BUNDLE ?? "org.growinghome.ios", "org.growinghome.ios");
}
const feederOnly = process.argv.includes("--feeder");
if (feederOnly) {
  assert.ok(process.argv.includes("--ios") && !gestures && !smart && !powerOnly);
  assert.ok(process.env.GH_CAMERA_SIM && !process.argv.includes("--low-source"));
  assert.equal(process.env.GH_UI_BUNDLE ?? "org.growinghome.ios", "org.growinghome.ios");
}
if (gestures) {
  assert.ok(process.argv.includes("--ios") && process.env.GH_CAMERA_SIM, "--gestures requires --ios and GH_CAMERA_SIM");
  assert.ok(!process.argv.includes("--portrait"), "Gesture checks use the landscape tank fixture");
}

const origin = "https://petgrowing.com",
  fixture = uuid(),
  unit = uuid(),
  admin = nonce(),
  asset = "GH-005-0001",
  waterAsset = "GH-015-0001";
const tmp = await mkdtemp(join(tmpdir(), "unit-live-"));
// All the smart fixture's feeding and lighting slots are on the hour.
// Start the isolated clock at :10, advancing normally for freshness and HLS.
const hour = 3_600_000;
const clockOffset = smart ? (hour + 10 * 60_000 - Date.now() % hour) % hour : 0;
const db = await database(),
  env: Runtime = {
    local: false,
    singleRoom: true,
    now: () => Date.now() + clockOffset,
    secret: nonce(),
    staffKeys: { admin },
    mediaBase: "",
    mail: async () => {},
  };
const invite = nonce().slice(0, 16).toUpperCase(),
  email = "viewer@example.invalid",
  password = "View-" + nonce() + "2";
function fixtureAdmin(sql: Context["sql"]): Context {
  return {
    sql,
    env,
    now: env.now(),
    staff: { actor: "admin" },
    params: {},
    query: {},
    headers: {},
    body: {},
    raw: "",
    ip: "127.0.0.1",
  };
}
await db.tx(async (sql) => {
  const c = fixtureAdmin(sql);
  // The bootstrap leaves the probe inventory uncounted. Register one in
  // this isolated unit so the room uses the real, time-limited water badge.
  await equipment("equipmentChange", {
    ...c,
    body: {
      kind: "plan", plan_id: "GH-015", revision: 0, request_id: uuid(),
      planned: 2, on_hand: 1, deferred: null, zone: "龟缸", notes: "", reason: "隔离验收",
    },
  });
  for (const [plan, model, initial] of [
    ["GH-002", "玻璃缸", 0],
    ["GH-005", "Tapo C110", 0],
    ["GH-003", "ESP32", 0],
    ["GH-015", "DS18B20", 1],
  ] as const) {
    for (const [revision, fields] of [
      [0, { kind: "register", model }],
      [
        1,
        {
          kind: "inventory",
          asset_id: plan + "-0001",
          inventory: {
            condition: "normal",
            in_stock: true,
            start_day: null,
            treatment: "linear36",
          },
        },
      ],
    ] as const) {
      await equipment("equipmentChange", {
        ...c,
        body: {
          plan_id: plan,
          revision: initial + revision,
          request_id: uuid(),
          reason: "隔离验收",
          ...fields,
        },
      });
    }
  }
  await unitKits("kitChange", {
    ...c,
    body: {
      kind: "generate",
      id: unit,
      request_id: uuid(),
      revision: 0,
      unit: {
        name: "摄像头验收缸",
        species: painted ? "东部锦龟" : "剃刀龟",
        age: "成年",
        count: painted ? 3 : 2,
        container: "GH-002-0001",
        length: 160,
        width: 90,
        height: 70,
        purpose: "occupied",
        habitat: "water",
      },
    },
  });
  await unitKits("kitChange", {
    ...c,
    body: {
      kind: "revise",
      id: unit,
      request_id: uuid(),
      revision: 1,
      parts: [
        { asset, role: "use" },
        { asset: "GH-003-0001", role: "use" },
        { asset: waterAsset, role: "use" },
      ],
      pending: [],
      needs: [],
    },
  });
  if (painted) await sql("update gh_trial_pets set species='东部锦龟' where id='razor'");
  await sql(
    "insert into gh_trial_pets(id,species,sort_order,content) select 'sibling',species,8,jsonb_set(content,'{name}',to_jsonb('同缸伙伴'::text)) from gh_trial_pets where id='razor'",
  );
  await sql(
    "update gh_trial_pets set content=jsonb_set(content,'{intro}',to_jsonb($1::text)) where id='razor'",
    ["验收夹具-" + fixture.slice(0, 8)],
  );
  await sql(
    "insert into gh_trial_invites(digest,expires_ms,remaining,code_id) values($1,$2,1,$3)",
    [inviteDigest(invite), env.now() + 3600000, uuid()],
  );
});
const app = await server(db, env, tmp, { staffOrigin: origin, mobile: true });
await app.listen(0, "127.0.0.1");
const backend = await app.getUrl();
// The simulator can time out one room-status request while HLS keeps delivering.
let pendingTimeout: (() => void) | undefined;
let roomStep: ((step: string) => Promise<void>) | undefined;
const diaryRequests = new Set<string>();
const simulatorTickets = new Set<string>();
const simulatorPlaylists = new Set<string>();
const second = gestures ? { kit: uuid(), channel: uuid(), asset: "GH-005-0002" } : undefined;
let switchAttempts = 0;
let smartSubmissions = 0;
let feederAttempts = 0;
const switchWaitMs: number[] = [];
const bridge = createServer((req, res) => {
  const path = (req.url ?? "/").replace("/trial-check/" + fixture, "");
  const planAttempt = smart && req.method === "POST" && path === "/app/v1/keeper/plan" ? ++smartSubmissions : 0;
  // First save never reaches the backend. Only an explicit retry may save it.
  if (planAttempt === 1) {
    req.resume();
    res.writeHead(502, { "x-trial-fixture": fixture }).end();
    return;
  }
  if (req.method === "POST" && path.split("?")[0] === "/app/v1/unit-power/feeder") feederAttempts++;
  // Count even rejected commands: a disabled control must send nothing.
  if (req.method === "POST" && path.split("?")[0] === "/app/v1/unit-power/switch") {
    switchAttempts++;
    if (req.headers["x-gh-switch-wait"] === "1") {
      const start = performance.now();
      res.once("finish", () => switchWaitMs.push(Math.round(performance.now() - start)));
    }
  }
  const playlist = req.url?.startsWith("/trial-check/" + fixture + "/app/v1/live-stream/")
    ? /^(.+)\/([^/]+\.m3u8)(?:\?.*)?$/.exec(path) : null;
  // Even a failed request for a redundant rendition is a regression.
  if (lowSource && playlist) simulatorPlaylists.add(playlist[2]);
  if (req.url === "/trial-check/" + fixture + "/test/playlist-count") {
    // The original, adaptive master and variants share one signed directory.
    res.writeHead(200).end(String(simulatorTickets.size));
    return;
  }
  const peerPrefix = "/trial-check/" + fixture + "/test/room-peer/";
  if (roomStep && req.method === "POST" && req.url?.startsWith(peerPrefix)) {
    void roomStep(req.url.slice(peerPrefix.length)).then(
      () => res.writeHead(204).end(),
      error => {
        console.error("Isolated live room step failed", error);
        res.writeHead(500).end();
      },
    );
    return;
  }
  if (req.url === "/trial-check/" + fixture + "/test/room-timeout" && req.method === "POST") {
    pendingTimeout = () => res.writeHead(204).end();
    res.once("close", () => { pendingTimeout = undefined; });
    return;
  }
  if (pendingTimeout && path === "/app/v1/live?pet=razor") {
    const signal = pendingTimeout;
    pendingTimeout = undefined;
    res.once("close", signal);
    return;
  }
  // Feed two independent HLS windows from the same local video encoder.
  if (second && req.method === "PUT" && req.headers["content-type"] === "video/mp2t" &&
      path.startsWith("/app/v1/camera-ingest/")) {
    const target = backend + "/app/v1/camera-ingest/" + second.channel + path.slice(path.lastIndexOf("/"));
    const mirror = request(target, {
      method: "PUT",
      headers: { ...req.headers, host: "petgrowing.com", authorization: "Bearer " + sign(env.secret, "unit-ingest:" + second.channel) },
    }, r => r.resume());
    mirror.on("error", error => console.error("Second fixture camera", error.message));
    req.pipe(mirror);
  }
  const f = request(
    backend + path,
    { method: req.method, headers: { ...req.headers, host: "petgrowing.com" } },
    (r) => {
      // Lose the acknowledgement after the server commits activation.
      // The app must read back the enabled plan without submitting it twice.
      if (planAttempt === 3 && r.statusCode === 200) {
        r.resume();
        res.writeHead(502, { "x-trial-fixture": fixture }).end();
        return;
      }
      if (diaryOnly && r.statusCode === 200 && req.url?.startsWith("/trial-check/" + fixture + "/app/v1/keeper-film/"))
        diaryRequests.add(path.split("/").at(-1)!);
      if (playlist && r.statusCode === 200) {
        simulatorTickets.add(playlist[1]);
        simulatorPlaylists.add(playlist[2]);
      }
      res.writeHead(r.statusCode!, {
        ...r.headers,
        "x-trial-fixture": fixture,
      });
      r.pipe(res);
    },
  );
  f.on("error", () => res.writeHead(502).end());
  req.pipe(f);
});
await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r));
const port = (bridge.address() as { port: number }).port,
  base = "http://127.0.0.1:" + port;
let checkedModel = false;
let keeperAvailable = true;
let probeStatus = 200,
  probeOK = true,
  analysisAvailable = true;
const probes: string[] = [],
  analyses: string[] = [];
const model = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString()),
    content = body.messages[1]?.content;
  if (body.messages[0].content.includes("小比兜")) {
    if (!keeperAvailable) return void res.writeHead(503).end();
    assert.ok(JSON.stringify(body.messages).includes("24.25"));
    return void res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                answer:
                  "同缸探头最近记录了 24.25°C，还不能单凭读数确认个体吃过。",
              }),
            },
          },
        ],
      }),
    );
  }
  if (!content) {
    probes.push(body.model);
    if (probeStatus !== 200) return void res.writeHead(probeStatus).end();
    return void res
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ ok: probeOK }) } }],
        }),
      );
  }
  analyses.push(body.model);
  if (!analysisAvailable) return void res.writeHead(503).end();
  checkedModel =
    req.url === "/compatible-mode/v1/chat/completions" &&
    req.headers.authorization === "Bearer fixture-key" &&
    body.model === "qwen3.7-flash" &&
    body.enable_thinking === false &&
    Array.isArray(content) &&
    content.some((v) =>
      v.image_url?.url.startsWith("data:image/jpeg;base64,"),
    ) &&
    content[0].text.includes("24.25") &&
    !content[0].text.includes("outside-unit");
  const finding = {
    feeding: { decision: "沿用计划", reason: "请先核对上次投喂记录。" },
    health: { decision: "建议巡查", reason: "需要现场确认个体。" },
    basking: { decision: "不适用", reason: "测试错误的物种推断。" },
    tasks: ["现场复核晒台温度"],
  };
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(finding) } }],
    }),
  );
});
await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
Object.assign(process.env, {
  GH_CARE_TEST: "1",
  DASHSCOPE_API_KEY: "fixture-key",
  GH_CARE_PROVIDER: "bailian",
  GH_CARE_MODEL: "qwen3-vl-plus",
  GH_CARE_BASE_URL:
    "http://127.0.0.1:" +
    (model.address() as { port: number }).port +
    "/compatible-mode/v1",
});
const browser = await chromium.launch({ channel: "chrome", headless: true });
let edge: ReturnType<typeof spawn> | undefined;
const exec = promisify(execFile),
  ffmpeg = process.env.FFMPEG ?? "ffmpeg";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const independentFeeding = {
  seconds: 0.5, dailyLimit: 6, minGapMinutes: 0, weekdays: [1,2,3,4,5,6,7],
  times: ["11:00", "17:00"], automatic: true, remote: true, reserveAutomatic: true,
};
// Leave the device clock untouched. Both meals are hours away, reserving
// every automatic portion while keeping the iOS 15-second freshness check.
const feederPlan = {
  ...independentFeeding, dailyLimit: 2, minGapMinutes: 60,
  times: [3, 6].map(h => new Date(Date.now() + (8 + h) * hour).toISOString().slice(11, 16)).sort(),
};
// Isolated outlet simulator. Exercise the regular grant, queue and edge
// readback path without any gateway credentials or device network calls.
async function powerFixture(adopter: string) {
  const strip = "fixture-strip", device = "fixture-switch";
  const assets = ["heater", "pump", "lamp"];
  const baskingAsset = "basking";
  const ids = [strip, ...assets, baskingAsset];
  const temporaryPlans: string[] = [];
  const { key, parts } = await db.tx(async (sql) => {
    const [kit] = await sql("select data->'parts' parts from gh_unit_kits where id=$1", [unit]);
    for (const [i, id] of ids.entries()) {
      const plan = ["GH-039", "GH-027", "GH-044", "GH-045", "GH-030"][i];
      const location = "摄像头验收缸" + (i
        ? ` · 排插 ${strip} · 插孔 ${i} · 涂鸦 ${device} / switch_${i}`
        : ` · 涂鸦 CT3AM · ${device}`);
      const added = await sql("insert into equipment_plans values($1,1,'{}') on conflict do nothing returning id", [plan]);
      if (added.length) temporaryPlans.push(plan);
      await sql("insert into equipment_assets values($1,$2,$3)", [id, plan, JSON.stringify({
        state: "installed", location, inventory: { in_stock: true, condition: "normal" },
      })]);
    }
    await sql("update gh_unit_kits set data=jsonb_set(data,'{parts}',(data->'parts')||$2::jsonb) where id=$1",
      [unit, JSON.stringify(ids.map(asset => ({ asset, role: "use" })))]);
    const c = { ...fixtureAdmin(sql), params: { id: unit } };
    const pair = await powerAdmin("unitPowerPair", { ...c, body: { strip, device, assets, baskingAsset } });
    assert.ok(pair && "key" in pair);
    await powerAdmin("unitPowerAdopt", { ...c, body: { previous: null, adopter } });
    return { key: pair.key, parts: kit.parts };
  });
  let feederKey: string | undefined;
  const feederAsset = "fixture-feeder";
  if (painted || feederOnly) await db.tx(async sql => {
    const c = { ...fixtureAdmin(sql), params: { id: unit } };
    await sql("insert into equipment_assets values($1,'GH-040',$2)", [feederAsset, JSON.stringify({
      state: "installed", location: "摄像头验收缸 · 涂鸦喂食器 · fixture-usb",
      inventory: { in_stock: true, condition: "normal" },
    })]);
    const pair = await powerAdmin("unitPowerFeederPair", {
      ...c, body: { asset: feederAsset, device: "fixture-usb" },
    });
    assert.ok(pair && "key" in pair);
    feederKey = pair.key;
    // Keep the emergency stop visible alongside all four unavailable switches
    // until the layout check signals the first simulated heartbeat.
    if (powerOnly) return;
    await feederReport(sql, "Bearer " + feederKey, sample(c.now), c.now);
    await powerAdmin("unitPowerFeederAction", { ...c, body: {
      kind: "save", revision: 0, request: uuid(), confirmed: true, plan: feederOnly ? feederPlan : independentFeeding,
    }});
  });
  function sample(at: number) {
    return { v: 2, asset: feederAsset, at, pulse: 1, halfSecond: true, on: false };
  }
  const states = [false, true, false, false];
  let receipt: { id: string; status: string } | undefined;
  let lastAt = 0, wakes = 0;
  let stop = false;
  let loop: Promise<void> | undefined;
  let pollError: unknown;
  async function poll(wait: boolean) {
    // A local command and its readback can occur in the same millisecond.
    const at = Math.max(lastAt + 1, env.now());
    lastAt = at;
    if (feederKey) {
      const auth = "Bearer " + feederKey;
      const { command } = await db.tx(sql => feederReport(sql, auth, sample(at), at));
      if (command) {
        assert.ok(feederOnly && command.kind === "feed" && command.seconds === 0.5);
        await pause(500);
        const off = env.now();
        const reply = await db.tx(sql => feederReport(sql, auth, {
          ...sample(off), receipt: { id: command.id, status: "off" },
        }, off));
        assert.equal(reply.command, undefined);
      }
    }
    const response = await fetch(base + "/app/v1/power-edge", {
      method: "POST",
      headers: {
        origin, "content-type": "application/json", authorization: "Bearer " + key,
        ...(wait && { "X-GH-Edge-Wait": "1" }),
      },
      body: JSON.stringify({ device, at, states, heatReady: false, receipt }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    const { command } = await response.json();
    receipt = undefined;
    if (response.headers.get("X-GH-Edge-Wake") === "1") {
      assert.ok(wait);
      assert.equal(command, null, "A wake must request a fresh reading before dispatch");
      wakes++;
    } else if (command) {
      assert.ok(command.expires > env.now());
      states[command.outlet - 1] = command.on;
      receipt = { id: command.id, status: "confirmed" };
    } else if (wait && env.now() < at + 5000) {
      // Preserve the idle interval if an older handler ignores the wait header.
      await pause(at + 5000 - env.now());
    }
  }
  async function start() {
    assert.equal(loop, undefined);
    // Commit one legacy heartbeat before signalling the UI. From here on the
    // server holds idle polls. Re-read immediately after a wake or a switch.
    await poll(false);
    loop = (async () => {
      while (!stop) await poll(true);
    })().catch(error => {
      // Surface the failed poll at teardown, so a timeout never bypasses
      // cleanup of the camera, browser and the isolated test server.
      pollError = error;
    });
  }
  async function close() {
    stop = true;
    await loop;
    if (pollError) throw pollError;
    const requests = await db.tx(async (sql) => {
      const rows = await sql(`with removed as (
        delete from gh_unit_switch_requests where kit_id=$1 returning outlet,desired,status,created_ms
      ) select outlet,desired,status from removed order by created_ms`, [unit]);
      await sql("delete from gh_unit_power where kit_id=$1", [unit]);
      await sql("update gh_unit_kits set data=jsonb_set(data,'{parts}',$2::jsonb) where id=$1", [unit, JSON.stringify(parts)]);
      await sql("delete from equipment_assets where id=any($1::text[])", [ids]);
      await sql("delete from equipment_plans where id=any($1::text[])", [temporaryPlans]);
      return rows;
    });
    return { states, requests };
  }
  return { start, close, stopPolling() { stop = true; }, get wakes() { return wakes; } };
}
async function checkCamera() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== origin) return route.abort();
    const r = await route.fetch({
      url: base + u.pathname + u.search,
      headers: { ...(await route.request().allHeaders()), origin },
      maxRedirects: 0,
    });
    await route.fulfill({ response: r });
  });
  page.on("response", (r) => {
    if (r.url().includes("/unit-live/"))
      console.log("PC unit publication", r.status());
  });
  await page.goto(origin + "/staff/#equipment/kits");
  await page.locator("input[type=password]").fill(admin);
  await page.getByRole("button", { name: "进入工作台", exact: true }).click();
  await page.getByText("单元摄像头直播", { exact: true }).click();
  await page.getByLabel("单元摄像头", { exact: true }).selectOption(asset);
  await page.getByLabel("栗子", { exact: true }).check();
  await page.getByLabel("同缸伙伴").check();
  await page.getByLabel("启用单元摄像头采集").check();
  await page.getByRole("button", { name: "保存直播设置" }).click();
  const creds = JSON.parse(
    await page.getByLabel("采集机配置", { exact: false }).inputValue(),
  );
  const endpoint = creds.endpoint.replace(origin, base),
    config = join(tmp, "edge.json");
  await writeFile(
    config,
    JSON.stringify({ key: creds.key, endpoint, ffmpeg, audio: true, max_video_kbps: 1300, short_segments: powerOnly }),
    { mode: 0o600 },
  );
  const call = async (path: string, token?: string) =>
    fetch(base + "/app/v1/" + path, {
      headers: token ? { authorization: "Bearer " + token } : {},
    });
  assert.equal((await call("live?pet=razor")).status, 401);
  const reg = await fetch(base + "/app/v1/register", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: email, password, invite }),
  });
  assert.equal(reg.status, 200);
  const { token, home } = await reg.json();
  const status = async (pet: string) =>
    (await call("live?pet=" + pet, token)).json();
  async function sendWater(at: number, celsius: number) {
    const sample = await fetch(endpoint + "/water", {
      method: "PUT",
      headers: { authorization: "Bearer " + creds.key, "content-type": "application/json" },
      body: JSON.stringify({ asset: waterAsset, at, celsius }),
    });
    assert.equal(sample.status, 204);
  }
  assert.equal((await status("razor")).state, "offline");
  const audibleCamera = join(tmp, "camera.mp4");
  // Landscape like a tank camera. Opposite corner marks expose unintended cropping or flipping.
  const image = process.argv.includes("--portrait") ? ["-c:v", "copy"] : [
    "-vf", `crop=704:396,scale=${lowSource ? "426:240" : "1280:720"}:flags=lanczos,setsar=1,fps=20,` +
      "drawbox=x=0:y=0:w=48:h=48:color=red:t=fill,drawbox=x=iw-48:y=ih-48:w=48:h=48:color=blue:t=fill",
    "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
  ];
  await exec(ffmpeg, ["-v", "error", "-i", resolve("apps/ios/GrowingHome/Bloom.mp4"),
    "-f", "lavfi", "-i", "sine=frequency=660", "-map", "0:v:0", "-map", "1:a:0",
    ...image, "-c:a", "aac", "-shortest", audibleCamera]);
  const start = () =>
    spawn(
      "python3",
      [
        "edge/gateway/unit_camera.py",
        config,
        "--fixture-file",
        audibleCamera,
      ],
      { stdio: "inherit" },
    );
  async function launchUI(test: string) {
    const file = join(tmp, "ui.json");
    await writeFile(
      file,
      JSON.stringify({
        fixture,
        invite,
        neutral: { email, password, id: home.me.id },
      }),
      { mode: 0o600 },
    );
    const sim = process.env.GH_CAMERA_SIM!;
    assert.ok(sim);
    return spawn("infra/ios-ui/run", ["sim", sim, test], {
      stdio: "inherit",
      env: { ...process.env, GH_UI_FIXTURE_FILE: file, GH_TRIAL_LOCAL_PORT: String(port) },
    });
  }
  function verifySwitches(states: boolean[], requests: object[], wakes: number) {
    assert.equal(switchAttempts, 2);
    assert.equal(switchWaitMs.length, 2, "Both iOS switches should request a receipt");
    assert.ok(wakes > 0, "Neither iOS switch woke the waiting edge");
    assert.deepEqual(requests, [4, 3].map(outlet => ({ outlet, desired: true, status: "confirmed" })));
    assert.deepEqual(states, [false, true, true, true]);
    console.log("PASS cancelled actions sent nothing, S4 and S3 confirmed separately", { wakes, switchWaitMs });
  }
  if (diaryOnly) {
    edge = start();
    await onAir();
    let reel;
    for (let i = 0; i < 45 && !reel; i++) {
      await pause(500);
      reel = (await (await call("keeper?pet=razor", token)).json()).reels[0];
    }
    assert.ok(reel?.story, "The HD fixture must produce a three-panel episode");
    edge.kill();
    const { title, frames } = reel.story;
    assert.equal(frames.length, 3);
    await page.getByRole("button", { name: "刷新状态" }).click();
    await page.getByText(title, { exact: true }).waitFor();
    await page.getByRole("button", { name: "隐藏日记" }).click();
    await page.getByRole("button", { name: "展示日记" }).waitFor();
    for (const path of [reel.path, ...frames.map((f: { path: string }) => f.path)]) {
      assert.equal((await call(path)).status, 403);
    }
    await page.getByRole("button", { name: "展示日记" }).click();
    await page.getByRole("button", { name: "隐藏日记" }).waitFor();
    console.log("PASS PC diary title, video and photo revocation");
    const run = await launchUI("testKeeperDiary");
    const [result] = await once(run, "exit");
    assert.equal(result, 0);
    for (const file of ["index.m3u8", "0.ts", "1.ts", "2.ts", "0.jpg", "1.jpg", "2.jpg"])
      assert.ok(diaryRequests.has(file), "missing diary request " + file);
    console.log("PASS iOS received all original movie segments and all three diary photos");
    return;
  }
  if (lowSource) {
    edge = start();
    await onAir();
    roomStep = async step => {
      assert.equal(step, "low-source");
      const { qualities } = await status("razor");
      assert.deepEqual([qualities?.sourceWidth, qualities?.sourceHeight], [426, 240]);
      await sendWater(Date.now() - 10_000, 26);
    };
    const run = await launchUI("testUnitCameraLowSource");
    const [result] = await once(run, "exit");
    assert.equal(result, 0);
    assert.deepEqual([...simulatorPlaylists], ["index.m3u8"]);
    console.log("PASS 426 × 240 playback, only automatic and original, no redundant HLS requests");
    return;
  }
  if (painted) {
    await db.tx(sql => sql("update gh_trial_pets set adopter=$1 where id in ('razor','sibling')", [home.me.id]));
  }
  if (powerOnly) {
    const power = await powerFixture(home.me.id);
    roomStep = async step => {
      assert.equal(step, "power-online");
      assert.equal(switchAttempts, 0);
      await power.start();
    };
    edge = start();
    await onAir();
    const run = await launchUI("testUnitPower");
    const [result] = await once(run, "exit");
    const { states, requests } = await power.close();
    assert.equal(result, 0);
    assert.equal(feederAttempts, 0, "Opening, resizing and closing the device panel must not issue feeder commands");
    assert.deepEqual([...simulatorPlaylists], ["index.m3u8"],
      "The device panel should stay on the buffered original even with one-second segments");
    console.log("PASS iOS kept the buffered original in the device room");
    verifySwitches(states, requests, power.wakes);
    return;
  }
  if (feederOnly) {
    const power = await powerFixture(home.me.id);
    const steps = ["feeder-cancel", "feeder-off", "feeder-on"];
    const checkFeeder = async (automatic: boolean, count: number, posts: number) => {
      assert.equal(feederAttempts, posts);
      assert.equal(switchAttempts, 0);
      await db.tx(async sql => {
        const feeder = await feederMonitor(sql, unit, env.now());
        assert.ok(feeder);
        assert.equal(feeder.control.plan?.automatic, automatic);
        assert.deepEqual(feeder.control.plan?.times, feederPlan.times);
        assert.equal(feeder.control.canFeed, true);
        const actions = await sql("select kind from gh_feeder_actions where kit_id=$1 and actor like 'member:%' order by created_ms", [unit]);
        assert.deepEqual(actions.map(a => a.kind), ["autoOff", "feed", "autoOn", "feed"].slice(0, posts));
        const rows = await sql("select kind,actor like 'member:%' as member,status,target_ms from gh_feeder_runs where kit_id=$1", [unit]);
        assert.deepEqual(rows, Array(count).fill({ kind: "feed", member: true, status: "off", target_ms: 500 }));
      });
    };
    roomStep = async step => {
      assert.equal(step, steps.shift());
      if (step === "feeder-cancel") return checkFeeder(false, 0, 1);
      if (step === "feeder-off") return checkFeeder(false, 1, 2);
      return checkFeeder(true, 1, 3);
    };
    edge = start();
    await onAir();
    await power.start();
    try {
      const run = await launchUI("testFeederControls");
      const [result] = await once(run, "exit");
      assert.equal(result, 0);
      assert.deepEqual(steps, []);
      await checkFeeder(true, 2, 4);
      console.log("PASS iOS disabled and restored both automatic meals, cancelled once and confirmed two separate 500 ms manual feeds");
    } finally {
      assert.deepEqual((await power.close()).requests, []);
    }
    return;
  }
  // Reuse the published camera, sibling pages and real relay without the
  // analysis, simulated strip or synchronized second viewer in the full run.
  if (smart) {
    const power = await powerFixture(home.me.id);
    const checkPlan = (enabled: boolean) => db.tx(async sql => {
      const [saved] = await sql("select data,enabled_by from gh_keeper_plans where kit_id=$1", [unit]);
      assert.equal(saved.enabled_by, enabled ? home.me.id : null);
      const times = ["10:00", "12:00", "14:00", "16:00"];
      const weekdays = [1,2,3,4,5,6];
      assert.deepEqual([saved.data.mealAt, ...saved.data.smart.extraTimes], times);
      assert.deepEqual(saved.data.smart.weekdays, weekdays);
      assert.deepEqual(saved.data.smart.devices, {light:true,bask:true,oxygen:false});
      assert.equal(saved.data.smart.feed, true);
      const feeder = await feederMonitor(sql, unit, env.now());
      assert.ok(feeder);
      assert.equal(feeder.control.linked, enabled);
      assert.equal(feeder.control.active, enabled);
      assert.deepEqual(feeder.control.plan, enabled ? {
        ...independentFeeding, times, weekdays, dailyLimit: 4, minGapMinutes: 60,
      } : independentFeeding);
      assert.deepEqual(await sql("select id from gh_feeder_runs where kit_id=$1", [unit]), []);
      assert.equal(switchAttempts, 0);
    });
    let checkedDraft = false;
    roomStep = async step => {
      assert.equal(step, "smart-saved");
      assert.equal(smartSubmissions, 2);
      await checkPlan(false);
      checkedDraft = true;
    };
    edge = start();
    await onAir();
    await power.start();
    try {
      const run = await launchUI("testSmartCare");
      const [result] = await once(run, "exit");
      assert.equal(result, 0);
      assert.ok(checkedDraft);
      assert.equal(smartSubmissions, 3);
      await checkPlan(true);
      console.log("PASS draft kept independent timers; enabling linked four portions, automatic lamps and manual oxygen without immediate commands");
    } finally {
      assert.deepEqual((await power.close()).requests, []);
    }
    return;
  }
  if (second) {
    await db.tx(async sql => {
      await sql(
        "insert into equipment_assets select $1,plan_id,jsonb_set(data,'{id}',to_jsonb($1::text)) from equipment_assets where id=$2",
        [second.asset, asset],
      );
      await sql("insert into gh_unit_kits values($1,1,$2)", [
        second.kit, JSON.stringify({ phase: "draft", parts: [{ asset: second.asset, role: "use" }] }),
      ]);
      await sql("insert into gh_unit_live values($1,$2,$3,true,1)", [second.kit, second.asset, second.channel]);
    });
    // Keep the second unit private until the single-room gestures have passed.
    roomStep = async step => {
      assert.equal(step, "publish-second");
      await db.tx(sql => sql("insert into gh_unit_live_pages values('guppy',$1)", [second.kit]));
      assert.equal((await status("guppy")).channel, second.channel);
    };
    edge = start();
    await onAir();
    const run = await launchUI("testUnitCameraGestures");
    const [result] = await once(run, "exit");
    assert.equal(result, 0);
    for (const pet of ["razor", "guppy"]) {
      assert.ok([...simulatorTickets].some(path => path.startsWith("/app/v1/live-stream/" + pet + "/")),
        "Missing simulator HLS playback for " + pet);
    }
    assert.equal(switchAttempts, 0);
    console.log("PASS live preview, single-room boundaries, clean screen, zoom and switching between two cameras");
    return;
  }
  delete process.env.DASHSCOPE_API_KEY;
  await page.getByText("智能养殖", { exact: true }).click();
  const selector = page.getByLabel("所有饲养单元的分析模型");
  const plan = page.getByLabel("当前关爱计划及最近一次投喂");
  const runAnalysis = page.getByRole("button", { name: "分析本单元" });
  const verify = page.getByRole("button", { name: "验证并使用" });
  await page.getByText("阿里云百炼 · qwen3-vl-plus · 待配置 API Key").waitFor();
  await selector.selectOption("qwen4-flash");
  await plan.fill("早间已人工投喂，请复核。");
  assert.equal(await verify.isDisabled(), true);
  assert.equal(await runAnalysis.isDisabled(), true);
  process.env.DASHSCOPE_API_KEY = "fixture-key";
  await page.getByRole("button", { name: "刷新分析记录" }).click();
  await page.getByText("阿里云百炼 · qwen3-vl-plus · 已配置").waitFor();
  await plan.fill("");
  assert.equal(await runAnalysis.isDisabled(), true);
  await plan.fill("   ");
  assert.equal(await runAnalysis.isDisabled(), true);
  await plan.fill("早间已人工投喂，请复核。");
  await runAnalysis.click();
  await page.getByText(/暂无本单元的近期实测数据/).waitFor();
  assert.deepEqual(analyses, []);
  assert.deepEqual(probes, []);
  const reportProbe = (sql: Context["sql"], device: string, value: number) =>
    sql(
      "insert into care_telemetry_raw(pet,device,gateway,at_ms,readings,origin,recorded_ms,trusted_field) values('unit-probe',$1,'gw-fixture',$2,$3,'telemetry',$2,true)",
      [device, Date.now(), JSON.stringify({ temperature_c: value, humidity_percent: 65 })],
    );
  await db.tx(async (sql) => {
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('unit-probe','unit-probe','夹具','剃刀龟','water','{}')",
    );
    await sql(
      `update equipment_assets set data=data||'{"device_id":"probe-fixture","gateway_id":"gw-fixture"}'::jsonb where id='GH-003-0001'`,
    );
    await reportProbe(sql, "probe-fixture", 24.25);
    await reportProbe(sql, "outside-unit", 99);
  });
  edge = start();
  async function onAir() {
    for (let i = 0; i < 35; i++) {
      const r = await status("razor");
      if (r.state === "live" && (!powerOnly || r.fastPath)) return r;
      await pause(500);
    }
    throw Error("No live stream");
  }
  const room = await onAir();
  assert.equal((await call("live-directory")).status, 401);
  const directory = await (await call("live-directory", token)).json();
  const publicTitle = "栗子、同缸伙伴";
  type MemberCard = { id: string; following: boolean };
  function assertUnitDirectory(rooms: {title: string; following: boolean; pets: MemberCard[]}[], following: boolean) {
    assert.equal(rooms.length, 1);
    const [channel] = rooms;
    assert.equal(channel.title, publicTitle);
    assert.equal(channel.following, following);
    assert.deepEqual(channel.pets.map(p => p.id), ["razor", "sibling"]);
    for (const pet of channel.pets) assert.equal(pet.following, following);
  }
  assertUnitDirectory(directory.rooms, false);
  assert.equal((await status("sibling")).channel, room.channel);
  assert.equal((await status("guppy")).state, "closed");
  assert.equal(
    (await call(room.path.replace("/razor/", "/guppy/"))).status,
    403,
  );
  const url = base + "/app/v1/" + room.path;
  await exec(
    ffmpeg,
    ["-loglevel", "error", "-i", url, "-frames:v", "8", "-f", "null", "-"],
    { timeout: 25000 },
  );
  console.log(
    "PASS PC publish → local edge → authenticated HLS → decoded frames; shared unit and guest isolation",
  );
  const audio = await exec(ffmpeg, ["-hide_banner", "-i", url, "-map", "0:a:0",
    "-t", "0.8", "-af", "volumedetect", "-f", "null", "-"], { timeout: 25000 });
  const peak = /max_volume: ([-.\d]+) dB/.exec(audio.stderr);
  assert.ok(peak && Number(peak[1]) > -45, "live must deliver non-silent PCM");
  for (const [status, notice] of [
    [404, "百炼当前未提供这个模型"],
    [403, "当前百炼密钥没有这个模型的调用权限"],
    [503, "模型服务未返回有效分析"],
  ] as const) {
    probeStatus = status;
    await verify.click();
    await page.getByText(new RegExp(notice)).waitFor();
    await page.getByText("阿里云百炼 · qwen3-vl-plus · 已配置").waitFor();
  }
  probeStatus = 200;
  probeOK = false;
  const invalid = page.waitForResponse(
    (r) => r.url().endsWith("/model") && r.status() === 502,
  );
  await verify.click();
  await invalid;
  await page.getByText(/模型服务未返回有效分析/).waitFor();
  assert.equal(await selector.inputValue(), "qwen4-flash");
  const modelPeer = await context.newPage();
  await modelPeer.goto(origin + "/staff/#equipment/kits");
  await modelPeer.getByText("智能养殖", { exact: true }).click();
  await modelPeer
    .getByLabel("所有饲养单元的分析模型")
    .selectOption("qwen3.7-flash");
  probeOK = true;
  await verify.click();
  await page.getByText("阿里云百炼 · qwen4-flash · 已配置").waitFor();
  assert.equal(await verify.isDisabled(), true);
  const peerVerify = modelPeer.getByRole("button", { name: "验证并使用" });
  await peerVerify.click();
  await modelPeer.getByText(/其他管理员已更新模型/).waitFor();
  await modelPeer.getByText("阿里云百炼 · qwen4-flash · 已配置").waitFor();
  assert.deepEqual(probes, Array(5).fill("qwen4-flash"));
  await peerVerify.click();
  await modelPeer.getByText("阿里云百炼 · qwen3.7-flash · 已配置").waitFor();
  assert.equal(probes.at(-1), "qwen3.7-flash");
  await modelPeer.close();
  await page.getByRole("button", { name: "刷新分析记录" }).click();
  await page.getByText("阿里云百炼 · qwen3.7-flash · 已配置").waitFor();
  await page.getByText("智能养殖", { exact: true }).click();
  await page.getByText("智能养殖", { exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("label select option:checked") !== null,
  );
  await page.getByText("阿里云百炼 · qwen3.7-flash · 已配置").waitFor();
  await page
    .getByLabel("当前关爱计划及最近一次投喂")
    .fill("已按计划投喂，检查剩余饵料。");
  await pause(6500);
  await page.getByRole("button", { name: "分析本单元" }).click();
  await page.getByText("分析模型 · qwen3.7-flash").waitFor();
  await page.getByText(/水龟单元需结合物种/).waitFor();
  await page.getByText("现场复核晒台温度", { exact: true }).waitFor();
  assert.equal(
    checkedModel,
    true,
    "model received scoped temperature and JPEG",
  );
  await page.getByRole("button", { name: "采纳为照护意见" }).click();
  await page.getByText(/· 已采纳为照护意见/).waitFor();
  assert.deepEqual(analyses, ["qwen3.7-flash"]);
  await runAnalysis.click();
  await page.getByText(/分析已提交，请稍后刷新/).waitFor();
  assert.deepEqual(analyses, ["qwen3.7-flash"]);
  console.log(
    "PASS model selection: no key, empty/blank plan, no evidence, unverified selection, 404/403/503 and invalid probe, saved switch, concurrent edit, persisted model and duplicate-run guard",
  );
  console.log(
    "PASS unit telemetry and real camera frame → Bailian-compatible HTTP fixture → administrator accepts care plan",
  );
  const keeper = (pet: string) => call("keeper?pet=" + pet, token);
  assert.equal((await call("keeper?pet=razor")).status, 401);
  const postQuestion = (body: object) =>
    fetch(base + "/app/v1/keeper/ask", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  const q = { pet: "razor", question: "今天的读数怎样？", request: uuid() };
  assert.equal((await postQuestion(q)).status, 403);
  await db.tx((sql) =>
    sql("update gh_trial_pets set adopter=$1 where id='razor'", [home.me.id]),
  );
  const log = await (await keeper("razor")).json();
  assert.equal(log.owner, true);
  assert.ok(
    log.memory.some(
      (m: any) => m.kind === "telemetry" && m.detail.temperature_c === 24.25,
    ),
  );
  assert.ok(log.memory.some((m: any) => m.kind === "review"));
  assert.equal(log.reels.length, 1);
  assert.equal(
    (await (await keeper("sibling")).json()).reels[0].id,
    log.reels[0].id,
  );
  assert.equal((await (await keeper("guppy")).json()).reels.length, 0);
  const observe = (body: object) =>
    fetch(base + "/app/v1/keeper/observe", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  const weighing = {
    pet: "razor",
    kind: "mass",
    value: "217.5",
    request: uuid(),
  };
  assert.equal((await observe({ ...weighing, pet: "guppy" })).status, 403);
  for (let i = 0; i < 2; i++)
    assert.equal((await observe(weighing)).status, 200);
  assert.equal((await observe({ ...weighing, value: "300" })).status, 409);
  assert.equal(
    (await (await keeper("razor")).json()).memory.filter(
      (m: any) => m.kind === "individual" && m.detail.grams === 217.5,
    ).length,
    1,
  );
  assert.equal(
    (await (await keeper("sibling")).json()).memory.some(
      (m: any) => m.kind === "individual",
    ),
    false,
  );
  const latest = (await (await keeper("razor")).json()).memory[0];
  const older = await (
    await call("keeper?pet=razor&before=" + latest.at + "-" + latest.id, token)
  ).json();
  assert.ok(
    older.memory.length > 0 &&
      older.memory.every((m: any) => m.id !== latest.id),
  );
  const recorded = base + "/app/v1/" + log.reels[0].path;
  await exec(
    ffmpeg,
    ["-v", "error", "-i", recorded, "-t", "4", "-f", "null", "-"],
    { timeout: 20000 },
  );
  await assert.rejects(exec(ffmpeg, ["-v", "error", "-i", recorded,
    "-map", "0:a:0", "-t", "0.1", "-f", "null", "-"]), /matches no streams/);
  const siblingPage = page.getByLabel("同缸伙伴");
  await siblingPage.uncheck();
  const refreshed = page.waitForResponse(
    (r) => r.request().method() === "GET" && r.url().includes("/unit-live/"),
  );
  await page.getByRole("button", { name: "刷新状态" }).click();
  await refreshed;
  await page.getByRole("button", { name: "隐藏日记" }).waitFor();
  assert.equal(
    await siblingPage.isChecked(),
    false,
    "refresh must preserve an unsaved pet selection",
  );
  await page.getByRole("button", { name: "隐藏日记" }).click();
  await page.getByRole("button", { name: "展示日记" }).waitFor();
  assert.equal(
    await siblingPage.isChecked(),
    false,
    "diary changes must preserve other form edits",
  );
  assert.equal(
    (await status("sibling")).state,
    "live",
    "draft publication has not been saved",
  );
  assert.equal((await fetch(recorded)).status, 403);
  assert.equal(
    (await fetch(recorded.replace("index.m3u8", "0.ts"))).status,
    403,
  );
  assert.equal((await (await keeper("razor")).json()).reels.length, 0);
  await page.getByRole("button", { name: "展示日记" }).click();
  await page.getByRole("button", { name: "隐藏日记" }).waitFor();
  for (let i = 0; i < 2; i++) {
    const reply = await postQuestion(q);
    assert.equal(reply.status, 200);
    assert.match((await reply.json()).answer, /24.25/);
  }
  assert.equal((await (await keeper("razor")).json()).dialogue.length, 1);
  keeperAvailable = false;
  assert.equal(
    (
      await observe({
        pet: "razor",
        request: uuid(),
        kind: "meal",
        value: "观察到拒食",
      })
    ).status,
    200,
  );
  const fallback = await postQuestion({
    ...q,
    request: uuid(),
    question: "上次称重多少克？",
  });
  assert.equal(fallback.status, 200);
  const summary = await fallback.json();
  assert.equal(summary.model, "记录摘要");
  assert.match(summary.answer, /217\.5\s*克/);
  assert.match(summary.answer, /称重|体重/);
  assert.doesNotMatch(summary.answer, /同单元记录/);
  const mealSummary = await postQuestion({
    ...q,
    request: uuid(),
    question: "最近进食了吗？",
  });
  assert.equal(mealSummary.status, 200);
  assert.match((await mealSummary.json()).answer, /观察到拒食/);
  keeperAvailable = true;
  console.log(
    "PASS scoped keeper memories, shared daily film decoded, owner-only evidence reply and idempotent history",
  );
  const power = await powerFixture(home.me.id);
  const ios = process.argv.includes("--ios");
  if (!ios) await power.start();
  const scoped = await (await call("unit-power?pet=razor&channel=" + room.channel, token)).json();
  assert.equal(scoped.channel, room.channel);
  assert.equal(scoped.units[0].kit, unit);
  if (ios) {
    assert.deepEqual(scoped.units[0].outlets.map((o: {on: boolean | null}) => o.on), [null, null, null, null]);
    // A second, independent member watches the same camera from its sibling
    // page. Exercise the real mobile routes in both directions, not UI echoes.
    const code = nonce().slice(0, 16).toUpperCase();
    await db.tx(sql => sql(
      "insert into gh_trial_invites(digest,expires_ms,remaining,code_id) values($1,$2,1,$3)",
      [inviteDigest(code), Date.now() + 3600000, uuid()],
    ));
    const peer = await fetch(base + "/app/v1/register", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username: "peer@example.invalid", password, invite: code }),
    });
    assert.equal(peer.status, 200);
    const other = await peer.json();
    const renamed = await fetch(base + "/app/v1/account/nickname", {
      method: "POST",
      headers: { origin, "content-type": "application/json", authorization: "Bearer " + other.token },
      body: JSON.stringify({ nickname: "泡泡" }),
    });
    assert.equal(renamed.status, 200);
    // Change both profiles after registration, independently of the app.
    // Re-read home to rule out an avatar only echoed in the write response.
    const hostAvatar = "preset:cat", peerAvatar = "preset:dog";
    for (const [access, avatar] of [[token, hostAvatar], [other.token, peerAvatar]]) {
      const updated = await fetch(base + "/app/v1/account/avatar", {
        method: "POST",
        headers: { origin, "content-type": "application/json", authorization: "Bearer " + access },
        body: JSON.stringify({ avatar }),
      });
      assert.equal(updated.status, 200);
      assert.equal((await updated.json()).avatar, avatar);
      const profile = await (await call("home", access)).json();
      assert.equal(profile.me.avatar, avatar);
      assert.equal(profile.groups.find((card: MemberCard) => card.id === "razor").owner.avatar, hostAvatar);
    }
    const visit = uuid();
    async function social(action: Record<string, string>) {
      const response = await fetch(base + "/app/v1/live-social", {
        method: "POST",
        headers: { origin, "content-type": "application/json", authorization: "Bearer " + other.token },
        body: JSON.stringify({ pet: "sibling", channel: room.channel, visit, ...action }),
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    // Start the peer only on the UI's signal, after the host has opened the
    // full-screen room and received a snapshot. Previews must not consume the
    // short-lived arrival, follow or gift animations.
    const steps = ["power-online", "hub", "following", "unfollowed", "join", "follow", "gift", "chat"];
    let completed = 0, joined = false, delivered = false;
    roomStep = async step => {
      assert.equal(step, steps[completed]);
      if (step === "power-online") {
        // The first heartbeat is gated on the UI observing all four disabled
        // outlets. Return only after the regular edge readback has committed.
        assert.equal(switchAttempts, 0);
        await power.start();
      } else if (step === "hub") {
        // The device panel is closed. Playback checks no longer need an
        // active simulated strip during rotation or quality changes.
        power.stopPolling();
        // A prior visit may still be awaiting its last heartbeat expiry.
        // Reading the directory with a different member must not add either
        // the browsing member or the current simulator preview to the room.
        const deadline = Date.now() + 15_000;
        for (;;) {
          const response = await call("live-directory", other.token);
          assert.equal(response.status, 200);
          const { rooms } = await response.json();
          assertUnitDirectory(rooms, false);
          const [channel] = rooms;
          if (channel.viewers === 0) {
            assert.deepEqual(channel.audience, []);
            break;
          }
          assert.ok(Date.now() < deadline, "Browsing the live hub counted as an active visit");
          await pause(500);
        }
      } else if (step === "following" || step === "unfollowed") {
        const following = step === "following";
        // Read from the original host session, independent of the simulator.
        const catalog = await (await call("home", token)).json();
        const directory = await (await call("live-directory", token)).json();
        assertUnitDirectory(directory.rooms, following);
        const [channel] = directory.rooms;
        assert.equal(channel.viewers, 1, "Opening the plaza must keep the current visit");
        assert.equal(channel.audience[0].id, home.me.id);
        assert.equal(channel.audience[0].avatar, hostAvatar);
        for (const id of ["razor", "sibling"]) {
          assert.equal(catalog.groups.find((p: MemberCard) => p.id === id)?.following, following);
        }
      } else if (step === "join") {
        const snapshot = await social({kind: "watch"});
        assert.equal(snapshot.viewers, 2);
        assert.equal(snapshot.me.nickname, "泡泡");
        assert.equal(snapshot.me.avatar, peerAvatar);
        assert.equal(snapshot.audience.find((guest: {id: string}) => guest.id === home.me.id)?.avatar, hostAvatar);
        joined = true;
      } else if (step === "follow") {
        // This member joined via the sibling page. The public announcement
        // and both page marks must refer to the same unit as the host saw.
        const marked = await social({kind: "follow", request: uuid()});
        assert.equal(marked.following, true);
        assert.equal(marked.activity.find((e: {kind: string; author: {id: string}}) =>
          e.kind === "follow" && e.author.id === other.home.me.id)?.text, publicTitle);
      } else if (step === "gift") {
        await social({kind: "gift", request: uuid(), gift: "fish"});
      } else if (step === "chat") {
        await social({kind: "text", request: uuid(), text: "好可爱呀"});
        // Do not hold up the previous transient-banner assertions with extra reads.
        assertUnitDirectory((await (await call("live-directory", other.token)).json()).rooms, true);
        assertUnitDirectory((await (await call("live-directory", token)).json()).rooms, false);
      }
      completed++;
    };
    const run = await launchUI("testUnitCameraPlayback");
    let finished = false, nextReading = 0;
    const exited = new Promise((r) => run.once("exit", code => { finished = true; r(code); }));
    try {
      while (!finished) {
        const at = Date.now();
        if (at >= nextReading) {
          await sendWater(at, 25);
          nextReading = at + 10_000;
        }
        if (!joined || delivered) {
          await pause(500);
          continue;
        }
        const snapshot = await social({ kind: "watch" });
        const events = snapshot.messages.filter((event: {author: {id: string}}) => event.author.id === home.me.id);
        if (events.filter((event: {gift?: string}) => event.gift === "flower").length === 2 && snapshot.hearts > 0) {
          const reply = events.find((event: {text?: string}) => event.text === "一起看栗子");
          assert.equal(reply?.reply?.id, other.home.me.id);
          assert.equal(reply.reply.avatar, peerAvatar);
          assert.equal(reply?.author.host, true);
          assert.equal(reply.author.avatar, hostAvatar);
          delivered = true;
          await social({ kind: "leave" });
        }
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    } catch (error) {
      if (!finished) run.kill();
      throw error;
    }
    const result = await exited;
    roomStep = undefined;
    const { states, requests } = await power.close();
    assert.equal(result, 0);
    assert.equal(completed, steps.length);
    assert.ok(joined && delivered, "Second viewer did not receive the host reply, gift and heart");
    console.log("PASS hub previews did not join, plaza kept the host online, unit follows matched across both pages, home and room avatars matched, peer exchanged chat, gifts and hearts");
    verifySwitches(states, requests, power.wakes);
    // Automatic playback starts on the original and returns to it from smooth.
    assert.deepEqual([...simulatorPlaylists], ["index.m3u8", "standard.m3u8", "smooth.m3u8"]);
  } else {
    const panel = page.getByRole("button", { name: "设备开关", exact: true });
    await panel.click();
    const basking = page.locator("p").filter({ hasText: "插孔 4 · 晒背灯" });
    const start = basking.getByRole("button", { name: "开启", exact: true });
    await start.waitFor();
    for (const confirmed of [false, true]) {
      const dialog = page.waitForEvent("dialog");
      const click = start.click();
      const prompt = await dialog;
      assert.match(prompt.message(), /开启 S4 晒背灯.*智能饲养计划.*按时关灯/);
      await (confirmed ? prompt.accept() : prompt.dismiss());
      await click;
    }
    await basking.getByRole("button", { name: "关闭", exact: true }).waitFor();
    await page.locator("p").filter({ hasText: "插孔 3 · 照明灯" })
      .getByRole("button", { name: "开启", exact: true }).waitFor();
    await page.getByText("排插已回读", { exact: true }).waitFor();
    await panel.click();
    assert.deepEqual(await power.close(), {
      states: [false, true, false, true],
      requests: [{ outlet: 4, desired: true, status: "confirmed" }],
    });
    console.log("PASS PC cancelled and confirmed S4 independently of S3");
  }
  const stopped = new Promise(resolve => edge!.once("exit", resolve));
  edge.kill();
  await stopped;
  const beforeGap = await (await fetch(url)).text();
  const sourceSeq = Number([...beforeGap.matchAll(/^(\d+)\.ts$/gm)].at(-1)![1]);
  const retained = new URL(sourceSeq + ".ts", url);
  const segment = await (await fetch(retained)).arrayBuffer();
  const afterGap = sourceSeq + 2;
  assert.equal((await fetch(endpoint + "/" + afterGap + "?duration=2", {
    method: "PUT", headers: { authorization: "Bearer " + creds.key, "content-type": "video/mp2t" }, body: segment,
  })).status, 204);
  assert.equal((await status("razor")).state, "live");
  assert.equal((await fetch(retained)).status, 200);
  assert.ok((await (await fetch(url)).text()).includes("#EXT-X-DISCONTINUITY\n#EXTINF:2.000,\n" + afterGap + ".ts"));
  console.log("PASS dropped source segment preserves playback window and signals discontinuity");
  await pause(19000);
  assert.equal((await status("razor")).state, "offline");
  assert.equal((await fetch(url)).status, 503);
  assert.deepEqual((await (await call("live-directory", token)).json()).rooms, []);
  edge = start();
  await onAir();
  const [accepted] = await db.tx((sql) =>
    sql(
      "select created_ms::float8 at from gh_unit_care_reviews where kit_id=$1 and state='accepted'",
      [unit],
    ),
  );
  await pause(Math.max(0, accepted.at + 30050 - Date.now()));
  // A full iOS run can outlast the ten-minute telemetry window. Supply a
  // fresh sample so this check reaches the model even before the next JPEG.
  await db.tx((sql) => reportProbe(sql, "probe-fixture", 24.25));
  analysisAvailable = false;
  await runAnalysis.click();
  await page.getByText(/模型服务未返回有效分析/).waitFor();
  await page.getByText(/· 分析失败/).waitFor();
  await page.getByText(/· 已采纳为照护意见/).waitFor();
  assert.deepEqual(analyses, ["qwen3.7-flash", "qwen3.7-flash"]);
  assert.equal(
    await page.getByRole("button", { name: "采纳为照护意见" }).count(),
    0,
  );
  console.log(
    "PASS upstream inference outage recorded as failed, existing accepted care plan preserved",
  );
  await page.getByRole("button", { name: "刷新状态" }).click();
  await page.getByText("当前状态 · 有实时画面").waitFor();
  const playlist = await (await fetch(url)).text();
  const lastSequence = [...playlist.matchAll(/^(\d+)\.ts$/gm)].at(-1)?.[1];
  assert.ok(lastSequence);
  const snapshot = await readFile(
    resolve("apps/ios/GrowingHome/OpeningAquarium.jpg"),
  );
  const sendSnapshot = () =>
    fetch(endpoint + "/" + lastSequence + "?duration=2", {
      method: "PUT",
      headers: {
        authorization: "Bearer " + creds.key,
        "content-type": "image/jpeg",
      },
      body: new Uint8Array(snapshot),
    });
  assert.equal((await sendSnapshot()).status, 204);
  await db.tx((sql) =>
    sql(
      "update gh_unit_kits set data=jsonb_set(data,'{parts}','[]') where id=$1",
      [unit],
    ),
  );
  assert.equal((await status("razor")).state, "closed");
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(recorded)).status, 403);
  assert.equal((await sendSnapshot()).status, 403);
  const otherWindow = await context.newPage();
  await otherWindow.goto(origin + "/staff/#equipment/kits");
  await otherWindow.getByText("单元摄像头直播", { exact: true }).click();
  await otherWindow.getByLabel("启用单元摄像头采集").uncheck();
  await otherWindow.getByRole("button", { name: "保存直播设置" }).click();
  await otherWindow.getByText("直播已关闭。").waitFor();
  await page.getByRole("button", { name: "刷新状态" }).click();
  await page.getByText("直播设置已在其他窗口更新。").waitFor();
  assert.equal(
    await page.getByLabel("采集机配置", { exact: false }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: "保存直播设置" }).isEnabled(),
    false,
  );
  assert.equal(await siblingPage.isChecked(), false);
  await page.getByRole("button", { name: "放弃未保存修改" }).click();
  assert.equal(await siblingPage.isChecked(), true);
  assert.equal(await page.getByLabel("启用单元摄像头采集").isChecked(), false);
  assert.equal((await call(room.path)).status, 403);
  console.log(
    "PASS disconnect/reconnect, camera removal revokes HLS and queued snapshots, PC stop and multi-window draft recovery",
  );
}
try {
  await checkCamera();
} finally {
  edge?.kill();
  model.close();
  await browser.close();
  bridge.closeAllConnections();
  bridge.close();
  await app.close();
  await db.close();
  await rm(tmp, { recursive: true, force: true });
}
