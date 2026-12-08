import test from "node:test";
import assert from "node:assert/strict";
import { server } from "../services/api/server";
import { database } from "../services/api/db";
import { DAY, sha } from "../services/api/base";

test("resident timeline and monthly reports use verified events, count distinct servings and isolate members", async (t) => {
  const now = Date.parse("2026-12-10T20:00:00Z"),
    month = Date.parse("2026-12-01T00:00:00Z");
  const db = await database(),
    env = {
      now: () => now,
      local: true,
      mail: async () => {},
      secret: "history-qa",
      staffKeys: { keeper: "keeper", support: "support" },
      mediaBase: "http://sandbox/media",
    };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [id, id === "guest", month - DAY],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + DAY],
      );
    }
    await sql(
      "insert into adoptions values('alice','pip',false,'certificate-secret',$1)",
      [month],
    );
    await sql(
      "insert into adoption_periods values('certificate-secret','alice','pip',$1,$2,'member','v3')",
      [month, month + DAY],
    );
    await sql(
      "insert into bond_events values('alice','pip','pat','private1',3,'2026-12-01',$1),('alice','pip','pat','private2',4,'2026-11-30',$2),('bob','pip','pat','private3',40,'2026-12-01',$1),('alice','moss','pat','elsewhere',7,'2026-12-01',$1)",
      [month, month - 1],
    );
    await sql(
      "insert into snapshots(id,user_id,pet,camera,frame,sticker,capture_ms,created_ms,idem,image) values('secret-snap','alice','pip','wide','pond','leaf',$1,$1,'photo','private-pixels')",
      [month + 1],
    );
    await sql(
      "insert into diaries(pet,day,body,published_ms) values('pip','2026-12-01','sample',$1),('pip','2026-12-02','not published',null)",
      [month + 17 * 3600000],
    );
    await sql("insert into diary_reads values('alice','pip','2026-12-01',$1)", [
      month + 18 * 3600000,
    ]);
    const rows = [
      ["shared", "meal", month, "served"],
      ["snack", "snack", month + 7000, "served"],
      ["old", "meal", month - 1, "served"],
      ["cancel", "snack", month + 8000, "refunded"],
    ] as const;
    for (const [id, kind, ms, state] of rows) {
      const slot = "pip-2026-12-10-" + kind;
      await sql(
        "insert into jobs(id,pet,slot,state,due_ms,created_ms,served_ms) values($1,'pip',$2,$3,$4,$4,$4)",
        [id, slot, state, ms],
      );
      for (const [i, u] of (id === "shared"
        ? ["alice", "bob", "alice"]
        : ["alice"]
      ).entries()) {
        const oid = "order-" + id + "-" + i;
        await sql(
          "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) values($1,$2,$3,$1,$4,100,$5,$5)",
          [oid, u, slot, state, ms],
        );
        await sql("insert into job_orders values($1,$2)", [id, oid]);
      }
    }
  });
  let cookie = "",
    csrf = "";
  async function request(path: string, user = "alice", body?: any) {
    const r = await fetch(host + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + user,
        cookie,
        "x-csrf-token": csrf,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      s: r.status,
      v: await r.json(),
      cookie: r.headers.get("set-cookie"),
    };
  }
  async function login(role: string) {
    let r = await request("/admin/v1/auth/login", "alice", {
      role,
      password: role,
    });
    cookie = r.cookie!.split(";")[0];
    csrf = r.v.csrf;
  }
  const report = "/api/v1/pets/pip/monthly-report?month=",
    timeline = "/api/v1/pets/pip/timeline",
    record = "/admin/v1/pets/pip/milestones";
  const enter = (kind: string, at_ms: number, grams?: number) =>
    request(record, "alice", { kind, at_ms, grams });
  assert.equal((await request(timeline, "guest")).s, 403);
  assert.equal((await request(report + "2026-13")).s, 422);
  assert.equal((await request(report + "2027-01")).s, 422);
  assert.equal((await request(timeline + "?before=xx")).s, 422);
  const a = (await request(report + "2026-12")).v;
  assert.deepEqual(
    [
      a.meals,
      a.snacks,
      a.photos,
      a.diaries_read,
      a.bond_points,
      a.measurements,
      a.weight_change_g,
    ],
    [1, 1, 1, 1, 3, 0, null],
  );
  const b = (await request(report + "2026-12", "bob")).v;
  assert.deepEqual(
    [b.meals, b.snacks, b.photos, b.diaries_read, b.bond_points],
    [1, 0, 0, 0, 40],
  );
  const nov = (await request(report + "2026-11")).v;
  assert.equal(nov.meals, 1);
  assert.equal(nov.bond_points, 4);
  await login("support");
  assert.equal((await enter("arrival", month)).s, 403);
  await login("keeper");
  assert.equal((await enter("arrival", month - 5)).s, 200);
  assert.equal((await enter("arrival", month)).s, 409);
  assert.equal((await enter("weigh_in", now + 1, 200)).s, 422);
  assert.equal((await enter("weigh_in", month)).s, 422);
  assert.equal((await enter("new_home", month, 123)).s, 422);
  assert.equal((await enter("weigh_in", month, 1200)).s, 200);
  assert.equal((await request(report + "2026-12")).v.weight_change_g, null);
  assert.equal((await enter("weigh_in", month + 2 * DAY, 1170)).s, 200);
  assert.equal((await request(report + "2026-12")).v.weight_change_g, -30);
  const story = (await request(timeline)).v.items;
  assert.ok(
    story.every((x: any, i: number) => !i || x.at_ms <= story[i - 1].at_ms),
  );
  assert.deepEqual(
    new Set(story.map((x: any) => x.kind)),
    new Set([
      "adopted",
      "ended",
      "first_photo",
      "diary",
      "arrival",
      "weigh_in",
      "first_meal",
      "first_snack",
      "first_bond",
    ]),
  );
  assert.equal(story.filter((x: any) => x.kind === "diary").length, 1);
  assert.ok(
    !JSON.stringify(story).match(
      /certificate-secret|secret-snap|private-pixels|keeper|alice|bob/,
    ),
  );
  const other = (await request(timeline, "bob")).v.items;
  assert.ok(
    other.every(
      (x: any) =>
        !["adopted", "ended", "first_photo", "first_snack"].includes(x.kind),
    ),
  );
  const current = (await request(timeline + "?month=2026-12")).v.items;
  assert.ok(current.every((x: any) => x.at_ms >= month));
  const older = (
    await request(timeline + "?before=" + encodeURIComponent(story[3].id))
  ).v.items;
  assert.deepEqual(older, story.slice(4));
});
