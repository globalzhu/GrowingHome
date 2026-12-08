import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DAY, day, nonce, sha } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { Worker } from "../../services/worker/worker";

let now = Date.parse("2027-01-04T17:57:00Z");
const db = await database();
const env = {
  local: true,
  secret: nonce(),
  staffKeys: {},
  now: () => now,
  mediaBase: "http://127.0.0.1/media",
  mail: async () => {},
};
const app = await server(db, env, ".local/media");
const slot = "moss-" + day(now) + "-meal";
const tokens = { visitor: nonce(), member: nonce(), other: nonce() };
const seen: string[] = [];
const worker = new Worker(
  db,
  env,
  async (_job, pet) => {
    seen.push(pet.id);
    return { status: "served", units: 1 };
  },
  async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
);
try {
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  await db.tx(async (sql) => {
    for (const [id, token] of Object.entries(tokens)) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [id, id === "visitor", now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$3,$4,$4)",
        [id, sha(token), sha(nonce()), now + DAY],
      );
    }
  });
  const swift = async (stage: string, link = "") => {
    const { stdout } = await promisify(execFile)(process.argv[2], [], {
      timeout: 30000,
      env: {
        ...tokens,
        GH_CHECK_SLOT: slot,
        GH_CHECK_ORIGIN: url,
        GH_CHECK_STAGE: stage,
        GH_CHECK_SHARE: link,
      },
    });
    console.log(stdout.trim());
  };
  await swift("join");
  await db.tx(async (sql) => {
    assert.equal((await sql("select 1 from meal_witnesses")).length, 2);
    assert.equal((await sql("select 1 from jobs")).length, 0);
    await sql("update pets set maintenance=true where id='moss'");
  });
  await swift("paused");
  await db.tx((sql) =>
    sql("update pets set maintenance=false where id='moss'"),
  );
  now += 180000;
  await worker.tick();
  await worker.tick();
  await swift("executed");
  await db.tx(async (sql) => {
    await sql(
      "insert into meal_observations(job,outcome,evidence,actor,observed_ms) select id,'observed','simulated check','keeper',$2 from jobs where slot=$1",
      [slot, now],
    );
  });
  await swift("observed");
  await db.tx((sql) => sql("update meal_observations set outcome='unknown'"));
  await swift("unknown");
  // A link opened again after a privacy change must reauthorize with the public API.
  const link = await db.tx(async (sql) => {
    const [record] = await sql(
      "select l.token,r.job from share_links l join receipts r on r.id=l.receipt where l.user_id='member' limit 1",
    );
    await sql("insert into manual_proofs values($1,'private-test.mp4',$2)", [
      record.job,
      now,
    ]);
    return "/share/" + record.token;
  });
  await swift("illustration", link);
  await db.tx((sql) =>
    sql("delete from meal_witnesses where user_id='member'"),
  );
  await swift("revoked", link);
  assert.deepEqual(seen.sort(), ["clover", "moss", "pip"]);
  await db.tx(async (sql) => {
    for (const table of ["orders", "job_orders", "retail", "payment_events"]) {
      assert.equal((await sql("select 1 from " + table)).length, 0);
    }
    assert.equal(
      (await sql("select 1 from ledger where kind='served'")).length,
      3,
    );
  });
} finally {
  await app.close();
  await db.close();
}
