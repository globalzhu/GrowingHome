import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { garden } from "./companion-fixture";
import { day, uuid } from "../services/api/base";
import { recordClimate } from "../services/api/farm-care";
import { fleetSnapshot, seedFleet } from "../services/api/fleet-data";
import { packFleet, verifyFleet, receiveFleet } from "../services/worker/fleet";

const values = (temperature_c: number) => ({
  temperature_c,
  humidity_percent: 62,
  leak: false,
  interlock: false,
  low_water: false,
});
const minute = 60000;
const query = (at: number, device = "pond-sensor") =>
  "?day=" + day(at) + "&minute_ms=" + at + "&device=" + device;

test("migration preserves only the archived sample, rejects edits, and does not duplicate it after a restart", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const apply = async (file: string) =>
    db.exec(
      await readFile(
        new URL("../services/api/migrations/" + file + ".sql", import.meta.url),
        "utf8",
      ),
    );
  await apply("001_core");
  await apply("068_farm_care");
  await db.exec(`insert into pets(id,name,habitat,species,zone,policy) values('x','X','room','test','garden','{}');
   insert into care_telemetry values('archived','former-gateway','x',5,311234,'{"temperature_c":23.5,"humidity_percent":62}');`);
  await apply("082_telemetry_history");
  await apply("082_telemetry_history");
  const rows = async () =>
    (
      await db.query(
        "select device,gateway,pet,at_ms::float8,readings,origin,recorded_ms from care_telemetry_raw",
      )
    ).rows;
  const expected = [
    {
      device: "archived",
      gateway: "former-gateway",
      pet: "x",
      at_ms: 311234,
      readings: { temperature_c: 23.5, humidity_percent: 62 },
      origin: "minute",
      recorded_ms: null,
    },
  ];
  assert.deepEqual(await rows(), expected);
  for (const mutation of [
    "update care_telemetry_raw set readings='{}'",
    "delete from care_telemetry_raw",
  ])
    await assert.rejects(db.exec(mutation), /cannot be replaced or removed/);
  assert.deepEqual(await rows(), expected);
});

test("minute drill-down is a private, bounded and replay-safe journal, not the full day or another animal's data", async (t) => {
  const g = await garden(t);
  for (const role of ["admin", "vet", "keeper", "finance", "support"])
    await g.staff(role);
  const at = g.now - minute,
    start = at + 2000;
  const batch = (
    await g.api("admin", "createFarmBatch", "", {
      mode: "simulation",
      name: "Trace",
      species: "turtle",
      source: "private",
      started_ms: start,
      request_id: uuid(),
    })
  ).id;
  const animal = (
    await g.api("admin", "createFarmAnimal", batch, {
      source: "private",
      tag: "One",
      pet: "moss",
      started_ms: start,
      request_id: uuid(),
    })
  ).id;
  const other = (
    await g.api("admin", "createFarmAnimal", batch, {
      source: "private",
      tag: "Two",
      started_ms: start,
      request_id: uuid(),
    })
  ).id;
  const read = (who: string, q: string, status = 200, id = animal) =>
    g.api(who, "careHistory", id, {}, status, q);
  await g.db.tx(async (sql) => {
    // Signed, online wire samples at distinct instants in one minute.
    const snapshot = await fleetSnapshot(sql, "gw-pond", at);
    const packets = [1, 2, 3].map((n) => {
      const packet = packFleet(
        {
          topic: "gh/demo/gw-pond/pond-sensor/telemetry",
          seq: n,
          version: snapshot.config.version,
          ts_ms: at + n * 1000,
          online: true,
          readings: values(n),
        },
        "local",
      );
      const verified = verifyFleet(packet, "local", snapshot, g.now);
      assert.ok(verified);
      return verified;
    });
    for (let n = 0; n < 2; n++)
      await receiveFleet(sql, snapshot, packets, g.now);
    // Out-of-order inserts cannot overwrite either the raw or the minute evidence.
    for (let n = 56; n >= 4; n--)
      await recordClimate(
        sql,
        "pond-sensor",
        "gw-pond",
        at + n * 1000,
        values(n),
        g.now,
      );
    await recordClimate(
      sql,
      "pond-sensor",
      "gw-pond",
      at + 56000,
      values(99),
      g.now,
    );
    await recordClimate(
      sql,
      "pond-sensor",
      "gw-pond",
      at + 4000,
      values(98),
      g.now,
    );
    await recordClimate(
      sql,
      "pond-sensor",
      "gw-pond",
      at + 57000,
      values(NaN),
      g.now,
    );
    await recordClimate(
      sql,
      "pond-sensor",
      "gw-pond",
      at + 58000,
      { ...values(12), humidity_percent: 101 },
      g.now,
    );
    await recordClimate(
      sql,
      "pond-feeder",
      "gw-pond",
      at + 59000,
      values(14),
      g.now,
    );
    await recordClimate(
      sql,
      "pond-sensor",
      "gw-meadow",
      at + 59000,
      values(14),
      g.now,
    );
    await recordClimate(
      sql,
      "meadow-sensor",
      "gw-meadow",
      at + 56000,
      values(85),
      g.now,
    );
    await recordClimate(
      sql,
      "pond-sensor",
      "gw-pond",
      g.now + 1000,
      values(88),
      g.now,
    );
  });
  const list = await read("keeper", "");
  assert.equal(list.samples.length, 1);
  assert.deepEqual(list.analyses[0].source_ms, [at + 56000]);
  assert.equal(list.samples[0].readings.temperature_c, 56);
  assert.ok(!("items" in list) && !("raw" in list));
  const q = query(at);
  const first = await read("vet", q);
  assert.equal(first.items.length, 50);
  assert.equal(first.items[0].readings.temperature_c, 56);
  assert.equal(first.items[0].recorded_ms, g.now);
  assert.ok(first.next_cursor);
  assert.doesNotMatch(
    JSON.stringify(first),
    /private|meadow|batch|buyer|pet|samples|meals/,
  );
  const next = await read("vet", q + "&cursor=" + first.next_cursor);
  assert.equal(next.next_cursor, null);
  assert.deepEqual(
    [...first.items, ...next.items].map((r) => r.readings.temperature_c),
    Array.from({ length: 55 }, (_, i) => 56 - i),
  );
  assert.equal(next.items.at(-1).at_ms, start);
  assert.equal(next.items.at(-1).origin, "telemetry");
  assert.equal(next.items.at(-1).recorded_ms, g.now);
  for (const [role, status] of [
    ["finance", 403],
    ["support", 403],
    ["a", 401],
  ] as const)
    await read(role, q, status);
  await read("admin", q, 404, other);
  await read("keeper", query(at, "meadow-sensor"), 404);
  await read("admin", query(g.now), 404);
  for (const invalid of [
    q + "&pet=clover",
    q + "&cursor=0",
    q + "&cursor=" + first.next_cursor + "0",
    query(at, "meadow-sensor") + "&cursor=" + first.next_cursor,
    query(at - 60000),
    query(at + 1),
    query(g.now + minute),
    "?day=" + day(at) + "&device=pond-sensor",
    "?device=pond-sensor&minute_ms=" + at,
    "?day=" + day(at) + "&minute_ms=" + at,
  ])
    await read("keeper", invalid, 422);
  // A later reading in the same minute may not mask or leak through a recorded exit.
  await g.rows(
    "update farm_animals set state='lost',ended_ms=$2,departed_ms=$3 where id=$1",
    [animal, at + 5000, g.now],
  );
  await read("vet", q, 404);
  await read("keeper", "", 404);
  assert.equal((await read("admin", "")).samples[0].at_ms, at + 5000);
  const atExit = await read("admin", q);
  assert.deepEqual(
    atExit.items.map((r: { at_ms: number }) => r.at_ms),
    [at + 5000, at + 4000, at + 3000, at + 2000],
  );
});

test("field readings are visible only for a matching attested occupant after the verified instant", async (t) => {
  const g = await garden(t);
  await g.staff("admin");
  const id = uuid(),
    at = g.now - minute;
  await g.db.tx(async (sql) => {
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('field','field-room','Field','turtle','garden','{}')",
    );
    await seedFleet(sql);
    await sql(
      "insert into farm_verified_residents values('field','field-room',$1,'tester','isolated')",
      [at + 2000],
    );
    await sql(
      "insert into farm_batches(id,mode,name,species,source,started_ms,recorded_ms) values('case','real','Case','turtle','fixture',$1,$1)",
      [at],
    );
    await sql(
      "insert into farm_animals(id,batch_id,tag,pet,source,started_ms,recorded_ms) values($1,'case','Case','field','fixture',$2,$2)",
      [id, at],
    );
    await recordClimate(
      sql,
      "field-room-sensor",
      "gw-field-room",
      at + 2500,
      values(99),
      g.now,
    );
    await sql(
      "insert into habitats(id,zone_id,name,kind) values('other-room','garden','Empty','turtle')",
    );
    await sql(
      "update farm_verified_residents set habitat_id='other-room' where pet='field'",
    );
    await recordClimate(
      sql,
      "field-room-sensor",
      "gw-field-room",
      at + 2600,
      values(98),
      g.now,
      true,
    );
    await sql(
      "update farm_verified_residents set habitat_id='field-room' where pet='field'",
    );
    for (const delta of [1000, 2000, 3000])
      await recordClimate(
        sql,
        "field-room-sensor",
        "gw-field-room",
        at + delta,
        values(delta / 1000),
        g.now,
        true,
      );
    assert.deepEqual(
      await sql(
        "select at_ms::float8,trusted_field from care_telemetry_raw where pet='field' order by at_ms",
      ),
      [
        { at_ms: at + 2000, trusted_field: true },
        { at_ms: at + 3000, trusted_field: true },
      ],
    );
    assert.deepEqual(
      await sql(
        "select at_ms::float8,trusted_field from care_telemetry where pet='field'",
      ),
      [{ at_ms: at + 3000, trusted_field: true }],
    );
  });
  const read = (status: number) =>
    g.api(
      "admin",
      "careHistory",
      id,
      {},
      status,
      query(at, "field-room-sensor"),
    );
  await read(404);
  g.env.local = false;
  const today = await read(200);
  const token = async () =>
    (await g.api("admin", "farmingDesk", "", {}, 200, "?mode=real")).pets
      .find((p: any) => p.id === "field")
      .devices.find((d: any) => d.id === "field-room-sensor").observation_token;
  assert.equal(await token(), null);
  g.env.fieldReceipts = {
    inbox: "",
    mediaDir: "",
    python: "",
    gateways: ["gw-field-room"],
    cameras: [],
  };
  const signed = await token();
  assert.ok(signed);
  const sample = {
    kind: "observation",
    source: "sensor record",
    note: "fixture",
    at_ms: g.now,
    device_id: "field-room-sensor",
  };
  await g.api(
    "admin",
    "recordFarmGrowth",
    id,
    { ...sample, request_id: uuid() },
    409,
  );
  await g.api("admin", "recordFarmGrowth", id, {
    ...sample,
    request_id: uuid(),
    observation_token: signed,
  });
  const [saved] = await g.rows(
    "select readings,observed_ms::float8 from farm_events where animal_id=$1",
    [id],
  );
  assert.deepEqual(saved.readings, values(3));
  assert.equal(saved.observed_ms, at + 3000);
  g.env.fieldReceipts.gateways = [];
  await g.api(
    "admin",
    "recordFarmGrowth",
    id,
    { ...sample, request_id: uuid(), observation_token: signed },
    409,
  );
  assert.deepEqual(
    today.items.map((r: { at_ms: number }) => r.at_ms),
    [at + 3000, at + 2000],
  );
  await g.rows("update pets set habitat='moved' where id='field'");
  await read(404);
});
