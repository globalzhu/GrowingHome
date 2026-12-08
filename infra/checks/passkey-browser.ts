/** Ephemeral browser QA fixture. No consumer registration or sign-in web page is published. */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import type { Runtime } from "../../services/api/base";
const db = await database();
let mail = "";
const env: Runtime = {
  local: true,
  now: Date.now,
  secret: "ephemeral-browser-fixture",
  mediaBase: "/media",
  staffKeys: {},
  mail: async (_to, subject, body) => {
    if (subject === "register") mail = body;
  },
};
const app = await server(db, env, ".local");
await app.listen(0, "127.0.0.1");
const url = (await app.getUrl()).replace("127.0.0.1", "localhost");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.GH_CHROME_CHANNEL
    ? { channel: process.env.GH_CHROME_CHANNEL }
    : process.platform === "darwin"
      ? { channel: "chrome" }
      : {}),
});
try {
  const page = await browser.newPage();
  await page.goto(url + "/healthz");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  async function req(
    path: string,
    b?: unknown,
    token?: string,
    method = "POST",
  ) {
    const r = await fetch(url + "/api/v1" + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { s: r.status, v: await r.json() };
  }
  assert.equal((await req("/auth/passkey/options", {})).s, 409);
  env.passkeys = { rpID: "localhost", origin: url };
  const email = "passkey@example.test",
    password = "For-Park-Residents11";
  await req("/auth/email/code", { email, purpose: "register" });
  const registered = await req("/auth/register", {
    email,
    code: mail,
    password,
    nickname: "Park friend",
    age: 22,
    terms: true,
  });
  assert.equal(registered.s, 200);
  const owner = registered.v.access_token;
  const registration = await req("/me/passkeys/options", { password }, owner);
  assert.equal(registration.s, 200);
  const cred = await page.evaluate(async (o) => {
    const config = PublicKeyCredential.parseCreationOptionsFromJSON(o);
    const result = (await navigator.credentials.create({
      publicKey: config,
    })) as PublicKeyCredential;
    return result.toJSON();
  }, registration.v.options);
  const input = {
    request_id: registration.v.request_id,
    name: "Fixture authenticator",
    credential: cred,
  };
  assert.equal((await req("/me/passkeys", input, owner)).s, 200);
  assert.equal((await req("/me/passkeys", input, owner)).s, 401);
  const ask = await req("/auth/passkey/options", {});
  const response = await page.evaluate(async (o) => {
    const config = PublicKeyCredential.parseRequestOptionsFromJSON(o);
    const result = (await navigator.credentials.get({
      publicKey: config,
    })) as PublicKeyCredential;
    return result.toJSON();
  }, ask.v.options);
  const attempt = { request_id: ask.v.request_id, credential: response };
  const logged = await req("/auth/passkey/verify", attempt);
  assert.equal(logged.s, 200, JSON.stringify(logged.v));
  assert.equal(logged.v.user_id, registered.v.user_id);
  assert.equal((await req("/auth/passkey/verify", attempt)).s, 401);
  const keys = (await req("/me/passkeys", undefined, owner, "GET")).v.items;
  assert.equal(keys.length, 1);
  assert.ok(keys[0].last_used_ms);
  assert.equal(
    (await req("/me/passkeys/" + keys[0].id, { password }, owner, "DELETE")).s,
    200,
  );
  assert.equal(
    (await req("/me/passkeys", undefined, owner, "GET")).v.items.length,
    0,
  );
  console.log(
    "PASS: Chrome created a discoverable platform credential, signed a fresh challenge, and the API verified the account, rejected consumed requests and removed the credential.",
  );
} finally {
  await browser.close();
  await app.close();
  await db.close();
}
