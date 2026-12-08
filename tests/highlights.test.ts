import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { nonce, uuid } from "../services/api/base";
import {
  HighlightWorker,
  collectHighlights,
} from "../services/worker/highlights";

test("highlights require a reviewed source, scoped preview and live publication", async (t) => {
  let now = Date.parse("2026-12-07T14:00Z");
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "gh-highlight-"));
  const env = {
    now: () => now,
    staffKeys: { keeper: nonce(), operations: nonce() },
    local: true,
    mediaBase: "",
    secret: nonce(),
    mail: async () => {},
  };
  const app = await server(db, env, dir);
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  env.mediaBase = host + "/media";
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const feed = "/api/v1/highlights",
    desk = "/admin/v1/highlights";
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(host + path, { headers });
  const post = (
    path: string,
    body: object,
    headers: Record<string, string> = {},
  ) =>
    fetch(host + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { ...headers, "content-type": "application/json" },
    });
  const login = async (role: keyof typeof env.staffKeys) => {
    const r = await post("/admin/v1/auth/login", {
      role,
      password: env.staffKeys[role],
    });
    return {
      cookie: r.headers.get("set-cookie")!.split(";")[0],
      "x-csrf-token": (await r.json()).csrf,
    };
  };
  const ops = await login("operations"),
    other = await login("operations"),
    keeper = await login("keeper");
  assert.equal((await get(desk)).status, 401);
  assert.equal((await get(desk, keeper)).status, 403);
  await db.tx(async (sql) => {
    await sql(
      "insert into users(id,nickname,created_ms,guest) values('member','private nickname',$1,false)",
      [now],
    );
    await sql(
      "insert into jobs(id,pet,slot,state,created_ms,due_ms,served_ms) values('meal','pip','pip-2026-12-07-meal','served',$1,$1,$1)",
      [now],
    );
    await sql("insert into ledger values('verified','meal','served',1,$1)", [
      now,
    ]);
    await sql(
      "insert into meal_witnesses values('pip-2026-12-07-meal','member',$1)",
      [now - 1],
    );
    await sql(
      `insert into receipts values('r','meal','video','{"landscape":"meal-landscape.mp4"}','["GrowingHome"]')`,
    );
    await sql(
      `insert into contributions(id,owner_id,pet,channel,body,state,ts,receipt_id) values
      ('private','member','pip','family','secret','published',$1,'r'),('post','member','pip','post','draft','pending',$1,'r')`,
      [now],
    );
    await sql(
      "insert into controls(id,user_id,pet,state,created_ms) values('seat','member','pip','ended',$1)",
      [now],
    );
    for (const x of ["one", "two"])
      await sql(
        "insert into toy_commands(id,session_id,pet,mode,ts,ack) values($1,'seat','pip','demo',$2,'{}')",
        [x, now],
      );
    await collectHighlights(sql, now);
    assert.deepEqual(
      (await sql("select kind from highlight_clips order by kind")).map(
        (x) => x.kind,
      ),
      ["meal", "play"],
    );
    await sql("update contributions set state='published' where id='post'");
  });
  const worker = new HighlightWorker(db, env.now, {
    scan: async () => [
      { pet: "pip", kind: "activity", digest: "demo", score: 0.7 },
    ],
    render: async (row) => {
      if (row.kind === "receipt")
        assert.equal(row.receipt_file, "meal-landscape.mp4");
      else assert.equal(row.receipt_file, null);
      const root = join(dir, "highlights", row.id);
      await mkdir(root, { recursive: true });
      for (const file of ["poster.png", "main.mp4", "low.mp4"])
        await writeFile(join(root, file), "dummy-bytes-for-byte-range-test");
    },
  });
  for (let i = 0; i < 6; i++) await worker.tick();
  const rows = (await (await get(desk, ops)).json()).items;
  assert.equal(rows.length, 4);
  const receipt = rows.find((x: any) => x.kind === "receipt"),
    path = desk + "/" + receipt.id;
  const stale = host + "/media/highlights/" + receipt.id + "/main.mp4";
  assert.equal((await fetch(stale)).status, 404);
  assert.equal((await (await get(feed)).json()).items.length, 0);
  const preview = async () => await (await get(path + "/preview", ops)).json();
  const first = await preview();
  assert.equal((await get(first.video_url)).status, 404);
  assert.equal((await get(first.video_url, keeper)).status, 404);
  assert.equal((await get(first.video_url, ops)).status, 200);
  const publish = (key: string, h = ops, title = "午后的点心") =>
    post(
      path + "/review",
      { decision: "published", title, preview_key: key },
      h,
    );
  assert.equal((await publish(first.preview_key, other)).status, 409);
  assert.equal(
    (await publish(first.preview_key, { ...ops, "x-csrf-token": "invalid" }))
      .status,
    403,
  );
  assert.equal(
    (await publish(first.preview_key, ops, "visit example.com")).status,
    422,
  );
  now += 600001;
  assert.equal((await publish(first.preview_key)).status, 409);
  const key = (await preview()).preview_key;
  assert.equal((await publish(key)).status, 200);
  assert.equal((await publish(key)).status, 409);
  assert.equal((await get(first.video_url, ops)).status, 404);
  const f = await get(feed + "?pet=pip");
  assert.match(f.headers.get("cache-control")!, /no-store/);
  const page = await f.json();
  assert.equal(page.items.length, 1);
  assert.doesNotMatch(
    JSON.stringify(page),
    /private nickname|draft|meal-landscape|member/,
  );
  const clip = page.items[0];
  assert.equal(clip.duration_ms, 24000);
  const urls = [clip.poster, clip.video_url, clip.low_url];
  const range = async (url: string) =>
    fetch(url, { headers: { Range: "bytes=0-5" } });
  for (const url of urls) {
    const r = await range(url);
    assert.equal(r.status, 206);
    assert.match(r.headers.get("cache-control")!, /no-store/);
  }
  await db.tx((sql) =>
    sql("update users set deletion_ms=$1 where id='member'", [now]),
  );
  for (const url of urls) assert.equal((await range(url)).status, 404);
  assert.equal((await (await get(feed)).json()).items.length, 0);
  await db.tx((sql) =>
    sql("update users set deletion_ms=null where id='member'"),
  );
  assert.equal((await range(stale)).status, 206);
  await db.tx((sql) =>
    sql(
      "update contributions set state='removed',receipt_id=null where id='post'",
    ),
  );
  for (const url of urls) assert.equal((await range(url)).status, 404);
  const audit = await db.tx((sql) =>
    sql("select detail from audit where action='reviewHighlight'"),
  );
  assert.equal(audit.length, 1);
  assert.ok(!JSON.stringify(audit).includes(key));
  const bad = rows.find((x: any) => x.kind === "play");
  const reject = () =>
    post(desk + "/" + bad.id + "/review", { decision: "rejected" }, ops);
  assert.equal((await reject()).status, 200);
  assert.equal((await reject()).status, 409);
  await db.tx(async (sql) => {
    for (let i = 0; i < 17; i++)
      await sql(
        "insert into highlight_clips(id,pet,source,kind,captured_ms,score,state,title,published_ms) values($1,'moss',$2,'stretch',$3,0.5,'published','sun',$3)",
        [uuid(), "page-" + i, now],
      );
  });
  const a = await (await get(feed + "?pet=moss")).json(),
    b = await (
      await get(feed + "?pet=moss&cursor=" + encodeURIComponent(a.next_cursor))
    ).json();
  assert.equal(a.items.length, 12);
  assert.equal(b.next_cursor, null);
  assert.equal(new Set([...a.items, ...b.items].map((x) => x.id)).size, 17);
  assert.equal((await get(feed + "?cursor=bad")).status, 422);
  assert.equal((await get(feed + "?pet=pip&pet=moss")).status, 422);
  assert.equal(
    (
      await post(
        desk + "/" + a.items[0].id + "/review",
        { decision: "withdrawn" },
        ops,
      )
    ).status,
    200,
  );
});

test("a failed encoder backs off, has a bounded retry queue and never auto-publishes", async (t) => {
  let now = Date.now(),
    calls = 0;
  const db = await database();
  t.after(() => db.close());
  await db.tx((sql) =>
    sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('pip','garden','Pip','dog','garden','{}')",
    ),
  );
  const worker = new HighlightWorker(db, () => now, {
    scan: async () => [
      { kind: "stretch", pet: "pip", digest: "one", score: 0.6 },
    ],
    render: async () => {
      calls++;
      throw Error("encoding failed");
    },
  });
  for (let i = 0; i < 6; i++) {
    await Promise.all([worker.tick(), worker.tick()]);
    now += 20000;
  }
  assert.equal(calls, 3);
  assert.deepEqual(
    await db.tx((sql) => sql("select state,attempts from highlight_clips")),
    [{ state: "failed", attempts: 3 }],
  );
});
