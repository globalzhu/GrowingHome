import { existsSync } from "node:fs";
import { localFleet, refreshFleet } from "../worker/fleet";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { realtime } from "./realtime";
import { database } from "./db";
import { nonce, Runtime } from "./base";
import { server } from "./server";
import { HighlightWorker, highlightEncoder } from "../worker/highlights";
import { Worker } from "../worker/worker";
import { VoiceWorker } from "../worker/voice";
import { simulator, speaker, toy, child } from "../worker/gateway";
if (process.env.NODE_ENV === "production")
  throw new Error("Sandbox services are local-only.");
const root = resolve(process.env.GH_DATA ?? ".local"),
  media = root + "/media",
  port = Number(process.env.PORT ?? 4100);
if (existsSync(resolve(root, "ecs-authority")))
  throw Error("This data directory was retired after ECS migration. Use https://petgrowing.com/staff/#equipment");
await mkdir(media, { recursive: true, mode: 0o700 });
const keyFile = root + "/development-keys.json";
let keys;
try {
  keys = JSON.parse(await readFile(keyFile, "utf8"));
} catch (e: any) {
  if (e.code !== "ENOENT") throw e;
  keys = {
    secret: nonce(),
    gateway: nonce(),
    staff: Object.fromEntries(
      ["admin", "vet", "keeper", "finance", "operations", "support"].map(
        (s) => [s, nonce()],
      ),
    ),
  };
  await writeFile(keyFile, JSON.stringify(keys, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
}
const python = process.env.GH_PYTHON ?? ".tools/py312/bin/python",
  env: Runtime = {
    now: Date.now,
    snapshot: async (pet, camera, frame, sticker, at) =>
      (
        await child(
          python,
          ["services/worker/snapshot.py"],
          JSON.stringify({ pet, camera, frame, sticker, at }),
          { ...process.env, GH_MEDIA_DIR: media },
          8000,
        )
      ).trim(),
    toy: toy(python, root + "/edge.sqlite", keys.gateway),
    secret: keys.secret,
    staffKeys: keys.staff,
    local: true,
    fleet: localFleet(python, root, keys.gateway),
    mediaBase: "http://127.0.0.1:" + port + "/media",
    mail: async (email, subject, body) => {
      await appendFile(
        root + "/mailbox.jsonl",
        JSON.stringify({ email, subject, body }) + "\n",
        { mode: 0o600 },
      );
    },
  };
if (process.env.GH_PASSKEY_ORIGIN) {
  const origin = new URL(process.env.GH_PASSKEY_ORIGIN);
  if (
    origin.origin !== process.env.GH_PASSKEY_ORIGIN ||
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && origin.hostname === "localhost"))
  )
    throw Error(
      "Passkeys need an HTTPS origin or local http://localhost origin.",
    );
  env.passkeys = { rpID: origin.hostname, origin: origin.origin };
}
env.evidence = async (job, video) =>
  (
    await child(
      python,
      ["services/worker/media.py", "evidence"],
      JSON.stringify({ job, video }),
      { ...process.env, GH_MEDIA_DIR: media },
      30000,
    )
  ).trim();
const db = await database(process.env.DATABASE_URL ?? root + "/postgres");
await child(
  python,
  ["services/worker/media.py", "fixtures"],
  "",
  { ...process.env, GH_MEDIA_DIR: media },
  120000,
);
const rtcPort = Number(process.env.GH_RTC_PORT ?? port + 1),
  rtcKey = nonce();
env.rtc = { origin: "http://127.0.0.1:" + rtcPort, key: rtcKey };
const rtc = spawn(
  python,
  [
    "-m",
    "uvicorn",
    "services.media.seat:app",
    "--host",
    "127.0.0.1",
    "--port",
    String(rtcPort),
    "--no-access-log",
  ],
  {
    env: {
      ...process.env,
      GH_MEDIA_DIR: media,
      GH_GATEWAY_JOURNAL: root + "/edge.sqlite",
      GH_RTC_KEY: rtcKey,
    },
    stdio: ["ignore", "inherit", "inherit"],
  },
);
process.once("exit", () => rtc.kill("SIGTERM"));
const app = await server(db, env, media),
  worker = new Worker(
    db,
    env,
    simulator(python, root + "/edge.sqlite", keys.gateway),
    async (job, names, pet, source) =>
      JSON.parse(
        await child(
          python,
          ["services/worker/media.py", "clip"],
          JSON.stringify({ job, names, pet, source }),
          { ...process.env, GH_MEDIA_DIR: media },
          120000,
        ),
      ),
  );
await app.listen(port, "127.0.0.1");
const closeRealtime = await realtime(app.getHttpServer(), db, env);
console.log("GrowingHome simulation at http://127.0.0.1:" + port);
const voices = new VoiceWorker(
  db,
  env.now,
  (pcm, language) =>
    child(
      python,
      ["services/worker/transcribe.py"],
      JSON.stringify({ pcm, language }),
      process.env,
      15000,
    ),
  speaker(python, root + "/edge.sqlite", keys.gateway),
  !!env.fleet,
);
const highlights = new HighlightWorker(
  db,
  env.now,
  highlightEncoder(python, media),
);
const highlightTimer = setInterval(
  () =>
    highlights
      .tick()
      .catch((e) => console.error("Highlight worker:", e.message)),
  3000,
);
const voiceTimer = setInterval(
  () => voices.tick().catch((e) => console.error("Voice worker:", e.message)),
  1500,
);
let sampling = false;
async function monitor() {
  if (sampling) return;
  sampling = true;
  try {
    await refreshFleet(db, env);
  } catch (e) {
    console.error("Fleet monitor:", e instanceof Error ? e.message : "failed");
  } finally {
    sampling = false;
  }
}
void monitor();
const fleetTimer = setInterval(monitor, 10000);
const timer = setInterval(
  () => worker.tick().catch((e) => console.error("Worker:", e.message)),
  1000,
);
for (const sig of ["SIGINT", "SIGTERM"])
  process.once(sig, async () => {
    clearInterval(fleetTimer);
    clearInterval(timer);
    clearInterval(voiceTimer);
    clearInterval(highlightTimer);
    rtc.kill("SIGTERM");
    closeRealtime();
    await app.close();
    await db.close();
    process.exit(0);
  });
