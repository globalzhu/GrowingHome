import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { totpAt, base32 } from "../services/api/two-factor";
import { operations } from "../packages/contracts/operations";
test("authenticator matches RFC 6238 SHA-1 vectors and Base32 provisioning", () => {
  const seed = Buffer.from("12345678901234567890");
  assert.equal(base32(Buffer.from("foobar")), "MZXW6YTBOI");
  for (const [time, expected] of [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ] as const) {
    assert.equal(totpAt(seed, Math.floor(time / 30), 8), expected);
  }
});
test("authenticator and sign-in devices through HTTP", async (t) => {
  const db = await database();
  let now = Date.parse("2026-12-07T10:00:00Z");
  const mails: { subject: string; body: string }[] = [];
  const app = await server(
    db,
    {
      secret: "independent-fixture-key",
      now: () => now,
      local: true,
      mediaBase: "/media",
      staffKeys: {},
      mail: async (_to, subject, body) => {
        mails.push({ subject, body });
      },
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const call = async (
    op: keyof typeof operations,
    body?: unknown,
    access?: string,
    device?: string,
    id = "",
  ) => {
    const s = operations[op],
      r = await fetch(base + s.path.replace("{id}", id), {
        method: s.method,
        headers: {
          "content-type": "application/json",
          "x-device-name": "Test phone",
          ...(access ? { authorization: "Bearer " + access } : {}),
          ...(device ? { "x-device-token": device } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return {
      status: r.status,
      v: await r.json(),
      cache: r.headers.get("cache-control"),
    };
  };
  const email = "factor@example.test",
    password = "Protected-Test-Account8";
  const emailCode = async (purpose: string) => {
    now += 61000;
    assert.equal((await call("sendCode", { email, purpose })).status, 200);
    return mails.at(-1)!.body;
  };
  const first = (
    await call("register", {
      email,
      password,
      nickname: "Visitor",
      age: 21,
      terms: true,
      code: await emailCode("register"),
    })
  ).v;
  const ac = first.access_token,
    dc = first.device_token;
  assert.ok(dc && mails.at(-1)!.subject === "new-device-login");
  const noDevice = await call("login", { email, password });
  assert.equal(noDevice.v.error.code, "EMAIL_CHALLENGE_REQUIRED");
  const legacy = (await call("login", { email, password }, undefined, dc)).v;
  assert.ok(legacy.access_token);
  const s1 = (
    await call("sessions", undefined, legacy.access_token)
  ).v.items.find((d: any) => d.current);
  const rotated = (
    await call("refresh", { refresh_token: legacy.refresh_token })
  ).v;
  const s2 = (
    await call("sessions", undefined, rotated.access_token)
  ).v.items.find((d: any) => d.current);
  assert.equal(s1.id, s2.id);
  assert.equal(s2.device_label, "Test phone");
  const start = await call("factorSetup", { password }, ac);
  assert.equal(start.status, 200);
  assert.match(start.cache!, /no-store/);
  const bits = Array.from(start.v.secret as string, (ch) =>
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch).toString(2).padStart(5, "0"),
  ).join("");
  const raw = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
  const clockCode = () => totpAt(raw, Math.floor(now / 30000));
  assert.equal((await call("factorStatus", undefined, ac)).v.enabled, false);
  const enabled = await call("factorVerify", { code: clockCode() }, ac);
  assert.equal(enabled.status, 200);
  assert.match(enabled.cache!, /no-store/);
  const codes = enabled.v.recovery_codes;
  assert.equal(new Set(codes).size, 10);
  assert.equal((await call("me", undefined, rotated.access_token)).status, 401);
  assert.equal(
    (await call("factorSetup", { password }, ac)).v.error.code,
    "FACTOR_ALREADY_ENABLED",
  );
  const stored = await db.tx(async (sql) => ({
    seeds: await sql("select secret_box from user_factors"),
    backups: await sql("select digest from recovery_codes"),
  }));
  assert.ok(!JSON.stringify(stored).includes(start.v.secret));
  assert.ok(!JSON.stringify(stored).includes(codes[0]));
  const challenge = async () => {
    const c = await call("login", { email, password }, undefined, dc);
    assert.equal(c.v.error.code, "SECOND_FACTOR_REQUIRED");
    assert.equal(c.v.access_token, undefined);
    return c.v.error.details.ticket;
  };
  const ticket = await challenge();
  assert.equal(
    (await call("factorLogin", { ticket, factor: clockCode() })).v.error.code,
    "INVALID_SECOND_FACTOR",
  );
  now += 30000;
  assert.ok(
    (await call("factorLogin", { ticket, factor: clockCode() }, undefined, dc))
      .v.access_token,
  );
  assert.equal(
    (await call("factorLogin", { ticket, factor: codes[0] })).v.error.code,
    "FACTOR_TICKET_EXPIRED",
  );
  const mailLogin = await call("loginCode", {
    email,
    code: await emailCode("login"),
  });
  assert.equal(mailLogin.v.error.code, "SECOND_FACTOR_REQUIRED");
  const byRecovery = await call("factorLogin", {
    ticket: mailLogin.v.error.details.ticket,
    factor: codes[0],
  });
  assert.ok(byRecovery.v.access_token);
  assert.equal(
    (await call("factorStatus", undefined, ac)).v.recovery_remaining,
    9,
  );
  const ticket2 = await challenge();
  assert.equal(
    (await call("factorLogin", { ticket: ticket2, factor: codes[0] })).v.error
      .code,
    "INVALID_SECOND_FACTOR",
  );
  for (let i = 0; i < 4; i++)
    assert.equal(
      (await call("factorLogin", { ticket: ticket2, factor: "INVALID-CODE" }))
        .status,
      401,
    );
  assert.equal(
    (await call("factorLogin", { ticket: ticket2, factor: codes[1] })).v.error
      .code,
    "FACTOR_TICKET_EXPIRED",
  );
  const locked = await challenge();
  assert.equal(
    (await call("factorLogin", { ticket: locked, factor: codes[1] })).status,
    429,
  );
  now += 901000;
  assert.equal(
    (await call("factorLogin", { ticket: locked, factor: codes[1] })).v.error
      .code,
    "FACTOR_TICKET_EXPIRED",
  );
  const renewed = (
    await call("refresh", { refresh_token: first.refresh_token })
  ).v;
  const stale = await challenge();
  const newPwd = "Another-Strong-Pass8";
  assert.equal(
    (
      await call("reset", {
        email,
        code: await emailCode("reset"),
        password: newPwd,
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("factorLogin", { ticket: stale, factor: codes[1] })).status,
    401,
  );
  assert.equal((await call("me", undefined, renewed.access_token)).status, 401);
  const p = await call("login", {
    email,
    password: newPwd,
    code: await emailCode("login"),
  });
  assert.equal(p.v.error.code, "SECOND_FACTOR_REQUIRED");
  const fresh = (
    await call("factorLogin", {
      ticket: p.v.error.details.ticket,
      factor: clockCode(),
    })
  ).v;
  assert.equal(
    (
      await call(
        "factorRemove",
        { password: newPwd, factor: codes[1] },
        fresh.access_token,
      )
    ).status,
    200,
  );
  assert.deepEqual(
    (await call("factorStatus", undefined, fresh.access_token)).v,
    { enabled: false, recovery_remaining: 0 },
  );
  const extra = await call(
    "login",
    { email, password: newPwd },
    undefined,
    fresh.device_token,
  );
  assert.equal(extra.status, 200);
  const removed = (
    await call("sessions", undefined, extra.v.access_token)
  ).v.items.find((d: any) => d.current).id;
  assert.equal(
    (
      await call(
        "revokeSession",
        undefined,
        fresh.access_token,
        undefined,
        removed,
      )
    ).status,
    200,
  );
  assert.equal((await call("me", undefined, extra.v.access_token)).status, 401);
  assert.equal(
    (await call("revokeAll", undefined, fresh.access_token)).status,
    200,
  );
  assert.equal(
    (await call("refresh", { refresh_token: fresh.refresh_token })).status,
    401,
  );
});
