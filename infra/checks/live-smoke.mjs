// Local development preview only. No joins, device commands, sales or ledger writes.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
function local(value) {
  const u = new URL(value);
  assert.ok(
    u.protocol === "http:" &&
      ["127.0.0.1", "localhost"].includes(u.hostname) &&
      !u.username &&
      !u.password &&
      u.pathname === "/" &&
      !u.search &&
      !u.hash,
    "Only loopback sandbox origins are supported",
  );
  return u.origin;
}
const api = local(process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100");
const site = local(process.env.GH_SITE_ORIGIN ?? "http://127.0.0.1:3000");
async function check(origin, path, expected = 200, headers = {}, payload) {
  const r = await fetch(origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(45000),
    method: payload ? "POST" : "GET",
    headers: payload
      ? { ...headers, "content-type": "application/json" }
      : headers,
    body: payload ? JSON.stringify(payload) : undefined,
  });
  assert.equal(r.status, expected, path);
  console.log(path, r.status);
  return r;
}
for (const path of ["/healthz", "/staff/"])
  await (await check(api, path)).body?.cancel();
const desks = [
  "/equipment",
  "/aquatic?mode=simulation",
  "/aquatic-care",
  "/farming?mode=simulation",
  "/farming?mode=real",
  "/farm-care",
  "/companion/metrics",
  "/finance/orders",
];
for (const path of desks)
  await (await check(api, "/admin/v1" + path, 401)).body?.cancel();
const guest = await (
  await check(api, "/api/v1/auth/guest", 200, {}, {})
).json();
assert.ok(guest.access_token);
const session = { authorization: "Bearer " + guest.access_token };
for (const [path, body] of [
  ["/catalog"],
  ["/pets/moss/products"],
  ["/pets/moss/meals"],
  ["/orders", { slot_id: "disabled" }],
  ["/orders", { slot_id: "disabled", sponsored: true }],
]) {
  const rejected = await (
    await check(api, "/api/v1" + path, 410, session, body)
  ).json();
  assert.equal(rejected.error.code, "COMPANION_COMMERCE_RETIRED");
}
const home = await (await check(api, "/api/v1/home", 200, session)).json();
assert.ok(home.pets.length);
const plans = await (
  await check(
    api,
    "/api/v1/pets/" + encodeURIComponent(home.pets[0].id) + "/planned-meals",
    200,
    session,
  )
).json();
assert.ok(plans.simulation && Array.isArray(plans.items));
assert.doesNotMatch(
  JSON.stringify(plans),
  /"(?:price|amount|payment|order_id|sponsored|price_minor|cents)"/,
);
const keys = JSON.parse(
  await readFile(
    join(process.env.GH_DATA ?? ".local", "development-keys.json"),
    "utf8",
  ),
);
const login = await check(
  api,
  "/admin/v1/auth/login",
  200,
  {},
  { role: "admin", password: keys.staff.admin },
);
const headers = {
  cookie: login.headers.get("set-cookie").split(";")[0],
  "x-csrf-token": (await login.json()).csrf,
};
try {
  for (const path of desks) {
    const r = await check(api, "/admin/v1" + path, 200, headers);
    assert.match(r.headers.get("cache-control"), /no-store/);
    const data = await r.json();
    if (path === "/equipment") {
      assert.ok(data.plans.length >= 43);
      assert.ok(
        data.plans.every((p) =>
          p.deferred ? p.gap === 0 : p.on_hand !== null || p.gap === null,
        ),
      );
    }
    if (path.startsWith("/farming?")) {
      assert.equal(data.mode, path.split("=")[1]);
      assert.ok(data.batches.every((b) => b.mode === data.mode));
      if (data.mode === "real") assert.equal(data.pets.length, 0);
    }
    if (path === "/farm-care")
      assert.ok(data.simulation && Array.isArray(data.items));
  }
} finally {
  await (
    await check(api, "/admin/v1/auth/logout", 200, headers, {})
  ).body?.cancel();
}
for (const path of [
  "/",
  "/help",
  "/guide",
  "/welfare",
  "/privacy",
  "/stories",
  "/moss",
]) {
  const text = await (await check(site, path)).text();
  assert.doesNotMatch(
    text,
    /付费餐位|参与拼单|购买月卡|申请小住|立即下单|购物车|充值打赏/,
  );
  if (path === "/guide" || path === "/privacy")
    assert.match(
      text,
      /可能在不同成长阶段出售或长期留种.*陪伴不产生所有权|陪伴不产生所有权.*可能在不同成长阶段出售或长期留种/,
    );
  if (path === "/help") assert.match(text, /无需购买任何东西或观看广告/);
}
await (
  await check(
    local(process.env.GH_GATEWAY_ORIGIN ?? "http://127.0.0.1:4101"),
    "/health",
    403,
  )
).body?.cancel();
console.log(
  "Free companion, isolated farm desks, historical audit, public disclosures and gateway boundary verified.",
);
