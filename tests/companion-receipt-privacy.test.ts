import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { operations } from "../packages/contracts/operations";
import { day, sha, uuid } from "../services/api/base";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { garden } from "./companion-fixture";

test("anonymous receipt, share links, publication and old MP4 ranges recheck the original serving and media", async (t) => {
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "receipt-privacy-"));
  const now = Date.parse("2026-12-10T18:04:00Z");
  const env = {
    now: () => now,
    secret: uuid(),
    local: true,
    mail: async () => {},
    mediaBase: "",
    staffKeys: { operations: uuid() },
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
  const sql = (q: string, ...params: unknown[]) => db.tx((s) => s(q, params));
  let cookie = "",
    csrf = "";
  const call = async (
    who: string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    status = 200,
  ) => {
    const spec = operations[op];
    const r = await fetch(
      host + spec.path.replace("{id}", id).replace("{token}", id),
      {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          ...(who === "staff"
            ? { cookie, "x-csrf-token": csrf }
            : who
              ? { authorization: "Bearer " + who }
              : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const v = await r.json();
    assert.equal(r.status, status, op + " " + JSON.stringify(v).slice(0, 160));
    if (op === "staffLogin") {
      cookie = r.headers.get("set-cookie")!.split(";")[0];
      csrf = v.csrf;
    }
    if (op === "shared" && r.ok)
      assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    return v;
  };
  const slot = "moss-" + day(now) + "-meal",
    served = now - 5 * 60_000;
  for (const id of ["first", "second", "late"]) {
    await sql(
      "insert into users(id,nickname,adult,guest,created_ms) values($1,$2,true,false,$3)",
      id,
      "private-" + id,
      now - 6 * 60_000,
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
      id,
      sha(id),
      now + 60000,
    );
    await sql(
      "insert into meal_witnesses values($1,$2,$3)",
      slot,
      id,
      served + (id === "late" ? 1 : -500),
    );
  }
  await sql(
    "insert into jobs(id,pet,slot,state,due_ms,created_ms,served_ms) values('meal-job','moss',$1,'served',$2,$2,$2)",
    slot,
    served,
  );
  await sql(
    "insert into ledger values('actual','meal-job','served',1,$1)",
    served,
  );
  await sql(
    "insert into receipts values('ticket','meal-job','video',$1,'[\"GrowingHome\"]')",
    JSON.stringify({
      landscape: "meal-a.mp4",
      portrait: "meal-b.mp4",
      debug: "private.mp4",
    }),
  );
  await sql(
    "insert into meal_execution_provenance values('meal-job','simulator','run',$1)",
    served,
  );
  await sql(
    "insert into receipt_provenance values('ticket','meal-job','simulator','meal-a.mp4',$1)",
    served,
  );
  for (const file of ["meal-a.mp4", "meal-b.mp4"])
    await writeFile(join(dir, file), "fixture bytes");
  const plan = async (who: string) =>
    (await call(who, "watchMeals", "moss")).items.find(
      (x: any) => x.id === slot,
    );
  const post = {
    body: "Together at dinner",
    pet: "moss",
    receipt_id: "ticket",
  };
  const link = await call("first", "share", "", { receipt_id: "ticket" });
  const share = (status = 200) =>
    call("", "shared", link.token, undefined, status);
  const album = async (who = "first") => (await call(who, "receipts")).items;
  const range = async (url: string) => {
    const r = await fetch(url, { headers: { range: "bytes=0-3" } });
    await r.arrayBuffer();
    return r.status;
  };
  const original = await share();
  assert.deepEqual(original, (await album())[0]);
  assert.equal(original.participants, 2);
  assert.deepEqual(original.sponsors, []);
  assert.deepEqual(original.messages, []);
  assert.doesNotMatch(
    JSON.stringify(original),
    /first|second|private|GrowingHome/,
  );
  assert.equal((await plan("first")).participants, 2);
  assert.equal((await plan("late")).receipt_id, null);
  assert.deepEqual(await album("late"), []);
  await call("late", "share", "", { receipt_id: "ticket" }, 404);
  await call("late", "post", "", post, 404);
  await call("staff", "staffLogin", "", {
    role: "operations",
    password: env.staffKeys.operations,
  });
  const late = await call("late", "companionWeek", "moss");
  assert.ok(
    !late.items.some((x: any) => ["witness", "receipt"].includes(x.kind)),
  );
  const stats = await call("staff", "companionMetrics");
  assert.equal(stats.witnesses, 2);
  assert.equal(stats.shared_meals, 1);
  const published = await call("first", "post", "", post);
  const preview = await call("staff", "reviewAttachment", published.id);
  await call("staff", "moderate", published.id, {
    decision: "published",
    preview_key: preview.preview_key,
  });
  const url = (await call("", "publicPost", published.id)).video_url;
  const pending = await call("second", "post", "", post);
  const stale = await call("staff", "reviewAttachment", pending.id);
  for (const file of [url, original.media.landscape, original.media.portrait])
    assert.equal(await range(file), 206);
  for (const [damage, restore] of [
    [
      "update ledger set units=2 where job='meal-job'",
      "update ledger set units=1 where job='meal-job'",
    ],
    [
      "update jobs set state='manual' where id='meal-job'",
      "update jobs set state='served' where id='meal-job'",
    ],
    [
      "update meal_witnesses set joined_ms=" + now + " where user_id='first'",
      "update meal_witnesses set joined_ms=" +
        (served - 500) +
        " where user_id='first'",
    ],
  ]) {
    await sql(damage);
    assert.deepEqual(await album(), []);
    await share(404);
    await call("first", "share", "", { receipt_id: "ticket" }, 404);
    await call("first", "post", "", post, 404);
    assert.equal((await plan("first")).receipt_id, null);
    assert.equal(await range(url), 404);
    await sql(restore);
  }
  for (const [mark, undo] of [
    [
      "update receipts set sponsors='[\"private-other\"]' where id='ticket'",
      "update receipts set sponsors='[]' where id='ticket'",
    ],
    [
      "update jobs set cause='manual-evidence' where id='meal-job'",
      "update jobs set cause=null where id='meal-job'",
    ],
    [
      "insert into manual_proofs values('meal-job','private.mp4',1)",
      "delete from manual_proofs where job='meal-job'",
    ],
  ]) {
    await sql(mark);
    for (const r of [await share(), (await album())[0]]) {
      assert.equal(r.kind, "snapshot");
      assert.match(r.media.image, /poster-moss\.png/);
      assert.doesNotMatch(JSON.stringify(r), /private|\.mp4|meal-a|meal-b/);
    }
    const report = await call("first", "companionWeek", "moss");
    assert.equal(
      report.items.find((x: any) => x.kind === "receipt").media_kind,
      "missing",
    );
    await call("first", "post", "", post, 404);
    await call("", "publicPost", published.id, undefined, 404);
    assert.ok(
      !(await call("", "feed")).items.some((x: any) => x.id === published.id),
    );
    await call("staff", "reviewAttachment", pending.id, undefined, 404);
    await call(
      "staff",
      "moderate",
      pending.id,
      { decision: "published", preview_key: stale.preview_key },
      404,
    );
    assert.equal(await range(url), 404);
    for (const file of [
      stale.video_url,
      original.media.landscape,
      original.media.portrait,
    ])
      assert.equal(await range(file), 403);
    await sql(undo);
  }
  await sql("delete from ledger where job='meal-job'");
  assert.deepEqual(await album(), []);
  await share(404);
  assert.equal((await plan("first")).state, "unknown");
});
test("a second sensor's unresolved safety signal pauses only that room and prevents new witnesses", async (t) => {
  const g = await garden(t);
  const slot = "moss-" + day(g.now) + "-meal";
  const plan = async () =>
    (await g.api("b", "watchMeals", "moss")).items.find(
      (x: any) => x.id === slot,
    );
  await g.api("a", "joinMeal", slot);
  await g.rows(
    "insert into environment_locks values('pond','gw-pond','first',1,false,false,false),('pond','gw-pond','second',2,true,false,false)",
  );
  for (const lock of ["leak", "low_water", "interlock"]) {
    await g.rows(
      "update environment_locks set leak=$1,low_water=$2,interlock=$3 where device_id='second'",
      [lock === "leak", lock === "low_water", lock === "interlock"],
    );
    assert.equal((await plan()).state, "paused");
    assert.equal((await plan()).can_join, false);
    await g.api("b", "joinMeal", slot, {}, 409);
  }
  assert.equal(
    (await g.rows("select 1 from meal_witnesses where slot=$1", [slot])).length,
    1,
  );
  await g.api("b", "joinMeal", "pip-" + day(g.now) + "-meal");
  await g.rows(
    "update environment_locks set interlock=false where device_id='second'",
  );
  assert.equal((await g.api("b", "joinMeal", slot)).participants, 2);
});
