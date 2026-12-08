import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { toy, child } from "../../services/worker/gateway";
import { sha, nonce, DAY } from "../../services/api/base";
const dir = await mkdtemp(join(tmpdir(), "gh-seat-")),
  py = ".tools/py312/bin/python",
  journal = join(dir, "edge.sqlite"),
  key = nonce(),
  db = await database();
const sock = net.createServer();
await new Promise<void>((ok) => sock.listen(0, "127.0.0.1", ok));
const port = (sock.address() as net.AddressInfo).port;
await new Promise<void>((ok) => sock.close(() => ok()));
await child(
  py,
  [
    "-c",
    "from services.worker.media import frame,ROOT; frame('pip',0).save(ROOT/'poster-pip.png')",
  ],
  "",
  { ...process.env, GH_MEDIA_DIR: dir },
  120000,
);
const rtcEnv = { origin: "http://127.0.0.1:" + port, key };
const proc = spawn(
  py,
  [
    "-m",
    "uvicorn",
    "services.media.seat:app",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--no-access-log",
  ],
  {
    env: {
      ...process.env,
      GH_RTC_KEY: key,
      GH_GATEWAY_JOURNAL: journal,
      GH_MEDIA_DIR: dir,
    },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
const app = await server(
  db,
  {
    local: true,
    secret: nonce(),
    now: Date.now,
    staffKeys: { keeper: "keeper-fixture" },
    mediaBase: "",
    mail: async () => {},
    toy: toy(py, journal, key),
    rtc: rtcEnv,
  },
  dir,
);
await app.listen(0, "127.0.0.1");
const origin = await app.getUrl(),
  browser = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  });
try {
  let ready = false;
  for (let i = 0; i < 900; i++) {
    if (proc.exitCode !== null)
      throw Error("Media sidecar exited before readiness: " + proc.exitCode);
    try {
      if (
        (
          await fetch(rtcEnv.origin + "/health", {
            headers: { authorization: "Bearer " + key },
            signal: AbortSignal.timeout(500),
          })
        ).status === 204
      ) {
        ready = true;
        break;
      }
    } catch {}
    await sleep(100);
  }
  assert.ok(ready, "Local WebRTC source never reached readiness");
  await db.tx(async (sql) => {
    for (const user of ["a", "b"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,false,$2)",
        [user, Date.now()],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [user, sha(user), Date.now() + DAY],
      );
    }
  });
  const q = "/api/v1/habitats/orchard/control/queue";
  async function req(user: string, path: string, method = "GET", body?: any) {
    const r = await fetch(origin + path, {
      method,
      headers: {
        authorization: "Bearer " + user,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, v: await r.json() };
  }
  const a = (await req("a", q, "POST", {})).v,
    b = (await req("b", q, "POST", {})).v;
  assert.equal(a.state, "active");
  assert.equal(b.ahead, 1);
  assert.equal(b.camera_grant, null);
  const p = await browser.newPage();
  p.on("pageerror", (e) => console.error("player:", e.message));
  p.on("response", (r) => {
    if (r.url().endsWith("/play/rtc")) console.log("SDP response", r.status());
  });
  const pos = () => {
    const v = document.querySelector("video")!;
    if (v.readyState < 2) return -1;
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = 360;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(v, 0, 0, c.width, c.height);
    const d = ctx.getImageData(0, 323, 640, 1).data;
    let total = 0,
      n = 0;
    for (let x = 10; x < 630; x++) {
      const i = x * 4;
      if (d[i] > 205 && d[i + 1] > 105 && d[i + 1] < 205 && d[i + 2] < 95) {
        total += x;
        n++;
      }
    }
    return n ? Math.round(total / n) : -1;
  };
  const show = async (g: string) => {
    await p.goto("about:blank");
    const start = performance.now();
    await p.goto(origin + "/play/camera#" + g);
    try {
      await p.waitForFunction(
        () => {
          const v = document.querySelector("video")!;
          return v.readyState >= 2 && v.videoWidth === 640;
        },
        undefined,
        { timeout: 12000 },
      );
    } catch (e) {
      console.log(
        "Camera failure",
        await p
          .evaluate(async () => {
            return {
              status: document.querySelector("output")?.textContent,
              ready: document.querySelector("video")?.readyState,
            };
          })
          .catch(() => ({ status: "no player diagnostics" })),
      );
      throw e;
    }
    return Math.round(performance.now() - start);
  };
  const firstFrame = await show(a.camera_grant);
  assert.ok(Math.abs((await p.evaluate(pos)) - 320) < 5);
  const t0 = performance.now(),
    cmd = { mode: "left", command_id: "a-step" };
  const path = "/api/v1/control/" + a.id + "/command";
  assert.equal((await req("a", path, "POST", cmd)).v.position, 38);
  assert.equal((await req("a", path, "POST", cmd)).v.position, 38);
  for (let i = 0; i < 40 && Math.abs((await p.evaluate(pos)) - 253) > 5; i++)
    await sleep(50);
  assert.ok(Math.abs((await p.evaluate(pos)) - 253) <= 5);
  const motionLatency = Math.round(performance.now() - t0);
  if (process.env.GH_TOY_EVIDENCE)
    await p.locator("video").screenshot({ path: process.env.GH_TOY_EVIDENCE });
  await req("a", q, "DELETE");
  const next = (await req("b", q)).v;
  assert.equal(next.state, "active");
  assert.equal((await req("a", path, "POST", cmd)).status, 409);
  assert.equal(
    (
      await fetch(origin + "/play/rtc", {
        method: "POST",
        headers: {
          authorization: "Bearer " + a.camera_grant,
          "content-type": "application/sdp",
        },
        body: "x",
      })
    ).status,
    403,
  );
  await show(next.camera_grant);
  await sleep(1000);
  assert.equal(
    (
      await req("b", "/api/v1/control/" + next.id + "/command", "POST", {
        mode: "right",
        command_id: "b-step",
      })
    ).v.position,
    50,
  );
  for (let i = 0; i < 40 && Math.abs((await p.evaluate(pos)) - 320) > 5; i++)
    await sleep(50);
  assert.ok(Math.abs((await p.evaluate(pos)) - 320) <= 5);
  const staff = await fetch(origin + "/admin/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "keeper", password: "keeper-fixture" }),
  });
  const stop = await fetch(origin + "/admin/v1/pets/pip/stop", {
    method: "POST",
    headers: {
      cookie: staff.headers.get("set-cookie")!.split(";")[0],
      "x-csrf-token": (await staff.json()).csrf,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(stop.status, 200);
  assert.equal((await req("b", q)).v.end_reason, "EMERGENCY_STOP");
  await sleep(900);
  const frames = () =>
    p.evaluate(
      () =>
        document.querySelector("video")!.getVideoPlaybackQuality()
          .totalVideoFrames,
    );
  const n = await frames();
  await sleep(1000);
  assert.equal(await frames(), n);
  console.log(
    JSON.stringify({
      first_frame_ms: firstFrame,
      command_to_changed_frame_ms: motionLatency,
      positions: [50, 38, 50],
      frames_after_stop: 0,
      transport: "WebRTC loopback, 640x360 @ 15 fps",
    }),
  );
} finally {
  await browser.close();
  await app.close();
  proc.kill("SIGTERM");
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
