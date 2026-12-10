import test from "node:test";
import assert from "node:assert/strict";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { operations } from "../packages/contracts/operations";
import { DAY, day } from "../services/api/base";
import { carePhoto } from "./care-photo-fixture";

type Staff = { cookie: string; csrf: string };
const checks = { water: "ok", food: "ok", environment: "ok", resident: "ok" };
const note = "巡检备注只供照护团队查看";
const resolution = "当班人员已复核，记录仅供兽医查看。";
const start = Date.parse("2026-12-07T11:50:00Z");

async function fixture(t: test.TestContext) {
  let now = start;
  const db = await database();
  const app = await server(
    db,
    {
      now: () => now,
      local: true,
      mediaBase: "",
      secret: "inspection-test",
      staffKeys: {
        admin: "admin",
        keeper: "keeper",
        vet: "vet",
        support: "support",
        operations: "operations",
      },
      mail: async () => {
        throw new Error("No external messages");
      },
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  async function request(
    staff: Staff | undefined,
    op: keyof typeof operations,
    id = "",
    body?: object,
  ) {
    const spec = operations[op];
    const response = await fetch(
      host + spec.path.replace("{id}", encodeURIComponent(id)),
      {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          cookie: staff?.cookie ?? "",
          "x-csrf-token": staff?.csrf ?? "",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    return {
      status: response.status,
      value: await response.json(),
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }
  async function call(
    staff: Staff | undefined,
    op: keyof typeof operations,
    id = "",
    body?: object,
    expected = 200,
  ) {
    const r = await request(staff, op, id, body);
    assert.equal(r.status, expected, op + " " + JSON.stringify(r.value.error));
    return r.value;
  }
  async function login(role: string): Promise<Staff> {
    const r = await request(undefined, "staffLogin", "", {
      role,
      password: role,
    });
    assert.equal(r.status, 200);
    return { cookie: r.cookie!, csrf: r.value.csrf };
  }
  const list = async (staff: Staff) =>
    (await call(staff, "inspectionDesk")).items as Row[];
  const scheduled = (request_id: string, shift = "am") => ({
    request_id,
    day: day(now),
    shift,
    checks,
    note: "",
    photo_base64: carePhoto,
  });
  const report = (request_id: string) => ({
    request_id,
    note,
    photo_base64: carePhoto,
  });
  return {
    request,
    call,
    login,
    list,
    db,
    setTime: (ms: number) => {
      now = ms;
    },
    scheduled,
    report,
  };
}

test("two UTC rounds require complete evidence, with exactly one private photo and linked veterinary case", async (t) => {
  const { call, login, list, request, db, scheduled, setTime, report } =
    await fixture(t);
  const keeper = await login("keeper"),
    second = await login("keeper"),
    vet = await login("vet"),
    support = await login("support"),
    admin = await login("admin");
  await call(undefined, "inspectionDesk", "", undefined, 401);
  await call(support, "inspectionDesk", "", undefined, 403);
  await call(vet, "submitInspection", "pip", scheduled("vet"), 403);
  await call(vet, "reportIncident", "pip", report("vet-report"), 403);
  await call(
    { ...keeper, csrf: "invalid" },
    "submitInspection",
    "pip",
    scheduled("csrf"),
    403,
  );
  const first = await list(keeper);
  assert.equal(
    first.filter((r) => r.kind === "inspection" && r.state === "open").length,
    3,
  );
  assert.equal(
    first.filter((r) => r.kind === "inspection" && r.state === "upcoming")
      .length,
    3,
  );
  assert.equal(
    first.filter((r) => r.kind === "incident" && r.state === "available")
      .length,
    3,
  );
  assert.equal(new Set(first.map((r) => r.id)).size, 9);
  assert.deepEqual(await list(vet), []);
  const open = first.find(
    (r) => r.kind === "inspection" && r.shift === "am" && r.pet === "pip",
  )!;
  assert.equal(open.due_ms, Date.parse("2026-12-07T12:00:00Z"));
  assert.equal(
    (
      await call(
        keeper,
        "submitInspection",
        "pip",
        scheduled("early", "pm"),
        409,
      )
    ).error.code,
    "INSPECTION_NOT_STARTED",
  );
  await call(
    keeper,
    "submitInspection",
    "pip",
    { ...scheduled("stale"), day: "2026-12-06" },
    409,
  );
  await call(
    keeper,
    "submitInspection",
    "pip",
    { ...scheduled("partial"), checks: { water: "ok" } },
    422,
  );
  await call(
    keeper,
    "submitInspection",
    "pip",
    { ...scheduled("photo"), photo_base64: "eA==" },
    422,
  );
  await call(
    keeper,
    "reportIncident",
    "pip",
    { ...report("blank"), note: "   " },
    422,
  );
  const bad = {
    ...scheduled("abnormal"),
    checks: { ...checks, water: "issue" },
  };
  assert.equal(
    (await call(keeper, "submitInspection", "pip", bad, 422)).error.code,
    "INCIDENT_NOTE_REQUIRED",
  );
  assert.equal(
    (await db.tx((sql) => sql("select * from care_photos"))).length,
    0,
  );
  const body = { ...bad, note };
  const [receipt, repeat] = await Promise.all([
    call(keeper, "submitInspection", "pip", body),
    call(keeper, "submitInspection", "pip", body),
  ]);
  assert.deepEqual(receipt, repeat);
  assert.equal(receipt.case_id, receipt.id);
  assert.equal(
    (
      await call(
        keeper,
        "submitInspection",
        "pip",
        { ...body, note: "different" },
        409,
      )
    ).error.code,
    "REPORT_REQUEST_REUSED",
  );
  await call(keeper, "reportIncident", "pip", report(body.request_id), 409);
  const competing = await Promise.all([
    request(keeper, "submitInspection", "moss", scheduled("one")),
    request(second, "submitInspection", "moss", scheduled("two")),
  ]);
  assert.deepEqual(competing.map((x) => x.status).sort(), [200, 409]);
  assert.equal(competing.find((x) => x.status === 200)?.value.case_id, null);
  const rows = await list(vet);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, receipt.case_id);
  assert.equal(rows[0].photo_id, receipt.photo_id);
  assert.equal(rows[0].checks.water, "issue");
  assert.equal(rows[0].note, note);
  assert.equal(rows[0].state, "open");
  assert.equal(
    (await list(keeper)).find((r) => r.id === open.id)?.case_state,
    "open",
  );
  await call(support, "carePhoto", receipt.photo_id, undefined, 403);
  const photo = await call(vet, "carePhoto", receipt.photo_id);
  assert.equal(
    Buffer.from(photo.image, "base64").subarray(0, 2).toString("hex"),
    "ffd8",
  );
  await db.tx(async (sql) => {
    assert.equal((await sql("select * from inspection_reports")).length, 2);
    assert.equal((await sql("select * from vet_cases")).length, 1);
    assert.equal((await sql("select * from care_photos")).length, 2);
  });
  setTime(open.due_ms);
  const after = await list(keeper);
  assert.equal(after.find((r) => r.id === open.id)?.state, "done");
  assert.equal(
    after.find((r) => r.pet === "clover" && r.shift === "am")?.state,
    "expired",
  );
  assert.equal(
    after.find((r) => r.pet === "pip" && r.shift === "pm")?.state,
    "open",
  );
  await call(keeper, "submitInspection", "clover", scheduled("late"), 409);
  assert.deepEqual(
    await call(keeper, "submitInspection", "pip", body),
    receipt,
  );
  await call(keeper, "submitInspection", "pip", scheduled("noon", "pm"));
  assert.equal(
    (await list(keeper)).filter((r) => r.pet === "pip" && r.state === "done")
      .length,
    2,
  );
  await db.tx(async (sql) => {
    await sql("update pets set health='departed' where id='clover'");
    await sql("update pets set health='away' where id='moss'");
  });
  await call(
    keeper,
    "submitInspection",
    "clover",
    scheduled("left", "pm"),
    409,
  );
  await call(keeper, "reportIncident", "clover", report("left"), 409);
  await call(keeper, "submitInspection", "moss", scheduled("away", "pm"), 409);
  const latest = await list(admin);
  assert.ok(!latest.some((r) => r.pet === "clover"));
  assert.ok(!latest.some((r) => r.pet === "moss" && r.kind === "inspection"));
  assert.equal(latest.filter((r) => r.kind === "vet_case").length, 1);
  assert.equal(
    latest.filter((r) => r.kind === "incident" && r.pet === "pip").length,
    1,
  );
  assert.equal(new Set(latest.map((r) => r.id)).size, latest.length);
});

test("standalone alerts survive shift changes; only the live claimant can close, and logout or expiry releases a case", async (t) => {
  const { call, login, list, request, db, report, setTime } = await fixture(t);
  const keeper = await login("keeper"),
    a = await login("vet"),
    b = await login("vet");
  await call(keeper, "vetAlerts", "", undefined, 403);
  await call(await login("support"), "vetAlerts", "", undefined, 403);
  const body = report("immediate");
  const r = await call(keeper, "reportIncident", "moss", body);
  assert.deepEqual(await call(keeper, "reportIncident", "moss", body), r);
  const id = r.case_id;
  assert.deepEqual(await call(a, "vetAlerts"), { open: 1 });
  assert.ok(id);
  await call(keeper, "claimIncident", id, {}, 403);
  await call(keeper, "closeIncident", id, { resolution }, 403);
  await call(a, "claimIncident", "missing", {}, 404);
  await call(a, "closeIncident", id, { resolution }, 409);
  const attempts = await Promise.all(
    [a, b].map((staff) => request(staff, "claimIncident", id, {})),
  );
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
  const [winner, other] = attempts[0].status === 200 ? [a, b] : [b, a];
  const claimed = await call(winner, "claimIncident", id, {});
  assert.deepEqual(await call(other, "vetAlerts"), { open: 0 });
  assert.equal(claimed.claim_until_ms, start + 30 * 60_000);
  assert.equal((await list(winner))[0].mine, true);
  assert.equal((await list(other))[0].mine, false);
  assert.doesNotMatch(
    JSON.stringify(await list(other)),
    /claim_session|request_hash|photo_base64/,
  );
  assert.equal(
    (await call(other, "closeIncident", id, { resolution }, 409)).error.code,
    "CASE_CLAIMED",
  );
  await call(winner, "closeIncident", id, { resolution: "  " }, 422);
  setTime(claimed.claim_until_ms);
  assert.deepEqual(await call(other, "vetAlerts"), { open: 1 });
  assert.equal((await list(winner))[0].state, "open");
  assert.equal(
    (await call(winner, "closeIncident", id, { resolution }, 409)).error.code,
    "CLAIM_EXPIRED",
  );
  await call(other, "claimIncident", id, {});
  await call(winner, "closeIncident", id, { resolution }, 409);
  const closed = await call(other, "closeIncident", id, { resolution });
  assert.equal(closed.state, "closed");
  assert.deepEqual(
    await call(other, "closeIncident", id, { resolution }),
    closed,
  );
  await call(winner, "claimIncident", id, {}, 409);
  await call(other, "closeIncident", id, { resolution: "replace" }, 409);
  const keeperRows = await list(keeper);
  assert.equal(
    keeperRows.find((r) => r.kind === "incident" && r.pet === "moss")?.recent[0]
      .state,
    "closed",
  );
  assert.ok(!JSON.stringify(keeperRows).includes(resolution));
  const next = await call(keeper, "reportIncident", "pip", report("another"));
  await call(winner, "claimIncident", next.id, {});
  await call(winner, "staffLogout", "", {});
  assert.equal(
    (await list(other)).find((row) => row.id === next.id)?.state,
    "open",
  );
  const sessionExpiry = start + 7 * DAY;
  setTime(sessionExpiry - 2 * 60_000);
  const short = await call(other, "claimIncident", next.id, {});
  assert.equal(short.claim_until_ms, sessionExpiry);
  setTime(sessionExpiry);
  await call(other, "inspectionDesk", "", undefined, 401);
  const incoming = await login("vet");
  const cases = await list(incoming);
  assert.deepEqual(
    cases.map((row) => row.id),
    [next.id],
  );
  assert.equal(cases[0].state, "open");
  assert.equal(cases[0].day, day(start));
  await call(incoming, "claimIncident", next.id, {});
  await call(incoming, "closeIncident", next.id, { resolution });
  const logs = await db.tx((sql) =>
    sql(
      "select action,detail from audit where action in ('reportIncident','submitInspection','claimIncident','closeIncident')",
    ),
  );
  assert.ok(logs.some((row) => row.action === "reportIncident"));
  assert.ok(logs.some((row) => row.action === "closeIncident"));
  const text = JSON.stringify(logs);
  for (const value of [note, resolution, carePhoto, winner.cookie, other.csrf])
    assert.ok(!text.includes(value));
});
