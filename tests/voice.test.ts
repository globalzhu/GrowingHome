import { voiceFlags } from "../services/api/voice";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { server } from "../services/api/server";
import { database } from "../services/api/db";
import { sha, DAY } from "../services/api/base";
import { operations } from "../packages/contracts/operations";
import { VoiceWorker } from "../services/worker/voice";
import { speaker, child } from "../services/worker/gateway";

test("voice moderation, real offline transcription, silent edge dispatch and welfare vetoes", async (t) => {
  const db = await database(),
    dir = await mkdtemp(join(tmpdir(), "gh-voice-"));
  const env = {
    now: Date.now,
    secret: "test",
    staffKeys: {
      operations: "ops-pass",
      support: "support-pass",
      vet: "vet-pass",
    },
    mediaBase: "",
    local: true,
    mail: async () => {},
  };
  const app = await server(db, env, dir);
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(dir, { force: true, recursive: true });
  });
  let bearer = "u1",
    cookie = "",
    csrf = "";
  async function call(
    op: keyof typeof operations,
    body?: Record<string, unknown>,
    id = "",
  ) {
    const s = operations[op],
      res = await fetch(host + s.path.replace("{id}", id), {
        method: s.method,
        headers: {
          authorization: "Bearer " + bearer,
          cookie,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    return {
      status: res.status,
      v: await res.json(),
      cookie: res.headers.get("set-cookie"),
      cache: res.headers.get("cache-control"),
    };
  }
  async function login(role: keyof typeof env.staffKeys) {
    const r = await call("staffLogin", { role, password: env.staffKeys[role] });
    cookie = r.cookie!.split(";")[0];
    csrf = r.v.csrf;
  }
  async function reason(
    op: keyof typeof operations,
    body: Record<string, unknown> | undefined,
    id: string,
    expected: string,
  ) {
    assert.equal((await call(op, body, id)).v.error.code, expected);
  }
  await db.tx(async (sql) => {
    for (const id of ["u1", "u2", "u3", "u4", "u5", "guest"]) {
      await sql(
        "insert into users(id,nickname,guest,created_ms) values($1,$1,$2,$3)",
        [id, id === "guest", Date.now()],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), Date.now() + DAY],
      );
    }
  });
  const pcm = (await readFile("tests/fixtures/good-morning.s16le")).toString(
      "base64",
    ),
    upload = { pcm16le: pcm, language: "en" };
  const py = ".tools/py312/bin/python",
    dispatch = speaker(py, dir + "/edge.sqlite", "test-key"),
    acks: any[] = [];
  const worker = new VoiceWorker(
    db,
    Date.now,
    (pcm, language) =>
      child(
        py,
        ["services/worker/transcribe.py"],
        JSON.stringify({ pcm, language }),
        process.env,
        20000,
      ),
    async (...args) => {
      const ack = await dispatch(...args);
      acks.push(ack);
      return ack;
    },
  );
  const review = (approve: boolean, text = "Good morning. Welcome home.") => ({
    decision: approve ? "approve" : "reject",
    heard: true,
    transcript: text,
  });
  bearer = "guest";
  await reason("submitVoice", upload, "pip", "MEMBER_REQUIRED");
  bearer = "u1";
  await reason("submitVoice", upload, "moss", "CAPABILITY_UNAVAILABLE");
  await reason(
    "submitVoice",
    { ...upload, pcm16le: "////" },
    "pip",
    "INVALID_PCM",
  );
  await reason(
    "submitVoice",
    { ...upload, pcm16le: Buffer.alloc(320002).toString("base64") },
    "pip",
    "INVALID_INPUT",
  );
  const [a, b] = await Promise.all([
    call("submitVoice", upload, "pip"),
    call("submitVoice", upload, "pip"),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 429]);
  const id = (a.status === 200 ? a : b).v.id;
  await login("operations");
  await reason("voiceReview", review(true), id, "NOT_IN_REVIEW");
  await worker.tick();
  assert.equal(acks.length, 0);
  const desk = (await call("voiceDesk")).v.items;
  assert.equal(desk[0].source, "offline-asr");
  assert.match(desk[0].transcript, /\w/);
  const audio = await call("voiceAudio", undefined, id);
  assert.equal(audio.v.pcm16le, pcm);
  assert.match(audio.cache!, /no-store/);
  await login("support");
  await reason("voiceAudio", undefined, id, "FORBIDDEN");
  await login("operations");
  await reason("voiceReview", review(true, ""), id, "TRANSCRIPT_REQUIRED");
  assert.equal((await call("voiceReview", review(true), id)).status, 200);
  await worker.tick();
  await worker.tick();
  assert.equal(acks.length, 1);
  assert.equal(acks[0].frames, Buffer.from(pcm, "base64").length / 2);
  assert.equal(acks[0].volume_percent, 20);
  assert.equal((await call("myVoice")).v.items[0].state, "played");
  assert.equal((await call("voiceAudio", undefined, id)).status, 404);
  bearer = "u2";
  assert.equal((await call("myVoice")).v.items.length, 0);
  async function queued(member: string) {
    bearer = member;
    const r = await call(
      "submitVoice",
      { ...upload, language: "other" },
      "pip",
    );
    assert.equal(r.status, 200);
    await worker.tick();
    return r.v.id;
  }
  const rejected = await queued("u2");
  assert.equal((await call("voiceDesk")).v.items[0].source, "manual-required");
  await call("voiceReview", review(false, ""), rejected);
  await worker.tick();
  assert.equal((await call("notices")).v.items[0].kind, "voice.rejected");
  assert.equal(acks.length, 1);
  const stopped = await queued("u3");
  await call("voiceReview", review(true), stopped);
  await login("vet");
  await call("stop", {}, "pip");
  await call("health", { health: "active" }, "pip");
  await worker.tick();
  assert.equal((await call("myVoice")).v.items[0].cause, "PET_UNAVAILABLE");
  assert.equal(acks.length, 1);
  await login("operations");
  const limited = await queued("u4");
  await call("voiceReview", review(true), limited);
  await login("vet");
  const policy = {
    snacks: 3,
    cooldown_seconds: 2,
    quiet_start: 0,
    quiet_end: 0,
    voice_per_hour: 1,
    voice_volume_percent: 15,
  };
  assert.equal((await call("policy", policy, "pip")).status, 200);
  await worker.tick();
  assert.equal((await call("myVoice")).v.items[0].cause, "VOICE_HOURLY_LIMIT");
  await login("operations");
  const quiet = await queued("u5");
  await call("voiceReview", review(true), quiet);
  await login("vet");
  const h = new Date().getUTCHours();
  await call(
    "policy",
    { ...policy, voice_per_hour: 6, quiet_start: h, quiet_end: (h + 2) % 24 },
    "pip",
  );
  await worker.tick();
  assert.equal((await call("myVoice")).v.items[0].cause, "QUIET_HOURS");
  assert.equal(acks.length, 1);
  await db.tx(async (sql) => {
    assert.equal(
      (
        await sql(
          "select * from voice_notes where pcm is not null or transcript is not null",
        )
      ).length,
      0,
    );
    assert.ok(
      !JSON.stringify(
        await sql("select detail from audit where action='voiceReview'"),
      ).includes("Good morning"),
    );
  });
});

test("moderator sees contact, abuse and missing-transcription signals", () => {
  assert.deepEqual(voiceFlags("电话 １２３ ４５６ ７８９０"), [
    "CONTACT_INFORMATION",
  ]);
  assert.deepEqual(voiceFlags("闭嘴"), ["ABUSIVE_LANGUAGE"]);
  assert.deepEqual(voiceFlags(""), ["TRANSCRIPTION_REQUIRED"]);
  assert.deepEqual(voiceFlags("早上好"), []);
});

test("a backlog of expired notes never dispatches a withdrawn or stale recording", async (t) => {
  const db = await database(),
    now = Date.now();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('pip','orchard','Pip','dog','garden','{}')",
    );
    await sql(
      "insert into users(id,nickname,created_ms,deletion_ms) values('withdrawn','W',0,$1)",
      [now + DAY],
    );
    await sql(
      "insert into users(id,nickname,created_ms) values('reader','R',0)",
    );
    for (let i = 0; i < 70; i++)
      await sql(
        "insert into voice_notes(id,user_id,day,pet,created_ms,language,duration_ms,state,pcm) values($1,'reader',$1,'pip',$2,'en',100,'approved','AAA=')",
        ["expired-" + i, now - 2 * DAY],
      );
    await sql(
      "insert into voice_notes(id,user_id,day,pet,created_ms,language,duration_ms,state,pcm) values('withdrawn','withdrawn','today','pip',$1,'en',100,'approved','AAA=')",
      [now],
    );
  });
  let dispatched = 0;
  const worker = new VoiceWorker(
    db,
    () => now,
    async () => "",
    async () => {
      dispatched++;
      return { status: "played" };
    },
  );
  await worker.tick();
  await worker.tick();
  assert.equal(dispatched, 0);
  await db.tx(async (sql) =>
    assert.equal(
      (
        await sql(
          "select count(*)::int n from voice_notes where state='suppressed' and pcm is null",
        )
      )[0].n,
      71,
    ),
  );
});
