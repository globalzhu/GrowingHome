import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { database, type Row } from "../../services/api/db";
import { server } from "../../services/api/server";
import { DAY, uuid } from "../../services/api/base";
import { operations } from "../../packages/contracts/operations";

const db = await database(),
  now = Date.parse("2026-12-12T17:50:00Z");
const password = uuid();
const app = await server(
  db,
  {
    now: () => now,
    local: true,
    secret: uuid(),
    staffKeys: { admin: password },
    mediaBase: "",
    mail: async () => {},
  },
  ".local/media",
);
try {
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  let headers: Record<string, string> = { "content-type": "application/json" };
  async function api(op: keyof typeof operations, id: string, body?: Row) {
    const spec = operations[op],
      response = await fetch(url + spec.path.replace("{id}", id), {
        method: spec.method,
        headers,
        body: JSON.stringify(body),
      });
    const data = await response.json();
    assert.equal(response.status, 200, op + " " + data.error?.code);
    if (op === "staffLogin")
      headers = {
        ...headers,
        cookie: response.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      };
    return data;
  }
  const check = async (stage: string) => {
    const response = await fetch(
      url + operations.pet.path.replace("{id}", "pip"),
    );
    assert.equal(response.status, 200);
    assert.doesNotMatch(
      await response.text(),
      /private-origin|private-note|recorded_by/,
    );
    await promisify(execFile)(process.argv[2], [], {
      timeout: 30000,
      env: {
        GH_CHECK_ORIGIN: url,
        GH_CHECK_STAGE: stage,
        GH_CHECK_NOW: String(now),
      },
    });
  };
  await api("staffLogin", "", { role: "admin", password });
  await api("saveResident", "pip", {
    name: "Pip",
    habitat: "orchard",
    species: "dog",
    breed: "Mixed",
    sex: "female",
    birthday_est: "2024-12-12",
    arrival: "2025-01-01",
    origin: "private-origin",
    tags: ["Friendly"],
    intro: "Enjoys walks.",
    revision: 1,
  });
  const record = await api("saveVetRecord", "pip", {
    request_id: uuid(),
    kind: "weight",
    grams: 6500,
    at_ms: now,
    note: "private-note",
    public_summary: "recorded",
  });
  await check("home");
  await api("withdrawVetRecord", record.id, {
    request_id: uuid(),
    version: record.version,
    reason: "Test correction",
  });
  const pet = (await api("welfareDesk", "")).items.find(
    (p: Row) => p.id === "pip",
  );
  await api("setResidence", "pip", {
    version: pet.version,
    health: "away",
    return_ms: now + DAY,
    public_note: "See you soon.",
  });
  await check("away");
  console.log(
    "Swift resident HTTP passed: directory, profile, health withdrawal, UTC dates and return information.",
  );
} finally {
  await app.close();
  await db.close();
}
