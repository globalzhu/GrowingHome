import { createHash, createPublicKey, verify } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdtemp, writeFile, link, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Store, SQL, Row } from "../api/db";
import { DAY, notice, sha, uuid, type Runtime } from "../api/base";
import { recordFieldExecutions } from "../api/field-execution";
import { child } from "./gateway";

export type FieldReceipts = {
  inbox: string;
  mediaDir: string;
  python: string;
  // A camera key never authenticates a dispensing command, or vice versa.
  gateways: readonly string[];
  cameras: readonly { gateway: string; camera: string; publicKey: string }[];
};
const hash = (v: Buffer) => createHash("sha256").update(v).digest("hex");
const time = z.number().int().nonnegative();
const packet = z.strictObject({
  payload: z.string().regex(/^[a-zA-Z0-9_-]{1,4096}$/),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/),
});
const claims = z.strictObject({
  purpose: z.literal("gh-field-receipt-v1"),
  job: z.string(),
  gateway: z.string(),
  camera: z.string(),
  started_ms: time,
  ended_ms: time,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  public_view_approved: z.literal(true),
});
async function bounded(file: string, max: number) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size < 1 || st.size > max) throw Error("size");
    const bytes = Buffer.alloc(st.size);
    let used = 0;
    while (used < bytes.length) {
      const part = await handle.read(bytes, used, bytes.length - used, used);
      if (!part.bytesRead) throw Error("truncated");
      used += part.bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}
const ready = `from meal_execution_provenance x join jobs j on j.id=x.job and j.state='served'
 join slots s on s.id=j.slot and s.pet=j.pet and s.kind='meal'
 join ledger l on l.job=j.id and l.kind='served' and l.units=1
 join device_commands d on d.id=x.execution_ref and d.source='job' and d.source_id=j.id and d.status='served'
 join pets p on p.id=j.pet join farm_verified_residents v on v.pet=p.id and v.habitat_id=p.habitat and v.verified_ms<=j.served_ms
 join gateways g on g.id=d.gateway_id and g.habitat_id=p.habitat
 left join field_media_attempts a on a.job=j.id
 where x.source='field' and j.served_ms between $1 and $2 and x.recorded_ms<=$2 and l.ts<=$2
 and j.cause is distinct from 'manual-evidence' and p.health='active' and not p.maintenance and not p.stream_paused
 and not exists(select 1 from manual_proofs mp where mp.job=j.id)
 and not exists(select 1 from receipts r where r.job=j.id)`;
async function authorize(sql: SQL, j: Row, camera: string, now: number) {
  return (
    (
      await sql(
        `select j.id ${ready} and j.id=$3 and d.gateway_id=$4 and j.served_ms=$5
 and exists(select 1 from devices cam join streams st on st.device_id=cam.id
 where cam.gateway_id=g.id and cam.habitat_id=p.habitat and cam.id=$6 and cam.type='camera'
 and st.habitat_id=p.habitat and st.source='feeder' and st.enabled)`,
        [now - 3 * DAY, now, j.id, j.gateway, j.served_ms, camera],
      )
    ).length === 1
  );
}
// Pull from a private spool, never from a consumer URL. Verify before decoding,
// decode a private snapshot, then recheck the same execution before publication.
async function publish(db: Store, env: Runtime, cfg: FieldReceipts, j: Row) {
  const raw = await bounded(join(cfg.inbox, sha(j.id) + ".json"), 8192);
  const envelope = packet.parse(JSON.parse(raw.toString("utf8")));
  const bytes = Buffer.from(envelope.payload, "base64url");
  const body = claims.parse(JSON.parse(bytes.toString("utf8")));
  const trusted = cfg.cameras.find(
    (k) => k.gateway === j.gateway && k.camera === body.camera,
  );
  if (
    !trusted ||
    body.job !== j.id ||
    body.gateway !== j.gateway ||
    !cfg.gateways.includes(j.gateway)
  )
    throw Error("binding");
  const key = createPublicKey(trusted.publicKey);
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !verify(null, bytes, key, Buffer.from(envelope.signature, "base64url"))
  )
    throw Error("signature");
  const duration = body.ended_ms - body.started_ms;
  if (
    duration < 3000 ||
    duration > 60000 ||
    body.ended_ms > env.now() ||
    body.started_ms > j.served_ms ||
    body.ended_ms <= j.served_ms
  )
    throw Error("window");
  if (!(await db.tx((sql) => authorize(sql, j, body.camera, env.now()))))
    throw Error("camera");
  const original = await bounded(
    join(cfg.inbox, body.sha256 + ".mp4"),
    64 * 1024 * 1024,
  );
  if (hash(original) !== body.sha256) throw Error("digest");
  const temp = await mkdtemp(join(cfg.mediaDir, ".verified-"));
  try {
    const input = join(temp, "source.mp4"),
      output = join(temp, "clean.mp4");
    await writeFile(input, original, { mode: 0o600, flag: "wx" });
    await child(
      cfg.python,
      ["services/worker/field_video.py", input, output, String(duration)],
      "",
      process.env,
      65000,
    );
    const digest = hash(await bounded(output, 64 * 1024 * 1024)),
      file = "field-" + digest + ".mp4",
      target = join(cfg.mediaDir, file);
    try {
      await link(output, target);
    } catch (e: any) {
      if (
        e.code !== "EEXIST" ||
        hash(await bounded(target, 64 * 1024 * 1024)) !== digest
      )
        throw e;
    }
    await db.tx(async (sql) => {
      const now = env.now();
      if (!(await authorize(sql, j, body.camera, now))) return;
      if (
        (
          await sql(
            "select 1 from field_media_evidence where source_sha256=$1 or output_sha256=$2",
            [body.sha256, digest],
          )
        ).length
      )
        throw Error("replay");
      const receipt = uuid();
      await sql("insert into receipts values($1,$2,'video',$3,'[]')", [
        receipt,
        j.id,
        JSON.stringify({ landscape: file }),
      ]);
      await sql(
        "insert into field_media_evidence values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [
          receipt,
          j.id,
          j.gateway,
          body.camera,
          body.started_ms,
          body.ended_ms,
          body.sha256,
          digest,
          envelope.payload,
          envelope.signature,
          hash(key.export({ type: "spki", format: "der" })),
        ],
      );
      await sql("insert into receipt_provenance values($1,$2,'field',$3,$4)", [
        receipt,
        j.id,
        file,
        now,
      ]);
      await sql("delete from field_media_attempts where job=$1", [j.id]);
      for (const u of await sql(
        `select u.id from users u join meal_witnesses w on w.user_id=u.id where w.slot=$1 and w.joined_ms<=$2 and u.deletion_ms is null and not exists(select 1 from customer_bans b where b.user_id=u.id)`,
        [j.slot, j.served_ms],
      ))
        await notice(sql, u.id, "receipt.ready", receipt, now, j.pet);
    });
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
}
export async function processFieldReceipts(db: Store, env: Runtime) {
  const cfg = env.fieldReceipts;
  if (env.local || !cfg || !env.fleet) return;
  const now = env.now();
  const jobs = await db.tx(async (sql) => {
    await recordFieldExecutions(sql, now, cfg.gateways);
    return sql(
      `select j.id,j.slot,j.pet,j.served_ms::float8,d.gateway_id gateway ${ready}
  and d.gateway_id=any($3::text[]) and (a.job is null or a.retry_ms<=$2) order by a.retry_ms nulls first,j.served_ms,j.id limit 4`,
      [now - 3 * DAY, now, [...cfg.gateways]],
    );
  });
  for (const j of jobs) {
    try {
      await publish(db, env, cfg, j);
    } catch (error: any) {
      const reason =
        error.code === "ENOENT"
          ? "missing"
          : [
                "binding",
                "signature",
                "window",
                "camera",
                "digest",
                "replay",
              ].includes(error.message)
            ? error.message
            : "invalid";
      await db.tx((sql) =>
        sql(
          `insert into field_media_attempts values($1,$2,1,$3)
 on conflict(job) do update set attempts=field_media_attempts.attempts+1,retry_ms=excluded.retry_ms,reason=excluded.reason`,
          [j.id, env.now() + 60000, reason],
        ),
      );
    }
  }
}
