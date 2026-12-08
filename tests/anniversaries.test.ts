import test from "node:test";
import assert from "node:assert/strict";
import { server } from "../services/api/server";
import { database, type SQL } from "../services/api/db";
import { DAY, sha } from "../services/api/base";
import { seed } from "../services/api/welfare";
import { dispatchNotifications } from "../services/api/notifications";
import {
  dispatchAnniversaries,
  anniversaryDeliveryActive,
} from "../services/api/anniversaries";

const now = Date.parse("2028-02-29T12:00:00Z");

async function adopt(sql: SQL, user: string, pet: string, started: number) {
  const cert = "private-" + user + "-" + pet + started;
  await sql(
    "insert into adoptions values($1,$2,true,$3,$4) on conflict(user_id,pet) do update set certificate=$3,started=$4,active=true",
    [user, pet, cert, started],
  );
  await sql(
    "insert into adoption_periods(certificate,user_id,pet,started,agreement_version) values($1,$2,$3,$4,'v3')",
    [cert, user, pet, started],
  );
}

test("current period, known dates and leap-day anniversaries only; stale pushes cannot follow an old certificate", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await seed(sql, now);
    for (const user of [
      "live",
      "former",
      "deleting",
      "guest",
      "changed",
      "departed",
      "unknown",
      "fresh",
      "end",
    ]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [user, user === "guest", now - 400 * DAY],
      );
      await adopt(
        sql,
        user,
        user === "departed" ? "clover" : user === "unknown" ? "moss" : "pip",
        now - (user === "unknown" || user === "fresh" ? 12 : 100) * DAY,
      );
    }
    await sql("update users set deletion_ms=$1 where id='deleting'", [
      now + 2 * DAY,
    ]);
    await sql("update pets set health='departed' where id='clover'");
    await sql("update adoptions set active=false where user_id='former'");
    await sql("update adoption_periods set ended_ms=$1 where user_id='end'", [
      now - 1,
    ]);
    await sql(
      "insert into resident_birthdays values('pip','2020-02-29','test',$1)",
      [now],
    );
    await dispatchAnniversaries(sql, now - DAY);
    assert.equal((await sql("select * from anniversary_cards")).length, 0);
    await dispatchAnniversaries(sql, now);
    await dispatchAnniversaries(sql, now + 500);
    const cards = await sql(
      "select user_id,kind,id,years from anniversary_cards order by user_id,kind",
    );
    assert.deepEqual(
      cards.map((c) => [c.user_id, c.kind, c.years]),
      [
        ["changed", "adoption", null],
        ["changed", "birthday", 8],
        ["fresh", "birthday", 8],
        ["live", "adoption", null],
        ["live", "birthday", 8],
      ],
    );
    const ready = (who: string, kind: string, ref: string, at = now) =>
      anniversaryDeliveryActive(sql, who, "anniversary." + kind, ref, at);
    assert.equal(await ready("changed", "adoption", cards[0].id), true);
    assert.equal(await ready("live", "adoption", cards[0].id), false);
    assert.equal(await ready("changed", "birthday", cards[0].id), false);
    assert.equal(
      await ready("changed", "adoption", cards[0].id, now + DAY),
      false,
    );
    await sql("update adoptions set active=false where user_id='changed'");
    await sql(
      "update adoption_periods set ended_ms=$1 where user_id='changed'",
      [now + 1],
    );
    await adopt(sql, "changed", "pip", now + 2);
    await dispatchAnniversaries(sql, now + 3);
    assert.equal(
      await ready("changed", "adoption", cards[0].id, now + 3),
      false,
    );
    assert.equal(
      await ready("changed", "birthday", cards[1].id, now + 3),
      false,
    );
    await sql("update users set deletion_ms=$1 where id='fresh'", [now + 4]);
    assert.equal(await ready("fresh", "birthday", cards[2].id, now + 4), false);
    await sql("delete from resident_birthdays where pet='pip'");
    assert.equal(await ready("live", "birthday", cards[4].id, now + 4), false);
    await sql("update pets set health='departed' where id='pip'");
    assert.equal(await ready("live", "adoption", cards[3].id, now + 4), false);
    await dispatchNotifications(sql, now + 5);
    const rows = await sql(
      "select d.state,d.reason from notification_deliveries d join notices n on d.notice_id=n.id where n.kind like 'anniversary.%' and d.channel='push'",
    );
    assert.equal(rows.length, 5);
    assert.ok(
      rows.every(
        (row) =>
          row.state === "suppressed" &&
          ["expired", "deletion_pending"].includes(row.reason),
      ),
    );
    await sql(
      "insert into resident_birthdays values('moss','2020-02-29','test',$1)",
      [now],
    );
    for (const date of ["2029-02-28", "2029-03-01"])
      await dispatchAnniversaries(sql, Date.parse(date + "T12:00:00Z"));
    assert.equal((await sql("select * from anniversary_cards")).length, 5);
    await dispatchAnniversaries(sql, Date.parse("2032-02-29T12:00:00Z"));
    const later = await sql(
      "select * from anniversary_cards where day='2032-02-29'",
    );
    assert.deepEqual(later.map((c) => c.user_id).sort(), ["unknown"]);
    assert.ok(later.every((c) => c.kind === "birthday" && c.years === 12));
    await sql("delete from adoptions where user_id='changed'");
    assert.equal(
      (await sql("select * from anniversary_cards where user_id='changed'"))
        .length,
      0,
    );
  });
});

test("keeper dates, arrival milestone, personal cards, notification channel and cross-account access over HTTP", async (t) => {
  const db = await database();
  const app = await server(
    db,
    {
      now: () => now,
      local: true,
      secret: "anniversary-qa",
      mail: async () => {
        throw new Error("No email expected");
      },
      staffKeys: { keeper: "keeper", support: "support", vet: "vet" },
      mediaBase: "http://sandbox/media",
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const host = await app.getUrl();
  await db.tx(async (sql) => {
    for (const u of ["alice", "bob", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [u, u === "guest", now - 200 * DAY],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [u, sha(u), now + DAY],
      );
    }
    await adopt(sql, "alice", "pip", now - 100 * DAY);
  });
  let cookie = "",
    csrf = "";
  async function request(path: string, user = "alice", body?: object) {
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
    const r = await request("/admin/v1/auth/login", "alice", {
      role,
      password: role,
    });
    assert.equal(r.s, 200);
    cookie = r.cookie!.split(";")[0];
    csrf = r.v.csrf;
  }
  const admin = "/admin/v1/pets/pip/",
    list = "/api/v1/pets/pip/anniversaries";
  const save = (birthday: string | null) =>
    request(admin + "birthday", "alice", { birthday });
  await login("support");
  assert.equal((await save("2016-02-29")).s, 403);
  assert.equal((await request(admin + "anniversary-dates")).s, 403);
  await login("keeper");
  assert.deepEqual((await request(admin + "anniversary-dates")).v, {
    today: "2028-02-29",
    birthday: null,
    arrival: null,
  });
  assert.equal((await save("2027-02-29")).s, 422);
  assert.equal((await save("2028-03-01")).s, 422);
  assert.equal(
    (
      await request(admin + "milestones", "alice", {
        kind: "arrival",
        at_ms: Date.parse("2024-02-29T23:59:59Z"),
      })
    ).s,
    200,
  );
  assert.equal((await save("2024-03-01")).s, 422);
  await login("vet");
  assert.deepEqual((await save("2020-02-29")).v, {
    today: "2028-02-29",
    birthday: "2020-02-29",
    arrival: "2024-02-29",
  });
  await Promise.all(
    [0, 1].map(() => db.tx((sql) => dispatchAnniversaries(sql, now))),
  );
  await db.tx((sql) => dispatchNotifications(sql, now));
  assert.equal((await request(list, "guest")).s, 403);
  assert.deepEqual((await request(list, "bob")).v.items, []);
  const cards = (await request(list)).v.items;
  assert.deepEqual(
    cards.map((c: any) => [c.kind, c.years]),
    [
      ["adoption", null],
      ["arrival", 4],
      ["birthday", 8],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(cards),
    /private-|certificate|alice|recorded_by|source_day/,
  );
  for (const card of cards) {
    const path = "/api/v1/me/anniversaries/" + card.id;
    assert.deepEqual((await request(path)).v, card);
    assert.equal((await request(path, "bob")).s, 404);
  }
  const rows = await db.tx((sql) =>
    sql(
      "select n.ref,n.kind,n.pet,n.category,d.channel,d.state from notices n join notification_deliveries d on d.notice_id=n.id where n.kind like 'anniversary.%'",
    ),
  );
  assert.equal(rows.length, 6);
  assert.ok(
    rows.every(
      (r) =>
        r.pet === "pip" &&
        r.category === "relationship" &&
        cards.some(
          (c: any) => c.id === r.ref && "anniversary." + c.kind === r.kind,
        ),
    ),
  );
  assert.equal(
    rows.filter((r) => r.channel === "inbox" && r.state === "delivered").length,
    3,
  );
  assert.equal(
    rows.filter((r) => r.channel === "push" && r.state === "simulated").length,
    3,
  );
  assert.equal((await save(null)).v.birthday, null);
  assert.equal((await request(admin + "anniversary-dates")).v.birthday, null);
});

test("midnight cards reach the inbox immediately; only eligible pushes leave quiet hours at 07:00 UTC", async (t) => {
  const midnight = Date.parse("2028-02-29T00:00:00Z"),
    open = midnight + 7 * 60 * 60 * 1000,
    db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await seed(sql, midnight);
    for (const user of ["active", "released", "closing"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,false,$2)",
        [user, midnight - 110 * DAY],
      );
      await adopt(sql, user, "pip", midnight - 100 * DAY);
    }
    const tick = async (at: number) => {
      await dispatchAnniversaries(sql, at);
      await dispatchNotifications(sql, at);
    };
    const channels = () =>
      sql(
        `select n.user_id,n.ts,d.channel,d.state,d.reason,d.finished_ms
       from notices n join notification_deliveries d on d.notice_id=n.id
       where n.kind='anniversary.adoption' order by n.user_id,d.channel`,
      );
    await tick(midnight);
    await tick(midnight + 1);
    const initial = await channels();
    assert.equal(initial.length, 6);
    assert.equal(
      initial.filter(
        (r) =>
          r.channel === "inbox" &&
          r.state === "delivered" &&
          Number(r.ts) === midnight &&
          Number(r.finished_ms) === midnight,
      ).length,
      3,
    );
    assert.equal(
      initial.filter(
        (r) =>
          r.channel === "push" &&
          r.state === "pending" &&
          r.finished_ms == null,
      ).length,
      3,
    );

    await sql("update adoptions set active=false where user_id='released'");
    await sql(
      "update adoption_periods set ended_ms=$1,end_reason='member' where user_id='released'",
      [midnight + 1000],
    );
    await sql("update users set deletion_ms=$1 where id='closing'", [
      midnight + DAY,
    ]);
    await tick(open - 1);
    const waiting = (await channels()).find(
      (r) => r.user_id === "active" && r.channel === "push",
    );
    assert.equal(waiting?.state, "pending");
    await tick(open);
    await tick(open + 60000);
    const final = await channels();
    assert.equal(final.length, 6);
    const pushes = final.filter((r) => r.channel === "push");
    assert.deepEqual(
      pushes.map((r) => [r.user_id, r.state, r.reason]),
      [
        ["active", "simulated", null],
        ["closing", "suppressed", "deletion_pending"],
        ["released", "suppressed", "expired"],
      ],
    );
    assert.equal(Number(pushes[0].finished_ms), open);
    assert.equal((await sql("select * from anniversary_cards")).length, 3);
  });
});
