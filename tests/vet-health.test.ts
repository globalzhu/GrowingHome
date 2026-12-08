import { historicalMeal } from "./historical-meal";
import test from "node:test";
import assert from "node:assert/strict";
import { operations } from "../packages/contracts/operations";
import { DAY, day, sha, uuid, type Runtime } from "../services/api/base";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { latestWeight, publicHealth } from "../services/api/vet-health";

test("veterinary chart, member weigh-ins and private welfare decisions", async (t) => {
  let now = Date.parse("2026-12-10T17:50:00Z");
  const db = await database();
  const env: Runtime = {
    now: () => now,
    local: true,
    secret: "health-test",
    staffKeys: {
      vet: "med",
      keeper: "care",
      admin: "control",
      operations: "ops",
      support: "support",
      finance: "finance",
    },
    mediaBase: "http://local.invalid/media",
    mail: async () => {},
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const member = "member",
    guest = "visitor";
  await db.tx(async (sql) => {
    for (const id of [member, guest]) {
      await sql(
        "insert into users(id,nickname,adult,guest,created_ms) values($1,$1,true,$2,$3)",
        [id, id === guest, now],
      );
      await sql(
        "insert into sessions(id,user_id,access_hash,refresh_hash,access_until,refresh_until) values($1,$1,$2,$2,$3,$3)",
        [id, sha(id), now + DAY],
      );
    }
  });
  type Session = { cookie: string; csrf: string };
  async function call(
    who: Session | string,
    op: keyof typeof operations,
    id = "",
    body?: object,
    query = "",
  ) {
    const spec = operations[op];
    const response = await fetch(
      host + spec.path.replace("{id}", encodeURIComponent(id)) + query,
      {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          "idempotency-key": uuid(),
          ...(typeof who === "string"
            ? { authorization: "Bearer " + who }
            : { cookie: who.cookie, "x-csrf-token": who.csrf }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    return {
      s: response.status,
      v: await response.json(),
      headers: response.headers,
    };
  }
  async function yes(...args: Parameters<typeof call>) {
    const r = await call(...args);
    assert.equal(r.s, 200, args[1] + " " + JSON.stringify(r.v));
    return r.v;
  }
  async function login(role: string) {
    const r = await call("", "staffLogin", "", {
      role,
      password: env.staffKeys[role],
    });
    assert.equal(r.s, 200);
    return {
      cookie: r.headers.get("set-cookie")!.split(";")[0],
      csrf: r.v.csrf as string,
    };
  }
  const [vet, admin, keeper, ops, support, finance] = await Promise.all(
    ["vet", "admin", "keeper", "operations", "support", "finance"].map(login),
  );
  const note = "Internal case • chart@example.test • 10 Private Street",
    reason = "Sensitive internal correction";
  const create = (
    kind: string,
    grams?: number,
    public_summary: string | null = null,
  ) => ({ request_id: uuid(), kind, grams, at_ms: now, note, public_summary });
  const revise = (r: any, changes: object = {}) => ({
    ...create(r.kind, r.grams ?? undefined, r.public_summary),
    at_ms: r.at_ms,
    record_id: r.id,
    version: r.version,
    reason,
    ...changes,
  });
  const retract = (r: any) => ({
    version: r.version,
    reason,
    request_id: uuid(),
  });
  const profile = async (pet = "pip") =>
    (await yes("", "pet", pet)).health_records;
  const latest = (pet = "pip") => db.tx((sql) => latestWeight(sql, pet, now));
  const report = (pet = "pip") =>
    yes(member, "monthlyReport", pet, undefined, "?month=2026-12");
  const story = async (pet = "pip") =>
    (await yes(member, "timeline", pet)).items.filter(
      (x: any) => x.kind === "weigh_in",
    );
  const ask = (pet = "pip", who = member) =>
    yes(who, "ask", pet, {
      question: "How much does it weigh?",
      language: "en",
    });
  const internal = async (pet = "pip") =>
    (await yes(vet, "vetRecords", pet)).items;
  const policies = async (pet = "pip") =>
    (await yes(vet, "welfareDesk")).items.find((r: any) => r.id === pet);
  await t.test(
    "only clinicians and admins can inspect a chart and public copy cannot contain arbitrary text",
    async () => {
      const payload = create("vaccine", undefined, "completed");
      assert.equal((await call(member, "vetRecords", "pip")).s, 401);
      assert.equal(
        (await call({ ...vet, csrf: "" }, "saveVetRecord", "pip", payload)).s,
        403,
      );
      for (const role of [keeper, ops, support, finance]) {
        assert.equal((await call(role, "vetRecords", "pip")).s, 403);
        assert.equal(
          (await call(role, "saveVetRecord", "pip", payload)).s,
          403,
        );
      }
      for (const bad of [
        { at_ms: now + 1 },
        { kind: "weight" },
        { grams: 111 },
        { note: "  " },
        { note: "bad\0value" },
        { note: "x".repeat(1501) },
        { public_summary: "123 West St" },
        { public_summary: "wechat: abc" },
        { public_summary: "测试邮箱＠example.com" },
        { public_summary: "41.878, -87.629" },
        { public_summary: "visit completed\u200b" },
        { version: 1 },
        { public: true },
      ]) {
        assert.equal(
          (await call(vet, "saveVetRecord", "pip", { ...payload, ...bad })).s,
          422,
          JSON.stringify(bad),
        );
      }
      for (const grams of [0, 1.2, 1000001]) {
        assert.equal(
          (await call(vet, "saveVetRecord", "pip", create("weight", grams))).s,
          422,
        );
      }
      const [r, s] = await Promise.all([
        yes(vet, "saveVetRecord", "pip", payload),
        yes(vet, "saveVetRecord", "pip", payload),
      ]);
      assert.deepEqual(r, s);
      assert.equal(r.visibility, "public");
      assert.equal(r.note, note);
      assert.equal((await call(keeper, "vetHistory", r.id)).s, 403);
      assert.equal(
        (await call(keeper, "withdrawVetRecord", r.id, retract(r))).s,
        403,
      );
      assert.equal((await call(admin, "saveVetRecord", "pip", payload)).s, 409);
      assert.equal(
        (
          await call(vet, "saveVetRecord", "pip", {
            ...payload,
            note: "changed",
          })
        ).s,
        409,
      );
      assert.equal(
        (await call(vet, "saveVetRecord", "moss", revise(r))).s,
        404,
      );
      assert.equal(
        (await call(vet, "saveVetRecord", "pip", revise(r, { kind: "visit" })))
          .s,
        409,
      );
      for (const kind of ["deworming", "visit", "medication"]) {
        await yes(admin, "saveVetRecord", "pip", create(kind));
      }
      assert.equal((await internal()).length, 4);
      assert.deepEqual(await profile(), [
        {
          kind: "vaccine",
          day: day(now),
          grams: null,
          public_summary: "completed",
        },
      ]);
      assert.deepEqual(await profile("moss"), []);
      assert.deepEqual(
        await db.tx((sql) => publicHealth(sql, "pip", now - 1)),
        [],
      );
      const race = await Promise.all([
        call(vet, "saveVetRecord", "pip", revise(r, { public_summary: null })),
        call(
          admin,
          "saveVetRecord",
          "pip",
          revise(r, { public_summary: null }),
        ),
      ]);
      assert.deepEqual(race.map((x) => x.s).sort(), [200, 409]);
      const current = race.find((x) => x.s === 200)!.v;
      assert.equal(current.version, 2);
      assert.deepEqual(await profile(), []);
      assert.equal(
        (await call(vet, "withdrawVetRecord", r.id, retract(r))).s,
        409,
      );
      const body = retract(current);
      const withdrawn = await yes(admin, "withdrawVetRecord", r.id, body);
      assert.deepEqual(
        await yes(admin, "withdrawVetRecord", r.id, body),
        withdrawn,
      );
      assert.equal(
        (await call(vet, "saveVetRecord", "pip", revise(withdrawn))).s,
        409,
      );
      const history = (await yes(admin, "vetHistory", r.id)).items;
      assert.deepEqual(
        history.map((x: any) => x.version),
        [3, 2, 1],
      );
      assert.equal(history[0].state, "withdrawn");
      assert.equal(history[2].public_summary, "completed");
      const audit = await db.tx((sql) =>
        sql(
          "select * from audit where action in ('vetRecords','saveVetRecord','vetHistory','withdrawVetRecord')",
        ),
      );
      assert.equal(new Set(audit.map((r) => r.action)).size, 4);
      assert.doesNotMatch(
        JSON.stringify(audit),
        /Sensitive|Internal case|Private Street|@example/,
      );
    },
  );
  await t.test(
    "scheduled checkups remain member-only until explicit publication, corrections replace every read path",
    async () => {
      const task = await yes(vet, "scheduleCare", "", {
        pet: "pip",
        kind: "checkup",
        day: day(now),
      });
      await yes(keeper, "startCare", task.id, {});
      const done = await yes(keeper, "finishCare", task.id, { grams: 4401 });
      const original = (await internal()).find(
        (r: any) => r.id === done.milestone_id,
      );
      assert.equal(original.source, "checkup");
      assert.equal(original.visibility, "members");
      assert.equal(original.recorded_by, "keeper");
      assert.equal(original.public_summary, null);
      assert.deepEqual(await profile(), []);
      assert.equal((await story())[0].grams, 4401);
      assert.equal((await report()).measurements, 1);
      assert.equal((await ask()).sources[0].detail, "4401 g");
      assert.equal((await ask("pip", guest)).status, "refused");
      assert.equal(
        (await call(vet, "saveVetRecord", "pip", create("weight", 4401))).s,
        409,
      );
      const publicVersion = await yes(
        vet,
        "saveVetRecord",
        "pip",
        revise(original, { grams: 4501, public_summary: "recorded" }),
      );
      assert.equal((await profile())[0].grams, 4501);
      assert.equal((await report()).first_weight.grams, 4501);
      assert.deepEqual(
        (await story()).map((x: any) => x.grams),
        [4501],
      );
      assert.equal((await ask()).sources[0].detail, "4501 g");
      const privateVersion = await yes(
        vet,
        "saveVetRecord",
        "pip",
        revise(publicVersion, { grams: 4601, public_summary: null }),
      );
      assert.deepEqual(await latest(), { grams: 4601, at_ms: now });
      assert.deepEqual(await profile(), []);
      assert.deepEqual(await story(), []);
      assert.equal((await report()).measurements, 0);
      assert.equal((await ask()).status, "limited");
      const keeperView = await yes(keeper, "careSchedule", "pip");
      assert.equal(
        keeperView.items.find((r: any) => r.id === task.id).grams,
        null,
      );
      assert.doesNotMatch(
        JSON.stringify(keeperView),
        /4601|Sensitive|Internal case/,
      );
      assert.equal(
        (await yes(vet, "vetHistory", original.id)).items.at(-1).grams,
        4401,
      );
      await yes(vet, "withdrawVetRecord", original.id, retract(privateVersion));
      assert.equal(await latest(), null);
    },
  );
  await t.test(
    "private weights affect welfare immediately and withdrawal reverts to the last valid reading",
    async () => {
      const base = await policies();
      await yes(vet, "saveWelfare", "pip", {
        version: base.version,
        policy: { ...base.policy, weight_min_g: 4000, weight_max_g: 5000 },
      });
      const at = ++now;
      const initial = await yes(keeper, "recordMilestone", "pip", {
        kind: "weigh_in",
        at_ms: at,
        grams: 4500,
      });
      const old = (await internal()).find((r: any) => r.id === initial.id);
      assert.equal(old.source, "milestone");
      assert.equal(old.visibility, "members");
      assert.equal((await policies()).weight_alert, false);
      const reserve = async (kind: string, paid = true) =>
        (
          await historicalMeal(
            db,
            member,
            "pip-" + day(now) + "-" + kind,
            ++now,
            paid,
          )
        ).id;
      assert.equal(
        (
          await call(member, "createOrder", "", {
            slot_id: "pip-" + day(now) + "-snack",
          })
        ).s,
        410,
      );
      const first = await reserve("snack"),
        second = await reserve("snack"),
        hold = await reserve("snack", false),
        meal = await reserve("meal");
      now++;
      const hidden = await yes(
        vet,
        "saveVetRecord",
        "pip",
        create("weight", 5111),
      );
      assert.equal((await policies()).weight_g, 5111);
      assert.equal((await policies()).weight_alert, true);
      assert.equal((await policies()).usage.limit, 1);
      assert.equal((await yes(member, "order", first)).state, "paid");
      assert.equal((await yes(member, "order", second)).refund_state, "full");
      assert.equal((await yes(member, "order", hold)).state, "cancelled");
      assert.equal((await yes(member, "order", meal)).state, "paid");
      assert.equal((await latest())?.grams, 5111);
      assert.equal(
        (
          await call(keeper, "recordMilestone", "pip", {
            kind: "weigh_in",
            at_ms: now,
            grams: 4111,
          })
        ).s,
        409,
      );
      assert.equal((await report()).measurements, 1);
      assert.equal((await ask()).sources[0].detail, "4500 g");
      assert.doesNotMatch(
        JSON.stringify(await yes("", "pet", "pip")),
        /5111|weight_g|weight_alert|Private Street|@example/,
      );
      await yes(admin, "withdrawVetRecord", hidden.id, retract(hidden));
      assert.equal((await policies()).weight_alert, false);
      assert.equal((await policies()).usage.limit, 3);
      assert.equal((await yes(member, "order", second)).state, "refunded");
      assert.equal((await latest())?.grams, 4500);
      const withdrawn = await yes(
        vet,
        "withdrawVetRecord",
        old.id,
        retract(old),
      );
      assert.equal(withdrawn.state, "withdrawn");
      assert.equal(await latest(), null);
      assert.deepEqual(await story(), []);
      assert.equal((await ask()).status, "limited");
    },
  );
  await t.test(
    "date consistency, signed pagination, and departure without erasing chart history",
    async () => {
      await db.tx(async (sql) => {
        await sql(
          "insert into resident_profiles(pet,birthday_est) values('moss','2025-01-10') on conflict(pet) do update set birthday_est=excluded.birthday_est",
        );
      });
      const arrival = {
        kind: "arrival",
        at_ms: Date.parse("2025-01-09T23:59:59Z"),
      };
      assert.equal(
        (await call(keeper, "recordMilestone", "moss", arrival)).s,
        422,
      );
      await yes(vet, "setResidentBirthday", "moss", { birthday: "2025-01-12" });
      assert.equal(
        (await call(keeper, "recordMilestone", "moss", arrival)).s,
        422,
      );
      await yes(keeper, "recordMilestone", "moss", {
        ...arrival,
        at_ms: Date.parse("2025-01-12T00:00:00Z"),
      });
      await db.tx((sql) =>
        sql(
          `insert into resident_milestones(id,pet,kind,at_ms,grams,recorded_by,recorded_ms)
      select 'weight-'||n,'moss','weigh_in',$1::bigint-n,200+n,'keeper',$1 from generate_series(1,43)n`,
          [now],
        ),
      );
      const first = await yes(vet, "vetRecords", "moss");
      assert.equal(first.as_of_ms, now);
      assert.equal(first.items.length, 40);
      assert.ok(first.next_cursor);
      const query = "?cursor=" + first.next_cursor;
      assert.equal(
        (await call(admin, "vetRecords", "moss", undefined, query)).s,
        422,
      );
      assert.equal(
        (await call(vet, "vetRecords", "pip", undefined, query)).s,
        422,
      );
      const second = await yes(vet, "vetRecords", "moss", undefined, query);
      assert.equal(second.next_cursor, null);
      assert.equal(
        new Set([...first.items, ...second.items].map((r: any) => r.id)).size,
        43,
      );
      const record = await yes(
        vet,
        "saveVetRecord",
        "moss",
        create("visit", undefined, "recorded"),
      );
      await yes(ops, "departResident", "moss", {
        reason: "retired",
        confirm_name: "Moss",
        tribute: "Thanks for the memories.",
      });
      assert.equal(
        (await call(vet, "saveVetRecord", "moss", create("visit"))).s,
        409,
      );
      assert.equal(
        (
          await call(keeper, "recordMilestone", "moss", {
            kind: "weigh_in",
            at_ms: now,
            grams: 300,
          })
        ).s,
        409,
      );
      await yes(vet, "withdrawVetRecord", record.id, retract(record));
      assert.deepEqual(await profile("moss"), []);
      assert.equal((await yes(admin, "vetHistory", record.id)).items.length, 2);
    },
  );
});
