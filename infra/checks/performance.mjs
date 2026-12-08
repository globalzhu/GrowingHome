import assert from "node:assert/strict";
const base = process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100";
const samples = [];
for (let i = 0; i < 105; i++) {
  const start = performance.now();
  const r = await fetch(base + "/api/v1/home");
  assert.equal(r.status, 200);
  await r.arrayBuffer();
  if (i >= 5) samples.push(performance.now() - start);
}
samples.sort((a, b) => a - b);
const p95 = samples[94];
console.log(
  JSON.stringify({
    scope: "local HTTP, 1 client, 100 warm requests",
    p95_ms: +p95.toFixed(2),
    budget_ms: 200,
  }),
);
assert.ok(p95 <= 200);
