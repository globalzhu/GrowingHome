import test from "node:test";
import assert from "node:assert/strict";
import { database, type SQL, type Row } from "../services/api/db";
import { day, DAY, one } from "../services/api/base";
import { seed } from "../services/api/welfare";
import { createJob } from "../services/api/orders";
import { recordDispense } from "../services/api/hopper";
import { fleetSnapshot } from "../services/api/fleet-data";
import { packFleet, verifyFleet, receiveFleet } from "../services/worker/fleet";
import { recordFieldExecutions } from "../services/api/field-execution";

const at = Date.parse("2027-04-10T11:00:00Z"),
  start = at - DAY,
  now = at + 3600000;
const gateway = "gw-example",
  device = "scale-example",
  pet = "example",
  key = "local-test-only";
async function fixture(sql: SQL, offline: boolean) {
  // Historical raw gram evidence is intentionally a non-aquatic fixture.
  await seed(sql, at);
  await sql(
    "insert into sites(id,name,region,timezone) values('lab','Fixture','Fixture','UTC')",
  );
  await sql(
    "insert into zones(id,site_id,name,species_group) values('test-zone','lab','Fixture','rabbit')",
  );
  await sql(
    "insert into habitats(id,zone_id,name,kind) values('test-room','test-zone','Fixture','rabbit')",
  );
  await sql(
    "insert into gateways(id,name,habitat_id,site_id) values($1,'Fixture','test-room','lab')",
    [gateway],
  );
  await sql(
    `insert into devices(id,name,habitat_id,gateway_id,type,capabilities) values($1,'Fixture','test-room',$2,'feeder','["feed.dispense"]')`,
    [device, gateway],
  );
  await sql(
    "insert into pets(id,name,habitat,species,zone,policy) values($1,'Fixture','test-room','rabbit','test-zone','{}')",
    [pet],
  );
  await sql(
    "insert into farm_verified_residents values($1,'test-room',$2,'keeper','isolated fixture')",
    [pet, start],
  );
  await sql(
    "insert into farm_batches(id,mode,name,species,source,started_ms,recorded_ms) values('lot','real','Fixture','rabbit','fixture',$1,$1)",
    [start],
  );
  await sql(
    "insert into farm_animals(id,batch_id,tag,pet,source,started_ms,recorded_ms) values('animal','lot','tag',$1,'fixture',$2,$2)",
    [pet, start],
  );
  const id = "example-" + day(at) + "-meal-1100";
  await sql(
    "insert into slots(id,pet,kind,due_ms,day,capacity,grams) values($1,$2,'meal',$3,$4,1,24)",
    [id, pet, at, day(at)],
  );
  const s = await fleetSnapshot(sql, gateway, at - 30000);
  const send = async (ts: number, path: string, body: Row) => {
    const envelope = packFleet(
      {
        topic: "gh/lab/" + gateway + "/" + path,
        version: s.config.version,
        seq: 1,
        ts_ms: ts,
        ...body,
      },
      key,
    );
    assert.equal(verifyFleet(envelope, "tampered", s, ts), null);
    const m = verifyFleet(envelope, key, s, ts);
    assert.ok(m);
    await receiveFleet(sql, s, [m], ts);
  };
  await send(at - 30000, "status", { online: true });
  if (offline) {
    await send(now, device + "/event", {
      kind: "offline_meal",
      command_id: id,
      served_ms: at,
      units: 1,
      grams: 24,
    });
  } else {
    await createJob(
      sql,
      await one(sql, "select * from slots where id=$1", [id]),
      at,
      at - 1000,
      [],
    );
    await sql(
      "insert into device_commands(id,device_id,gateway_id,capability,source,source_id,version,created_ms,expires_ms,status) values($1,$2,$3,'feed.dispense','job',$1,1,$4,$5,'pending')",
      [id, device, gateway, at, at + 15000],
    );
    await send(at + 500, device + "/ack", {
      command_id: id,
      status: "served",
      result: { units: 1, grams: 24 },
    });
    await sql("update jobs set state='served',served_ms=$2 where id=$1", [
      id,
      at,
    ]);
    await sql("insert into ledger values('served-1',$1,'served',1,$2)", [
      id,
      at,
    ]);
    await recordDispense(sql, id, at);
  }
  return id;
}
for (const offline of [false, true])
  test(
    "field provenance requires a verified " +
      (offline
        ? "offline installation and signed reconciliation"
        : "signed live serving") +
      " with matching independent facts",
    async (t) => {
      const db = await database();
      t.after(() => db.close());
      const id = await db.tx((sql) => fixture(sql, offline));
      const project = (sql: SQL) => recordFieldExecutions(sql, now, [gateway]);
      const empty = async (sql: SQL, msg: string) =>
        assert.deepEqual(
          await sql("select * from meal_execution_provenance"),
          [],
          msg,
        );
      await db.tx(async (sql) => {
        for (const trusted of [[], ["other"]])
          await recordFieldExecutions(sql, now, trusted);
        await recordFieldExecutions(sql, at, [gateway]);
        await empty(sql, "untrusted or future evidence");
        const corrupt = [
          "delete from farm_verified_residents",
          "update farm_verified_residents set verified_ms=" + now,
          "update farm_batches set mode='simulation'",
          "update farm_animals set recorded_ms=" + now,
          "update device_commands set status='uncertain'",
          "update device_commands set id='unrelated'",
          "update device_commands set source_id='unrelated'",
          "update device_commands set device_id='pond-feeder'",
          "update device_commands set capability='treat.toss'",
          "update device_commands set result=result||'{\"units\":2}'::jsonb",
          'update device_commands set result=result||\'{"grams":"24"}\'::jsonb',
          "update device_commands set result=result||'{\"grams\":25}'::jsonb",
          "update device_commands set result=result-'grams'",
          "update device_commands set ack_ms=null",
          "update devices set habitat_id='pond' where id='scale-example'",
          "delete from fleet_offsets where topic not like '%/status'",
          "update slots set grams=null where pet='example'",
          "update slots set kind='snack' where pet='example'",
          "update ledger set units=2 where kind='served'",
          "update ledger set ts=ts+1 where kind='served'",
          "delete from hopper_dispenses",
          "update hopper_dispenses set grams=25",
          "insert into manual_proofs select id,'private',served_ms from jobs",
          "insert into meal_preparations select slot,'wet',served_ms,'vet' from jobs",
          "update jobs set cause='manual-evidence'",
          ...(offline
            ? [
                "delete from offline_meal_reports",
                "update offline_meal_plans set grams=23",
                "update offline_meal_plans set expires_ms=" + at,
                "update offline_meal_reports set received_ms=served_ms+1",
                "update jobs set cause=null",
              ]
            : [
                "update device_commands set ack_ms=expires_ms",
                "update device_commands set created_ms=ack_ms+1",
              ]),
        ];
        for (const mutation of corrupt) {
          await sql("savepoint evidence");
          await sql(mutation);
          await project(sql);
          await empty(sql, mutation);
          await sql("rollback to savepoint evidence");
          await sql("release savepoint evidence");
        }
        await sql(
          "insert into meal_execution_provenance values($1,'simulator',$1,$2)",
          [id, at],
        );
        await project(sql);
        assert.equal(
          (await one(sql, "select source from meal_execution_provenance"))
            .source,
          "simulator",
        );
        await sql("delete from meal_execution_provenance");
      });
      await Promise.all([db.tx(project), db.tx(project)]);
      await db.tx(async (sql) => {
        assert.deepEqual(
          await sql(
            "select job,source,execution_ref,recorded_ms::float8 from meal_execution_provenance",
          ),
          [{ job: id, source: "field", execution_ref: id, recorded_ms: now }],
        );
        assert.deepEqual(await sql("select * from receipt_provenance"), []);
      });
    },
  );

test("a camera manifest must cover the accepted command and the exact silent video, never an arbitrary, unsigned or misbound upload", async (t) => {
  const { generateKeyPairSync, sign, createHash } = await import("node:crypto");
  const { mkdtemp, mkdir, rm, readFile, writeFile } =
    await import("node:fs/promises");
  const { join } = await import("node:path"),
    { tmpdir } = await import("node:os");
  const { processFieldReceipts } =
    await import("../services/worker/field-receipts");
  const { child } = await import("../services/worker/gateway");
  const { sha } = await import("../services/api/base");
  const { companionReport } = await import("../services/api/companion-report");
  const root = await mkdtemp(join(tmpdir(), "gh-field-check-")),
    db = await database();
  t.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const mediaDir = join(root, "published"),
    inbox = join(root, "inbox"),
    python = ".tools/py312/bin/python";
  await mkdir(mediaDir);
  await mkdir(inbox);
  const id = await db.tx(async (sql) => {
    const id = await fixture(sql, false);
    await sql(
      "insert into devices(id,name,habitat_id,gateway_id,type,capabilities) values('cam','fixture','test-room',$1,'camera','[]')",
      [gateway],
    );
    await sql(
      "insert into streams values('field-stream','fixture','test-room','cam','feeder',true,true,true,1)",
    );
    await sql(
      "insert into users(id,nickname,guest,created_ms) values('watch','test',false,$1)",
      [start],
    );
    await sql("insert into meal_witnesses values($1,'watch',$2)", [id, at - 1]);
    return id;
  });
  let clock = now;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const env: import("../services/api/base").Runtime = {
    now: () => clock,
    secret: "test",
    local: true,
    mail: async () => {},
    staffKeys: {},
    mediaBase: "",
    fleet: async () => [],
    fieldReceipts: {
      python,
      mediaDir,
      inbox,
      gateways: [gateway],
      cameras: [
        {
          gateway,
          camera: "cam",
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
      ],
    },
  };
  const source = join(root, "test.mp4");
  await child(
    python,
    [
      "-c",
      "import subprocess,sys,imageio_ffmpeg as ff;subprocess.run([ff.get_ffmpeg_exe(),'-loglevel','error','-f','lavfi','-i','testsrc2=size=160x96:rate=12:duration=3','-c:v','libx264','-metadata','title=private-identity',sys.argv[1]],check=True)",
      source,
    ],
    "",
    process.env,
    30000,
  );
  const bytes = await readFile(source),
    digest = createHash("sha256").update(bytes).digest("hex");
  const original = join(inbox, digest + ".mp4");
  const put = async (extra: Row = {}, correct = true) => {
    const raw = Buffer.from(
      JSON.stringify({
        purpose: "gh-field-receipt-v1",
        job: id,
        gateway,
        camera: "cam",
        started_ms: at - 1000,
        ended_ms: at + 2000,
        sha256: digest,
        public_view_approved: true,
        ...extra,
      }),
    );
    const signature = sign(
      null,
      raw,
      correct ? privateKey : generateKeyPairSync("ed25519").privateKey,
    ).toString("base64url");
    await writeFile(
      join(inbox, sha(id) + ".json"),
      JSON.stringify({ payload: raw.toString("base64url"), signature }),
    );
  };
  const count = (table: string) =>
    db.tx(async (sql) => (await sql("select * from " + table)).length);
  async function run() {
    clock += 60001;
    await processFieldReceipts(db, env);
  }
  await put();
  await writeFile(original, bytes);
  await run();
  assert.equal(await count("meal_execution_provenance"), 0);
  env.local = false;
  for (const [extra, signed] of [
    [{}, false],
    [{ job: "other" }, true],
    [{ gateway: "unknown" }, true],
    [{ public_view_approved: false }, true],
    [{ started_ms: at - 5000, ended_ms: at - 2000 }, true],
  ] as const) {
    await put(extra, signed);
    await run();
    assert.equal(await count("receipts"), 0);
  }
  assert.equal(await count("meal_execution_provenance"), 1);
  await put();
  await writeFile(original, "corrupted");
  await run();
  assert.equal(await count("receipts"), 0);
  await writeFile(original, bytes);
  await db.tx((sql) =>
    sql(
      "update streams set enabled=false,is_default=false where id='field-stream'",
    ),
  );
  await run();
  assert.equal(await count("receipts"), 0);
  await db.tx((sql) =>
    sql(
      "update streams set enabled=true,is_default=true where id='field-stream'",
    ),
  );
  await run();
  await run();
  assert.equal(await count("receipts"), 1);
  assert.equal(await count("field_media_evidence"), 1);
  const [r] = await db.tx((sql) => sql("select * from receipt_provenance"));
  assert.equal(r.source, "field");
  const clip = await readFile(join(mediaDir, r.media_ref));
  assert.equal(clip.includes("private-identity"), false);
  assert.equal(
    "field-" + createHash("sha256").update(clip).digest("hex") + ".mp4",
    r.media_ref,
  );
  const stats: any = await db.tx((sql) =>
    companionReport("companionMetrics", {
      sql,
      env,
      now: clock,
      params: {},
      headers: {},
      body: {},
      query: {},
      raw: "",
      ip: "127.0.0.1",
    }),
  );
  assert.equal(stats.real_executions, 1);
  assert.equal(stats.verified_real_receipts, 1);
});
