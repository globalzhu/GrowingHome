import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { nonce } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { scheduleTasks } from "../services/api/care-schedule";

test("care scheduling preserves welfare decisions, UTC deadlines and a single audited completion", async (t) => {
  let now = Date.parse("2026-12-07T23:58:00Z");
  const db = await database();
  const staffKeys = {
    vet: nonce(),
    keeper: nonce(),
    admin: nonce(),
    operations: nonce(),
    support: nonce(),
  };
  const app = await server(
    db,
    {
      now: () => now,
      mail: async () => {},
      staffKeys,
      local: true,
      secret: nonce(),
      mediaBase: "http://sandbox.test/media",
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const sessions: Record<string, Record<string, string>> = {};
  async function call(
    role: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
  ) {
    const spec = operations[op];
    const response = await fetch(base + spec.path.replace("{id}", id), {
      method: spec.method,
      headers: { "content-type": "application/json", ...sessions[role] },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    if (op === "staffLogin")
      sessions[role] = {
        cookie: response.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      };
    return { status: response.status, data };
  }
  async function yes(...args: Parameters<typeof call>) {
    const result = await call(...args);
    assert.equal(
      result.status,
      200,
      args[1] + " " + JSON.stringify(result.data),
    );
    return result.data;
  }
  const tasks = () => db.tx((sql) => scheduleTasks(sql, now));
  const query = (q: string, args: any[] = []) => db.tx((sql) => sql(q, args));
  const today = "2026-12-07",
    tomorrow = "2026-12-08";
  const plan = { pet: "pip", kind: "cleaning", day: today };
  const schedule = (props: object = {}) =>
    yes("vet", "scheduleCare", "", { ...plan, ...props });
  const start = (id: string) => call("keeper", "startCare", id, {});
  const finish = (id: string, body: object) =>
    call("keeper", "finishCare", id, body);
  const checkPair = (a: { status: number }, b: { status: number }) =>
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);

  assert.equal((await call("guest", "careSchedule", "pip")).status, 401);
  for (const [role, password] of Object.entries(staffKeys))
    await yes(role, "staffLogin", "", { role, password });
  sessions.badCsrf = { cookie: sessions.vet.cookie };
  assert.equal((await call("badCsrf", "scheduleCare", "", plan)).status, 403);
  assert.equal((await call("support", "careSchedule", "pip")).status, 403);
  assert.equal((await call("keeper", "scheduleCare", "", plan)).status, 403);
  assert.equal((await call("vet", "careSchedule", "unknown")).status, 404);
  for (const day of ["2026-12-06", "2026-02-29"])
    assert.equal(
      (await call("vet", "scheduleCare", "", { ...plan, day })).status,
      422,
    );
  const pair = await Promise.all([
    call("admin", "scheduleCare", "", plan),
    call("vet", "scheduleCare", "", plan),
  ]);
  checkPair(pair[0], pair[1]);
  const cleaning = pair.find((r) => r.status === 200)!.data;
  assert.equal(cleaning.state, "scheduled");
  assert.equal(cleaning.due_ms, Date.parse("2026-12-07T23:59:59.999Z"));
  assert.equal(
    (await call("operations", "startCare", cleaning.id, {})).status,
    403,
  );
  assert.equal((await finish(cleaning.id, { checked: true })).status, 409);
  const later = await schedule({ day: tomorrow });
  assert.equal((await start(later.id)).data.error.code, "CARE_NOT_DUE");
  assert.deepEqual(
    (await tasks()).map((r) => r.id),
    [cleaning.id],
  );
  const checkup = await schedule({ kind: "checkup" });
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,created_ms) values('a','A',$1),('b','B',$1)",
      [now],
    );
    await sql(
      "insert into controls(id,user_id,pet,state,created_ms,started_ms) values('one','a','pip','active',$1,$1),('two','b','pip','queued',$1,null)",
      [now],
    );
    await sql(
      "insert into watch_tickets values('a','pip','here',$1,false),('b','moss','elsewhere',$1,false)",
      [now],
    );
  });
  const started = await Promise.all([start(cleaning.id), start(cleaning.id)]);
  checkPair(started[0], started[1]);
  assert.equal((await start(checkup.id)).data.error.code, "CARE_IN_PROGRESS");
  assert.deepEqual(
    await query("select health,maintenance from pets where id='pip'"),
    [{ health: "active", maintenance: true }],
  );
  assert.deepEqual(await query("select ticket from watch_tickets"), [
    { ticket: "elsewhere" },
  ]);
  assert.equal(
    (
      await query(
        "select id from controls where state='ended' and end_reason='PET_UNAVAILABLE'",
      )
    ).length,
    2,
  );
  assert.equal(
    (
      await query(
        "select 1 from event_outbox where channel='habitat:orchard' and kind='state' and detail->>'health'='maintenance' and detail->>'available'='false'",
      )
    ).length,
    1,
  );
  for (const proof of [
    { grams: 1 },
    { checked: false },
    { checked: true, grams: 123 },
  ])
    assert.equal((await finish(cleaning.id, proof)).status, 422);
  await query("update pets set health='resting' where id='pip'");
  now = Date.parse("2026-12-08T00:01:00Z");
  const overdue = await tasks();
  const desk = await yes("keeper", "todayCare");
  const active = desk.items.find((r: any) => r.id === cleaning.id);
  assert.equal(active.type, "cleaning");
  assert.equal(active.overdue, true);
  assert.equal(active.maintenance, true);
  assert.equal(active.state, "in_progress");
  assert.deepEqual(
    overdue.map((r) => r.overdue),
    [true, true, false],
  );
  assert.equal(overdue[2].id, later.id);
  const done = await yes("keeper", "finishCare", cleaning.id, {
    checked: true,
  });
  assert.equal(done.checked, true);
  assert.equal(done.state, "completed");
  assert.deepEqual(
    await query("select health,maintenance from pets where id='pip'"),
    [{ health: "resting", maintenance: false }],
  );
  assert.equal((await start(later.id)).data.error.code, "PET_UNAVAILABLE");
  await yes("keeper", "startCare", checkup.id, {});
  for (const proof of [
    { checked: true },
    { grams: 0 },
    { grams: 1.5 },
    { grams: 1000001 },
  ])
    assert.equal((await finish(checkup.id, proof)).status, 422);
  await query(
    "insert into resident_milestones values ('existing','pip','weigh_in',$1,5000,'vet',$1)",
    [now],
  );
  assert.equal(
    (await finish(checkup.id, { grams: 4900 })).data.error.code,
    "MILESTONE_EXISTS",
  );
  assert.equal(
    (await tasks()).find((r) => r.id === checkup.id)?.state,
    "in_progress",
  );
  now++;
  const completed = await Promise.all([
    finish(checkup.id, { grams: 4900 }),
    finish(checkup.id, { grams: 4900 }),
  ]);
  checkPair(completed[0], completed[1]);
  const record = completed.find((r) => r.status === 200)!.data;
  assert.deepEqual(
    await query(
      "select id,grams,recorded_by from resident_milestones where pet='pip' and kind='weigh_in' and at_ms=$1",
      [now],
    ),
    [{ id: record.milestone_id, grams: 4900, recorded_by: "keeper" }],
  );
  assert.deepEqual(
    (await tasks()).map((r) => r.id),
    [later.id],
  );
  const history = await yes("keeper", "careSchedule", "pip");
  assert.equal(history.today, tomorrow);
  assert.equal(history.items.length, 3);
  const weight = history.items.find((row: any) => row.id === checkup.id);
  assert.equal(weight.finished_ms, now);
  assert.equal(weight.started_by, "keeper");
  assert.equal(weight.scheduled_by, "vet");

  await query("update pets set health='active' where id='pip'");
  await yes("vet", "startCare", later.id, {});
  await schedule({ day: "2026-12-09", kind: "checkup" });
  await yes("operations", "departResident", "pip", {
    reason: "retired",
    confirm_name: "Pip",
    tribute: "感谢一路陪伴。",
  });
  const past = await yes("admin", "careSchedule", "pip");
  assert.equal(past.maintenance, false);
  assert.equal(past.health, "departed");
  assert.equal(
    past.items.filter(
      (r: any) => r.state === "cancelled" && r.cancelled_by === "operations",
    ).length,
    2,
  );
  assert.equal(
    past.items.filter((r: any) => r.state === "completed").length,
    2,
  );
  assert.deepEqual(await tasks(), []);
  assert.equal(
    (await finish(later.id, { checked: true })).data.error.code,
    "RESIDENT_DEPARTED",
  );
  assert.equal((await start(later.id)).data.error.code, "RESIDENT_DEPARTED");
  assert.equal(
    (await call("vet", "scheduleCare", "", { ...plan, day: "2026-12-10" })).data
      .error.code,
    "RESIDENT_DEPARTED",
  );
  assert.deepEqual(
    await query(
      "select action,count(*)::int as n from audit where action in ('care.cancelled','scheduleCare','startCare','finishCare') group by action order by action",
    ),
    [
      { action: "care.cancelled", n: 2 },
      { action: "finishCare", n: 2 },
      { action: "scheduleCare", n: 4 },
      { action: "startCare", n: 3 },
    ],
  );
});
