import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DAY, nonce, sha, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { aquaticFixture } from "../../tests/aquatic-fixture";
import { syncAquaticFollows } from "../../services/api/aquatic-companion";
import { operations } from "../../packages/contracts/operations";

let now = Date.parse("2027-02-01T15:59:00Z");
const db = await database();
const staffKeys = { keeper: nonce(), operations: nonce() };
const app = await server(
  db,
  {
    local: true,
    secret: nonce(),
    staffKeys,
    now: () => now,
    mediaBase: "http://127.0.0.1/media",
    mail: async () => {},
  },
  ".local/media",
);
const tokens = { visitor: nonce(), member: nonce(), other: nonce() };
try {
  await app.listen(0, "127.0.0.1");
  const api = await app.getUrl();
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
    await aquaticFixture(sql, now);
  });
  async function staff(role: keyof typeof staffKeys) {
    const r = await fetch(api + operations.staffLogin.path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, password: staffKeys[role] }),
    });
    assert.equal(r.status, 200);
    const { csrf } = await r.json();
    return {
      "content-type": "application/json",
      cookie: r.headers.get("set-cookie")!.split(";")[0],
      "x-csrf-token": csrf,
    };
  }
  async function run(stage: string, link = "") {
    await promisify(execFile)(process.argv[2], [], {
      timeout: 30000,
      env: {
        ...tokens,
        GH_CHECK_STAGE: stage,
        GH_CHECK_SHARE: link,
        GH_CHECK_ORIGIN: api,
      },
    });
    console.log("Swift aquatic companion ✓", stage);
  }
  await run("join");
  now += 60000;
  await run("pending");
  const headers = await staff("keeper");
  const desk = await fetch(
    api + operations.fishMealDesk.path.replace("{id}", "private"),
    { headers },
  );
  assert.equal(desk.status, 200);
  const { items } = await desk.json();
  assert.equal(items.length, 1);
  const endpoint =
    api + operations.reviewFishMeal.path.replace("{id}", items[0].id);
  const body = JSON.stringify({
    request_id: uuid(),
    observed_ms: now,
    group_observed: true,
    reviewed: true,
    evidence_ref: "staff-internal-clip",
  });
  assert.equal(
    (
      await fetch(endpoint, {
        headers: await staff("operations"),
        method: "POST",
        body,
      })
    ).status,
    403,
  );
  const accepted = await fetch(endpoint, { headers, method: "POST", body });
  assert.equal(accepted.status, 200, await accepted.text());
  await run("proof");
  const link = await db.tx(async (sql) => {
    assert.equal((await sql("select * from jobs")).length, 0);
    assert.equal((await sql("select * from ledger")).length, 0);
    await sql(
      "update aquatic_tanks set quantity=1,revision=2 where id='second'",
    );
    await sql(
      "update aquatic_tanks set quantity=8,revision=2 where id='private'",
    );
    await sql("update aquatic_groups set quantity=7 where id='original'");
    await sql(
      "insert into aquatic_groups values('next','second',1,null,'original','active')",
    );
    await sql("insert into aquatic_group_links values('original','next')");
    await syncAquaticFollows(sql, now);
    return (
      "/share/" +
      (await sql("select token from aquatic_receipt_links"))[0].token
    );
  });
  await run("split");
  await db.tx(async (sql) => {
    await sql(
      "update aquatic_groups set quantity=0,state='sold' where tank_id='private'",
    );
    await sql(
      "update aquatic_tanks set quantity=0,revision=3 where id='private'",
    );
    await syncAquaticFollows(sql, now + 1);
  });
  now++;
  const open = await fetch(api + "/api/v1/public" + link);
  assert.match(open.headers.get("cache-control")!, /no-store/);
  assert.equal(open.status, 200);
  assert.doesNotMatch(
    await open.text(),
    /staff-internal|device|pond|wetland|private|quantity|buyer|amount_mg|actor/,
  );
  if (process.env.GH_AQUATIC_SITE === "1") {
    const { checkAquaticShare } = await import("./aquatic-share-site");
    await checkAquaticShare(api, link, () => run("end", link));
  } else await run("end", link);
  assert.equal((await fetch(api + "/api/v1/public" + link)).status, 404);
} finally {
  await app.close();
  await db.close();
}
