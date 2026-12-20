import assert from "node:assert/strict";
import test from "node:test";
import { request } from "node:http";
import { database } from "../services/api/db";
import { nonce, uuid, sign } from "../services/api/base";
import { server } from "../services/api/server";
import { unitWater } from "../services/api/unit-live";

test("unit water accepts fresh bound USB samples, preserves latest, and revokes former publishers", async () => {
  const db = await database();
  const secret = nonce(),
    kit = uuid(),
    channel = uuid(),
    host = "petgrowing.com";
  const camera = "GH-005-0001",
    probe = "GH-015-0001",
    now = Date.UTC(2026, 11, 20, 16, 5);
  const env = {
    local: false,
    secret,
    now: () => now,
    staffKeys: {},
    mediaBase: "",
    mail: async () => {},
  };
  const app = await server(db, env, ".", {
    staffOrigin: "https://" + host,
    mobile: true,
  });
  try {
    await db.tx(async (sql) => {
      for (const asset of [camera, probe]) {
        await sql("insert into equipment_assets values($1,$2,$3)", [
          asset,
          asset.slice(0, 6),
          JSON.stringify({
            state: "installed",
            inventory: { in_stock: true, condition: "normal" },
          }),
        ]);
      }
      await sql("insert into gh_unit_kits values($1,1,$2)", [
        kit,
        JSON.stringify({
          phase: "draft",
          parts: [camera, probe].map((asset) => ({ asset, role: "use" })),
        }),
      ]);
      await sql("insert into gh_unit_live values($1,$2,$3,true,1)", [
        kit,
        camera,
        channel,
      ]);
      await sql("insert into gh_unit_live_pages values('razor',$1)", [kit]);
    });
    await app.listen(0, "127.0.0.1");
    const url = await app.getUrl();
    const key = sign(secret, "unit-ingest:" + channel);
    const put = (asset: string, at: number, celsius: number, token = key) =>
      new Promise<number>((resolve, reject) => {
        const r = request(
          url + "/app/v1/camera-ingest/" + channel + "/water",
          {
            method: "PUT",
            headers: {
              Host: host,
              "Content-Type": "application/json",
              Authorization: "Bearer " + token,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode!);
          },
        );
        r.on("error", reject);
        r.end(JSON.stringify({ asset, at, celsius }));
      });
    assert.equal(await put(probe, now, 21, "invalid"), 403);
    assert.equal(await put(camera, now, 21), 403);
    assert.equal(await put(probe, now - 31000, 21), 422);
    assert.equal(await put(probe, now, -127), 422);
    // A new conversion can have exactly the same value for many polls.
    assert.equal(await put(probe, now - 19000, 22.625), 204);
    assert.equal(await put(probe, now - 9600, 22.625), 204);
    assert.deepEqual(await db.tx((sql) => unitWater(sql, kit, now)), [
      { asset: probe, at: now - 9600, celsius: 22.625 },
    ]);
    assert.equal(await put(probe, now, 22.75), 204);
    assert.equal(await put(probe, now - 1000, 20), 204);
    assert.deepEqual(await db.tx((sql) => unitWater(sql, kit, now)), [
      { asset: probe, at: now, celsius: 22.75 },
    ]);
    assert.deepEqual(
      await db.tx((sql) => unitWater(sql, kit, now + 31000)),
      [],
    );
    const [memory] = await db.tx((sql) =>
      sql("select detail from gh_keeper_memory where kit_id=$1", [kit]),
    );
    assert.equal(memory.detail.water_temperature_c, 22.75);
    await db.tx((sql) =>
      sql("update gh_unit_live set channel=$1 where kit_id=$2", [uuid(), kit]),
    );
    assert.equal(await put(probe, now, 22), 403);
    assert.deepEqual(await db.tx((sql) => unitWater(sql, kit, now)), []);
  } finally {
    await app.close();
    await db.close();
  }
});
