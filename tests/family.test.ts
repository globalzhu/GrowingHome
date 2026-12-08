import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { publishDiaries } from "../services/api/family";
import { DAY, day, sha, type Runtime } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { Worker } from "../services/worker/worker";
import { child } from "../services/worker/gateway";
test("adoption periods, private family delivery, actual HLS diary photos, editing and durable per-pet bonds", async (t) => {
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "gh-diaries-"));
  let now = Date.parse("2026-12-10T17:30:00Z"),
    captures = 0;
  const python = ".tools/py312/bin/python",
    env = { ...process.env, GH_MEDIA_DIR: dir };
  t.after(async () => {
    await db.close();
    await rm(dir, { force: true, recursive: true });
  });
  await child(
    python,
    ["services/worker/media.py", "fixtures"],
    "",
    env,
    120000,
  );
  const runtime: Runtime = {
    now: () => now,
    local: true,
    secret: "family-qa",
    mediaBase: "http://example.test/media",
    staffKeys: { keeper: "ka", finance: "fa" },
    mail: async () => {},
    snapshot: async (pet, camera, frame, sticker, at) => {
      captures++;
      return (
        await child(
          python,
          ["services/worker/snapshot.py"],
          JSON.stringify({ pet, camera, frame, sticker, at }),
          env,
          10000,
        )
      ).trim();
    },
  };
  const app = await server(db, runtime, dir);
  await app.listen(0, "127.0.0.1");
  const origin = await app.getUrl();
  t.after(async () => {
    await app.close();
  });
  await db.tx(async (sql) => {
    for (const id of ["alice", "bob", "guest", "reader"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms,settings) values($1,$1,$2,$3,$4)",
        [id, id === "guest", now, JSON.stringify({ anonymous: id === "bob" })],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 7 * DAY],
      );
    }
    await sql(
      "insert into member_cosmetics values('alice','certificate','meadow')",
    );
  });
  let cookie = "",
    csrf = "";
  async function call(
    who: string,
    op: keyof typeof operations,
    id = "pip",
    body?: Record<string, unknown>,
  ) {
    const spec = operations[op],
      url = origin + spec.path.replace("{id}", id);
    const r = await fetch(url, {
      method: spec.method,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + who,
        cookie,
        "x-csrf-token": csrf,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      s: r.status,
      v: await r.json(),
      cookie: r.headers.get("set-cookie"),
    };
  }
  async function login(role: string, password: string) {
    const r = await call("alice", "staffLogin", "", { role, password });
    cookie = r.cookie!.split(";")[0];
    csrf = r.v.csrf;
  }
  const adopt = (who: string) => call(who, "adopt", "pip", { agreement: true });
  assert.equal((await adopt("guest")).s, 403);
  assert.equal(
    (await call("alice", "adopt", "pip", { agreement: false })).s,
    422,
  );
  const alice = await adopt("alice");
  assert.equal(alice.s, 200);
  assert.equal((await call("bob", "shareCertificate", "pip", {})).s, 404);
  const link = (await call("alice", "shareCertificate", "pip", {})).v.path;
  const token = link.split("/").at(-1);
  assert.equal(
    (await call("alice", "shareCertificate", "pip", {})).v.path,
    link,
  );
  const pub = await call("guest", "publicCertificate", token);
  assert.deepEqual(Object.keys(pub.v).sort(), [
    "name",
    "pet",
    "photo",
    "serial",
    "started",
    "style",
  ]);
  assert.equal(pub.v.style, "meadow");
  assert.equal(pub.v.serial.length, 8);
  await call("alice", "revokeCertificate", "pip");
  assert.equal((await call("guest", "publicCertificate", token)).s, 404);
  const replacement = (
    await call("alice", "shareCertificate", "pip", {})
  ).v.path
    .split("/")
    .at(-1);
  assert.notEqual(replacement, token);
  assert.equal(alice.v.started, now);
  assert.equal(alice.v.style, "meadow");
  assert.match(alice.v.photo, /poster-pip\.png/);
  const photo = new URL(alice.v.photo);
  assert.equal(
    (await fetch(origin + photo.pathname + photo.search)).status,
    200,
  );
  assert.equal((await adopt("alice")).v.certificate, alice.v.certificate);
  assert.equal((await adopt("bob")).v.family_count, 2);
  assert.equal((await call("guest", "familyCount")).v.family_count, 2);
  assert.equal((await call("reader", "unadopt")).s, 404);
  await publishDiaries(db, runtime, now);
  assert.equal((await call("guest", "diary")).v.items.length, 0);
  const meal = "pip-" + day(now) + "-meal";
  for (const member of ["alice", "bob"]) {
    const joined = await call(member, "joinMeal", meal, {});
    assert.equal(joined.s, 200);
    assert.ok(joined.v.joined);
  }
  now = Date.parse("2026-12-10T18:01:00Z");
  const worker = new Worker(
    db,
    runtime,
    async () => ({ status: "served", units: 1 }),
    async () => ({ kind: "snapshot", media: { image: "poster-pip.png" } }),
  );
  await worker.tick();
  await worker.tick();
  const diary = (await call("reader", "diary")).v.items[0];
  assert.equal(diary.day, day(now));
  assert.ok(diary.body.length <= 150);
  assert.equal(diary.photos.length, 2);
  assert.equal(captures, 6);
  assert.equal(diary.generated_by, "simulation");
  assert.ok(diary.body_en.includes("Pip"));
  assert.match(diary.body, /1 次投喂/);
  assert.match(diary.body_en, /1 feeding today/);
  assert.doesNotMatch(diary.body + diary.body_en, /alice|bob/i);
  assert.equal((await db.tx((sql) => sql("select 1 from orders"))).length, 0);
  assert.equal(
    (
      await db.tx((sql) =>
        sql("select 1 from jobs where slot=$1 and state='served'", [meal]),
      )
    ).length,
    1,
  );
  for (const id of diary.photos) {
    const data = (await call("reader", "diaryPhoto", id)).v.png_base64;
    assert.equal(Buffer.from(data, "base64").toString("ascii", 1, 4), "PNG");
  }
  const notifications = async (who: string) =>
    (await call(who, "notices")).v.items.filter(
      (x: any) => x.kind === "diary.ready" && x.ref === "pip",
    );
  assert.equal((await notifications("alice")).length, 1);
  assert.equal((await notifications("bob")).length, 1);
  assert.equal((await notifications("reader")).length, 0);
  const read = (date: string) =>
    call("alice", "readDiary", "pip", { day: date });
  const [r1, r2] = await Promise.all([read(day(now)), read(day(now))]);
  assert.equal(r1.s, 200);
  assert.equal(r2.s, 200);
  assert.equal((await read(day(now + DAY))).s, 404);
  const bond = async () =>
    Number(
      (
        await db.tx((sql) =>
          sql("select points from bonds where user_id='alice' and pet='pip'"),
        )
      )[0].points,
    );
  const score = await bond();
  assert.ok(score > 0);
  await login("finance", "fa");
  const edit = { day: day(now), body: "今天在小屋陪我的是 Pip。" };
  assert.equal((await call("alice", "editDiary", "pip", edit)).s, 403);
  await login("keeper", "ka");
  assert.equal((await call("alice", "editDiary", "pip", edit)).s, 200);
  const updated = (await call("reader", "diary")).v.items[0];
  assert.equal(updated.body, edit.body);
  assert.equal(updated.reviewed_by, "keeper");
  assert.equal(updated.body_en, null);
  now += 1000;
  await call("alice", "unadopt");
  assert.equal((await call("alice", "adoptions")).v.items.length, 0);
  assert.equal(await bond(), score);
  const renewed = await adopt("alice");
  assert.notEqual(renewed.v.certificate, alice.v.certificate);
  assert.equal(renewed.v.started, now);
  assert.equal((await notifications("alice")).length, 1);
  await call("alice", "unadopt");
  now += DAY;
  await publishDiaries(db, runtime, now);
  assert.equal((await notifications("alice")).length, 1);
  assert.equal((await notifications("bob")).length, 2);
  await read(day(now - DAY));
  assert.equal(await bond(), score);
  await db.tx(async (sql) => {
    assert.equal(
      (
        await sql(
          "select * from adoption_periods where user_id='alice' and pet='pip' and ended_ms is not null",
        )
      ).length,
      2,
    );
    assert.equal(
      (
        await sql(
          "select count(*)::int n from diary_reads where user_id='alice'",
        )
      )[0].n,
      1,
    );
    assert.equal(
      (
        await sql(
          "select count(*)::int n from bond_events where user_id='alice' and kind='diary'",
        )
      )[0].n,
      1,
    );
  });
  assert.equal((await call("guest", "publicCertificate", replacement)).s, 404);
});
