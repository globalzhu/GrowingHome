import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";
import { nonce, sha, uuid } from "../../services/api/base";
import { seed } from "../../services/api/welfare";
import { operations } from "../../packages/contracts/operations";
const db = await database(),
  token = nonce(),
  staffKeys = { support: nonce(), finance: nonce() },
  now = Date.now();
const app = await server(
  db,
  {
    now: () => now,
    secret: nonce(),
    local: true,
    staffKeys,
    mediaBase: "",
    mail: async () => {},
  },
  ".local/media",
);
try {
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  await db.tx(async (sql) => {
    await seed(sql, now);
    await sql(
      "insert into users(id,nickname,guest,created_ms) values('member','test',false,$1)",
      [now],
    );
    await sql(
      "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values('s','member',$1,$2,$3,$3)",
      [sha(token), sha(nonce()), now + 3600000],
    );
    await sql(
      "insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until) select 'meal','member',id,'k','served',200,$1,$1 from slots limit 1",
      [now],
    );
  });
  const run = async (id?: string) =>
    (
      await promisify(execFile)(process.argv[2], [], {
        timeout: 45000,
        env: {
          GH_CHECK_TOKEN: token,
          GH_CHECK_ORIGIN: url,
          ...(id ? { GH_CHECK_TICKET: id } : {}),
        },
      })
    ).stdout.trim();
  const id = await run();
  assert.match(id, /^[\da-f-]{36}$/i);
  async function staff(role: keyof typeof staffKeys) {
    let headers: Record<string, string> = {
      "content-type": "application/json",
    };
    async function api(op: keyof typeof operations, id: string, body: object) {
      const spec = operations[op],
        r = await fetch(url + spec.path.replace("{id}", id), {
          method: spec.method,
          headers,
          body: JSON.stringify(body),
        }),
        v = await r.json();
      assert.equal(r.status, 200, op + " " + v.error?.code);
      if (op === "staffLogin")
        headers = {
          ...headers,
          cookie: r.headers.get("set-cookie")!.split(";")[0],
          "x-csrf-token": v.csrf,
        };
      return v;
    }
    await api("staffLogin", "", { role, password: staffKeys[role] });
    return api;
  }
  const support = await staff("support"),
    finance = await staff("finance");
  await support("claimTicket", id, {});
  const refund = await support("requestRefund", id, {
    request_id: uuid(),
    reason: "Private review",
    amount_minor: 50,
  });
  await finance("reviewRefund", refund.id, {
    decision: "approved",
    note: "Internal note",
  });
  await support("handleTicket", id, {
    request_id: uuid(),
    action: "resolve",
    body: "Checked.",
  });
  const report = await (await fetch(url + operations.transparency.path)).json();
  assert.equal(
    report.refunded,
    1,
    "Partial refunds on served meals count once",
  );
  console.log(await run(id));
} finally {
  await app.close();
  await db.close();
}
