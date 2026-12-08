import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { realtime } from "../services/api/realtime";
import { sha, DAY } from "../services/api/base";

test("two full seats, public budget, queue events, early exit, cooldown, vetoes and next-day reopening", async (t) => {
  let now = Date.parse("2026-12-10T16:00:00Z"),
    position = 50,
    calls = 0;
  const db = await database();
  const env = {
    local: true,
    secret: "qa",
    now: () => now,
    staffKeys: { operations: "ops", vet: "vet", admin: "admin" },
    mail: async () => {},
    mediaBase: "",
    toy: async (_: any, _s: any, _id: string, mode: string) => {
      calls++;
      position += mode === "left" ? -12 : mode === "right" ? 12 : 0;
      return { status: "applied", position };
    },
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl(),
    close = realtime(app.getHttpServer(), db, env),
    q = "/api/v1/habitats/orchard/control/queue";
  const ws = new WebSocket(url.replace("http", "ws") + "/api/v1/realtime");
  const events: any[] = [];
  t.after(async () => {
    ws.terminate();
    (await close)();
    await app.close();
    await db.close();
  });
  ws.on("message", (raw) => events.push(JSON.parse(raw.toString())));
  await new Promise<void>((r) =>
    ws.once("open", () => {
      ws.send(JSON.stringify({ op: "subscribe", habitat: "orchard" }));
      r();
    }),
  );
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "carol", "dan"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,false,$2)",
        [id, now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 7 * DAY],
      );
    }
  });
  let cookie = "",
    csrf = "";
  async function call(user: string, path: string, method = "GET", b?: any) {
    const r = await fetch(url + path, {
      method,
      headers: {
        authorization: "Bearer " + user,
        cookie,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return {
      s: r.status,
      v: await r.json(),
      cookie: r.headers.get("set-cookie"),
    };
  }
  async function staff(role: string, password: string) {
    const r = await call("alice", "/admin/v1/auth/login", "POST", {
      role,
      password,
    });
    csrf = r.v.csrf;
    cookie = r.cookie!.split(";")[0];
  }
  const join = async (u: string) => (await call(u, q, "POST", {})).v,
    state = async (u: string) => (await call(u, q)).v,
    leave = async (u: string) => call(u, q, "DELETE");
  const policy = (sec: number) =>
    call("alice", "/admin/v1/pets/pip/policy", "PUT", {
      snacks: 3,
      cooldown_seconds: 2,
      quiet_start: 0,
      quiet_end: 0,
      play_daily_seconds: sec,
      play_seat_seconds: 60,
      play_cooldown_seconds: 300,
    });
  await staff("vet", "vet");
  await policy(120);
  const a = await join("alice");
  assert.equal(a.state, "active");
  assert.equal(a.deadline_ms, a.server_ms + 60000);
  assert.equal((await join("alice")).id, a.id);
  const b = await join("bob");
  assert.equal(b.ahead, 1);
  assert.equal((await join("carol")).ahead, 2);
  await leave("carol");
  assert.equal((await state("carol")).end_reason, "USER_LEFT");
  const path = "/api/v1/control/" + a.id + "/command",
    cmd = { mode: "left", command_id: "sample" };
  assert.equal((await call("bob", path, "POST", cmd)).s, 404);
  assert.equal((await call("alice", path, "POST", cmd)).v.position, 38);
  assert.equal((await call("alice", path, "POST", cmd)).v.position, 38);
  assert.equal(calls, 1);
  assert.equal(
    (await call("alice", path, "POST", { mode: "right", command_id: "sample" }))
      .s,
    409,
  );
  now += 59999;
  assert.equal((await state("alice")).state, "active");
  assert.equal((await state("bob")).state, "queued");
  now++;
  assert.equal((await state("alice")).end_reason, "TIME_UP");
  const active = await state("bob");
  assert.equal(active.id, b.id);
  assert.equal(active.deadline_ms, now + 60000);
  assert.equal((await join("dan")).error.code, "INTERACTION_LIMIT");
  assert.equal((await call("alice", path, "POST", cmd)).s, 409);
  const publicBudget = () => call("", "/api/v1/pets/pip/play-budget");
  assert.equal((await publicBudget()).v.available, false);
  now += 60000;
  assert.equal((await state("bob")).end_reason, "INTERACTION_LIMIT");
  assert.equal((await publicBudget()).v.used_seconds, 120);
  for (
    let i = 0;
    !events.some((e) => e.type === "control.queue") && i < 30;
    i++
  )
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(events.some((e) => e.type === "control.queue"));
  assert.ok(
    events
      .filter((e) => e.type === "control.queue")
      .every((e) => Object.keys(e.data).join(",") === "pet"),
  );
  now = Date.parse("2026-12-11T00:00:00Z");
  assert.equal((await publicBudget()).v.available, true);
  await join("alice");
  now += 4500;
  await leave("alice");
  assert.equal((await state("alice")).remaining_ms, 115500);
  assert.equal((await join("alice")).error.code, "SEAT_COOLDOWN");
  await join("bob");
  await join("carol");
  await staff("admin", "admin");
  await call("alice", "/admin/v1/pets/pip/simulation", "PUT", {
    fault: "absent",
  });
  assert.equal((await state("bob")).end_reason, "PET_WALKED_AWAY");
  assert.equal((await state("carol")).state, "ended");
  await call("alice", "/admin/v1/pets/pip/simulation", "PUT", {
    fault: "none",
  });
  await join("dan");
  await staff("operations", "ops");
  assert.equal(
    (await call("alice", "/admin/v1/pets/pip/stress", "POST", {})).s,
    200,
  );
  assert.equal((await state("dan")).end_reason, "STRESS_PAUSE");
  const until = (await state("carol")).retry_at;
  now = until - 1;
  assert.equal((await join("carol")).error.code, "STRESS_PAUSE");
  now++;
  assert.equal((await join("carol")).state, "active");
  assert.equal(
    (await call("alice", "/admin/v1/pets/pip/stop", "POST", {})).s,
    200,
  );
  assert.equal((await state("carol")).end_reason, "EMERGENCY_STOP");
  assert.equal((await publicBudget()).v.available, false);
  await staff("vet", "vet");
  await call("alice", "/admin/v1/pets/pip/health", "PUT", { health: "active" });
  now += DAY;
  await join("alice");
  await join("bob");
  await db.tx((sql) =>
    sql("update users set deletion_ms=$2 where id=$1", [
      "alice",
      now + 14 * DAY,
    ]),
  );
  assert.equal((await state("bob")).state, "active");
  assert.equal((await state("alice")).end_reason, "ACCOUNT_WITHDRAWN");
});
