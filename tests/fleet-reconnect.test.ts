import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { day, nonce, one } from "../services/api/base";
import { database } from "../services/api/db";
import { seed } from "../services/api/welfare";
import { fleetSnapshot } from "../services/api/fleet-data";
import { child } from "../services/worker/gateway";
import {
  fleetKey,
  localFleet,
  receiveFleet,
  refreshFleet,
} from "../services/worker/fleet";
import { Worker } from "../services/worker/worker";

test("simulator journal survives a cloud outage and reconciles the same meal through a new version exactly once", async (t) => {
  const py = ".tools/py312/bin/python",
    root = await mkdtemp(join(tmpdir(), "gh-disconnect-")),
    key = nonce(),
    db = await database();
  t.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const fleet = localFleet(py, root, key);
  const env = {
    fleet,
    now: Date.now,
    local: true,
    secret: nonce(),
    staffKeys: {},
    mediaBase: "",
    mail: async () => {},
  };
  const due = Date.now() - 2100,
    issued = due - 9000,
    slot = "moss-" + day(due) + "-meal";
  const initial = await db.tx(async (sql) => {
    await seed(sql, issued);
    await sql("update slots set due_ms=$1 where id=$2", [due, slot]);
    return fleetSnapshot(sql, "gw-pond", issued);
  });
  const batch = await fleet(initial);
  assert.ok(batch.some((m) => m.online === true));
  await db.tx((sql) => receiveFleet(sql, initial, batch, Date.now()));
  const offline = async () =>
    JSON.parse(
      await child(
        py,
        ["edge/gateway/offline.py"],
        JSON.stringify({ fault: "none", now_ms: due + 1000 }),
        {
          ...process.env,
          GH_SITE_ID: "demo",
          GH_GATEWAY_ID: "gw-pond",
          GH_GATEWAY_KEY: fleetKey(key, "demo", "gw-pond"),
          GH_GATEWAY_JOURNAL: join(root, "fleet-gw-pond.sqlite"),
        },
        6000,
      ),
    );
  for (let n = 0; n < 2; n++)
    assert.deepEqual((await offline()).results, [
      { command_id: slot, status: "served", units: 1 },
    ]);
  await db.tx((sql) =>
    sql("update gateways set version=version+1 where id='gw-pond'"),
  );
  const worker = new Worker(
    db,
    env,
    async () => {
      throw Error("No legacy dispatch allowed");
    },
    async () => ({ kind: "video", media: { landscape: "receipt.mp4" } }),
  );
  // The offline event and the live ACK arrive in one delivery batch.
  await worker.tick();
  await refreshFleet(db, env);
  await worker.tick();
  await db.tx(async (sql) => {
    const job = await one(sql, "select * from jobs where id=$1", [slot]);
    assert.equal(job.state, "served");
    assert.equal(job.cause, "offline-meal");
    assert.equal(Number(job.served_ms), due + 1000);
    assert.equal(
      (await one(sql, "select * from hoppers where pet='moss'")).remaining_g,
      980,
    );
    for (const table of ["hopper_dispenses", "receipts", "ledger"]) {
      const rows = await sql(
        "select * from " +
          table +
          " where job=$1" +
          (table === "ledger" ? " and kind='served'" : ""),
        [slot],
      );
      assert.equal(rows.length, 1, table);
    }
    assert.equal(
      (await one(sql, "select * from device_commands where id=$1", [slot]))
        .result.offline,
      true,
    );
    assert.equal(
      (
        await sql(
          "select 1 from audit where action='offline_meal.served' and target=$1",
          [slot],
        )
      ).length,
      1,
    );
  });
});
