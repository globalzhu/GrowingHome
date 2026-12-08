import test from "node:test";
import assert from "node:assert/strict";
import { DAY, sha, type Runtime } from "../services/api/base";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { operations } from "../packages/contracts/operations";
import { VoiceWorker } from "../services/worker/voice";
import { advance } from "../services/api/play";

test("registered toys and speakers keep their dedicated adapters, enforce capabilities and log only redacted results", async (t) => {
  const db = await database();
  let now = Date.parse("2026-12-11T16:00:00Z");
  const secret = "private-contact-123456";
  const pcm = Buffer.alloc(3200).toString("base64");
  let toyCalls = 0,
    voiceCalls = 0,
    fleetCalls = 0;
  const env: Runtime = {
    local: true,
    now: () => now,
    staffKeys: {},
    secret: "test",
    mail: async () => {},
    mediaBase: "",
    fleet: async () => {
      fleetCalls++;
      return [];
    },
    toy: async (_p, seat, id, mode) => {
      toyCalls++;
      if (toyCalls === 1) throw Error(secret);
      if (mode === "right") return { status: "rejected", cause: secret };
      return { status: "applied", position: 38, private: { seat, id, secret } };
    },
  };
  const worker = new VoiceWorker(
    db,
    env.now,
    async () => secret,
    async (n) => {
      voiceCalls++;
      if (voiceCalls === 1) throw Error(pcm);
      return { status: "played", private: n };
    },
    !!env.fleet,
  );
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.tx(async (sql) => {
    for (const id of [
      "private-member-1",
      "private-member-2",
      "private-member-3",
    ]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,false,$2)",
        [id, now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + 2 * DAY],
      );
    }
  });
  async function call(
    op: keyof typeof operations,
    id: string,
    body?: object,
    status = 200,
    member = "private-member-1",
  ) {
    const r = operations[op],
      res = await fetch(host + r.path.replace("{id}", id), {
        method: r.method,
        headers: {
          authorization: "Bearer " + member,
          "content-type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
    const v = await res.json();
    assert.equal(res.status, status, op + " " + JSON.stringify(v.error));
    return v;
  }
  const commands = () =>
    db.tx((sql) => sql("select * from device_commands order by created_ms,id"));
  const voice = { language: "en", pcm16le: pcm };
  await db.tx((sql) =>
    sql("update devices set capabilities='[]' where type in ('speaker','toy')"),
  );
  assert.equal(
    (await call("playBudget", "pip")).reason,
    "CAPABILITY_UNAVAILABLE",
  );
  assert.equal(
    (await call("queue", "orchard", {}, 409)).error.code,
    "CAPABILITY_UNAVAILABLE",
  );
  assert.equal(
    (await call("submitVoice", "pip", voice, 409)).error.code,
    "CAPABILITY_UNAVAILABLE",
  );
  await db.tx((sql) =>
    sql(
      "update devices set capabilities=jsonb_build_array(type||'.play') where type in ('speaker','toy')",
    ),
  );
  assert.ok((await call("playBudget", "pip")).available);
  const seat = await call("queue", "orchard", {});
  const step = { command_id: secret, mode: "left" };
  assert.equal(
    (await call("command", seat.id, step, 503)).error.code,
    "TOY_UNCONFIRMED",
  );
  const [first] = await commands();
  assert.equal(first.status, "timeout");
  assert.equal(first.ack_ms, null);
  assert.equal(
    (await call("command", seat.id, { ...step, mode: "right" }, 409)).error
      .code,
    "IDEMPOTENCY_CONFLICT",
  );
  now += 100;
  for (let n = 0; n < 2; n++)
    assert.equal((await call("command", seat.id, step)).position, 38);
  assert.equal(toyCalls, 2);
  const rows = await commands();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].device_id, "orchard-toy");
  assert.equal(Number(rows[0].expires_ms), now + 2500);
  now += 1000;
  assert.equal(
    (
      await call(
        "command",
        seat.id,
        { command_id: "second", mode: "right" },
        409,
      )
    ).error.code,
    "DEVICE_VETO",
  );
  await call("command", seat.id, { command_id: "second", mode: "right" }, 409);
  assert.equal(toyCalls, 3);
  await call("queue", "orchard", {}, 200, "private-member-2");
  await db.tx(async (sql) => {
    await sql("delete from devices where type='toy'");
    const [pet] = await sql("select * from pets where id='pip'");
    await advance(sql, pet, now, true);
    assert.equal(
      (await sql("select id from controls where state in ('active','queued')"))
        .length,
      0,
    );
  });
  assert.equal(
    (await call("queueState", "orchard")).end_reason,
    "CAPABILITY_UNAVAILABLE",
  );
  await call("command", seat.id, { command_id: "absent", mode: "pause" }, 409);
  assert.equal(toyCalls, 3);
  const note = await call("submitVoice", "pip", voice);
  await worker.tick();
  await db.tx((sql) =>
    sql("update voice_notes set state='approved' where id=$1", [note.id]),
  );
  await worker.tick();
  assert.equal(
    (await commands()).find((c) => c.source === "voice")?.status,
    "timeout",
  );
  now += 1000;
  await worker.tick();
  await worker.tick();
  assert.equal(voiceCalls, 2);
  assert.equal((await call("myVoice", "")).items[0].state, "played");
  const other = await call(
    "submitVoice",
    "pip",
    voice,
    200,
    "private-member-2",
  );
  await db.tx(async (sql) => {
    await sql("update voice_notes set state='approved' where id=$1", [
      other.id,
    ]);
    await sql("delete from devices where type='speaker'");
  });
  await worker.tick();
  assert.equal(
    (await call("myVoice", "", undefined, 200, "private-member-2")).items[0]
      .cause,
    "CAPABILITY_UNAVAILABLE",
  );
  await call("submitVoice", "pip", voice, 409, "private-member-3");
  assert.equal(voiceCalls, 2);
  const ledger = await commands();
  assert.equal(ledger.length, 3);
  assert.equal(
    ledger.filter(
      (c) =>
        c.capability === "speaker.play" &&
        c.status === "ok" &&
        c.device_id === "orchard-speaker",
    ).length,
    1,
  );
  assert.equal(ledger.filter((c) => c.status === "rejected").length, 1);
  for (const c of ledger) {
    assert.equal(c.gateway_id, "gw-orchard");
    assert.deepEqual(c.result, {});
    assert.notEqual(c.ack_ms, null);
  }
  for (const text of [secret, seat.id, note.id, "private-member", pcm])
    assert.ok(!JSON.stringify(ledger).includes(text));
  assert.equal(fleetCalls, 0);
});
