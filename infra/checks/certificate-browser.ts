import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { nonce, sha, DAY } from "../../services/api/base";
import { child } from "../../services/worker/gateway";
const dir = await mkdtemp(join(tmpdir(), "gh-certificate-")),
  db = await database();
await child(
  ".tools/py312/bin/python",
  [
    "-c",
    "from services.worker.media import frame,ROOT;frame('pip',0).save(ROOT/'poster-pip.png')",
  ],
  "",
  { ...process.env, GH_MEDIA_DIR: dir },
  20000,
);
const env = {
  now: Date.now,
  mediaBase: "",
  local: true,
  secret: nonce(),
  mail: async () => {},
  staffKeys: {},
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
  const token = nonce();
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,email,created_ms,guest) values('member','PrivateReader','private@example.test',$1,false)",
      [Date.now()],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values('qa','member',$1,$1,$2,$2)",
      [sha(token), Date.now() + DAY],
    );
  });
  async function req(path: string, body?: any) {
    const r = await fetch(host + "/api/v1/pets/pip/" + path, {
      method: body ? "POST" : "DELETE",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 200);
    return r.json();
  }
  const cert = await req("adopt", { agreement: true }),
    link = await req("certificate/share", {});
  const p = await browser.newPage({ viewport: { width: 390, height: 844 } });
  for (let i = 0; i < 100; i++) {
    if (site.exitCode !== null) throw Error("Next.js exited early");
    try {
      await fetch(base);
      break;
    } catch {
      await sleep(100);
    }
  }
  const response = await p.goto(base + link.path);
  assert.equal(response?.status(), 200);
  const text = await p.locator("body").innerText();
  assert.match(text, /Pip/);
  assert.match(text, /可能在不同成长阶段出售或长期留种/);
  assert.match(text, /不产生所有权/);
  assert.doesNotMatch(text, /赞助|充值|请客|购买|结算|付费/);
  assert.match(response?.headers()["cache-control"] ?? "", /no-store/);
  assert.match(text, new RegExp(cert.certificate.slice(0, 8), "i"));
  const html = await p.content();
  assert.ok(
    !html.includes("PrivateReader") &&
      !html.includes("private@example.test") &&
      !html.includes(cert.certificate),
  );
  await p.waitForFunction(() =>
    [...document.images].some(
      (i) => i.naturalWidth && i.src.includes("poster-pip"),
    ),
  );
  assert.ok(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  if (process.env.GH_CERT_EVIDENCE)
    await p.screenshot({ path: process.env.GH_CERT_EVIDENCE, fullPage: true });
  await req("certificate/share");
  const gone = await p.reload();
  assert.match(gone?.headers()["cache-control"] ?? "", /no-store/);
  assert.equal(gone?.status(), 404);
  assert.ok(
    !(await p.locator("body").innerText()).includes(
      cert.certificate.slice(0, 8).toUpperCase(),
    ),
  );
  const share = nonce(),
    ts = Date.now() - 60000;
  await db.tx(async (sql) => {
    await sql(
      "insert into farm_batches values('lot','simulation','PrivateLot','test','staff record',$1,$1)",
      [ts],
    );
    await sql(
      "insert into farm_animals(id,batch_id,tag,source,started_ms,recorded_ms) values('animal','lot','PrivateTag','staff record',$1,$1)",
      [ts],
    );
    await sql(
      "insert into farm_events(id,animal_id,kind,at_ms,recorded_ms,actor,source,note,weight_g,stage) values('measurement','animal','growth',$1,$1,'guardian','original-file','PrivateNote',215,'hatchling')",
      [ts],
    );
    await sql("insert into farm_passports values($1,'animal',$2,$3,null)", [
      sha(share),
      ts,
      ts + DAY,
    ]);
  });
  const shared = await p.goto(base + "/record/" + share);
  assert.equal(shared?.status(), 200);
  assert.match(shared?.headers()["cache-control"] ?? "", /no-store/);
  assert.match(await p.locator("body").innerText(), /215 克/);
  assert.doesNotMatch(
    await p.content(),
    /PrivateTag|PrivateLot|PrivateNote|original-file|staff record/,
  );
  assert.ok(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  if (process.env.GH_HISTORY_EVIDENCE)
    await p.screenshot({
      path: process.env.GH_HISTORY_EVIDENCE,
      fullPage: true,
    });
  await db.tx((sql) =>
    sql("update farm_passports set revoked_ms=$1", [Date.now()]),
  );
  assert.equal((await p.reload())?.status(), 404);
  assert.doesNotMatch(await p.locator("body").innerText(), /215 克/);
  console.log(
    "Public farm history passed at 390px. A weight was visible, private fields were absent and revocation returned 404.",
  );
  console.log(
    "390px certificate page displayed Pip and a short serial, concealed owner data, and returned 404 on revocation.",
  );
} finally {
  await browser.close();
  site.kill("SIGTERM");
  await app.close();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
