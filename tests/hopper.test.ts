import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "../services/api/db";
import { server } from "../services/api/server";
import { Worker } from "../services/worker/worker";
import { DAY, day, type Runtime } from "../services/api/base";
import { hopperTasks, recordDispense } from "../services/api/hopper";
import { operations } from "../packages/contracts/operations";
import { carePhoto } from "./care-photo-fixture";

test("simulated hoppers reconcile shared jobs, low stock, private proof and concurrent refills", async (t) => {
  let now = Date.parse("2026-12-10T18:00:00Z");
  const db = await database();
  const env: Runtime = {
    now: () => now,
    local: true,
    secret: "hopper-test",
    staffKeys: {
      keeper: "keep",
      vet: "vet",
      support: "help",
      operations: "ops",
      admin: "admin",
    },
    mediaBase: "http://local.invalid/media",
    mail: async () => {},
    evidence: async (id) => id + "-evidence.mp4",
  };
  const app = await server(db, env, ".local/media");
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });

  type Session = { cookie: string; csrf: string };
  const nobody = { cookie: "", csrf: "" };
  async function call(
    who: Session,
    op: keyof typeof operations,
    id = "",
    body?: object,
  ) {
    const spec = operations[op];
    const response = await fetch(
      host + spec.path.replace("{id}", encodeURIComponent(id)),
      {
        method: spec.method,
        headers: {
          "content-type": "application/json",
          cookie: who.cookie,
          "x-csrf-token": who.csrf,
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
    const r = await call(nobody, "staffLogin", "", {
      role,
      password: env.staffKeys[role],
    });
    assert.equal(r.s, 200);
    return {
      cookie: r.headers.get("set-cookie")!.split(";")[0],
      csrf: r.v.csrf as string,
    };
  }
  const [admin, keeper, other, vet, ops, support] = await Promise.all(
    ["admin", "keeper", "keeper", "vet", "operations", "support"].map(login),
  );
  const resident = async (pet: string, who = keeper) =>
    (await yes(who, "hopperDesk")).items.find((r: any) => r.pet === pet);
  const reading = (remaining_g: number, version = 0, capacity_g = 1000) => ({
    remaining_g,
    version,
    capacity_g,
  });
  const pending = (at = now) => db.tx((sql) => hopperTasks(sql, at));
  const meal = "pip-" + day(now) + "-meal";
  const attempts: string[] = [];
  const worker = new Worker(
    db,
    env,
    async (job) => {
      attempts.push(job.id);
      if (
        job.pet === "pip" &&
        attempts.filter((id) => id === job.id).length === 1
      )
        return { status: "retry", cause: "gateway-busy" };
      return { status: "served", units: 1 };
    },
    async (id) => ({ kind: "video", media: { landscape: id + ".mp4" } }),
  );

  await t.test(
    "the task starts strictly below 20% and capacity edits cannot close it",
    async () => {
      assert.equal((await call(nobody, "hopperDesk")).s, 401);
      assert.equal((await call(support, "hopperDesk")).s, 403);
      assert.equal((await resident("pip", ops)).remaining_g, 1000);
      assert.equal((await resident("pip", vet)).capacity_g, 1000);
      assert.equal(
        (await call(keeper, "setHopper", "pip", reading(200))).s,
        403,
      );
      assert.equal(
        (await call({ ...admin, csrf: "" }, "setHopper", "pip", reading(200)))
          .s,
        403,
      );
      assert.equal(
        (await call(admin, "setHopper", "pip", reading(101, 0, 100))).s,
        422,
      );
      await yes(admin, "setHopper", "pip", reading(200));
      assert.equal((await pending()).length, 0);
      await yes(admin, "setHopper", "clover", reading(0));
      const [task] = await pending();
      assert.equal(task.pet, "clover");
      const aggregated = (await yes(keeper, "todayCare")).items.filter(
        (item: any) => item.type === "refill",
      );
      assert.deepEqual(
        aggregated.map((item: any) => item.id),
        [task.id],
      );
      assert.equal(aggregated[0].version, 1);
      assert.ok(
        !(await yes(vet, "todayCare")).items.some(
          (item: any) => item.type === "refill",
        ),
      );
      assert.equal(task.due_ms, Date.parse("2026-12-10T23:59:59.999Z"));
      assert.equal(task.overdue, false);
      assert.equal((await pending(now + DAY))[0].id, task.id);
      assert.equal((await pending(now + DAY))[0].overdue, true);
      assert.equal(
        (await call(admin, "setHopper", "clover", reading(400, 1))).v.error
          .code,
        "REFILL_PROOF_REQUIRED",
      );
    },
  );

  await t.test(
    "a retry consumes nothing, a shared meal consumes once, and an empty hopper never dispatches",
    async () => {
      await db.tx(async (sql) => {
        for (const id of ["a", "b"]) {
          await sql(
            "insert into users(id,nickname,guest,created_ms) values($1,$1,false,$2)",
            [id, now],
          );
          await sql(
            "insert into meal_witnesses(slot,user_id,joined_ms) values($1,$2,$3)",
            [meal, id, now],
          );
        }
      });
      await worker.tick();
      assert.equal((await resident("pip")).remaining_g, 200);
      assert.equal((await resident("moss")).remaining_g, 980);
      assert.ok(!attempts.some((id) => id.startsWith("clover-")));
      const [manual] = await db.tx((sql) =>
        sql("select * from jobs where pet='clover'"),
      );
      assert.equal(manual.state, "manual");
      assert.equal(manual.cause, "hopper-empty");
      await yes(keeper, "manualFeed", manual.id, {
        verified: true,
        video_base64: "A".repeat(128),
      });
      await db.tx((sql) => recordDispense(sql, manual.id, now));
      assert.equal((await resident("clover")).remaining_g, 0);
      assert.equal((await resident("clover")).last_job, null);
      now += 3500;
      await worker.tick();
      await worker.tick();
      assert.equal(attempts.filter((id) => id === meal).length, 2);
      assert.equal(
        (await db.tx((sql) => sql("select 1 from orders"))).length,
        0,
      );
      assert.equal(
        (
          await db.tx((sql) =>
            sql(
              "select 1 from ledger where job=$1 and units=1 and kind='served'",
              [meal],
            ),
          )
        ).length,
        1,
      );
      assert.equal(
        (
          await db.tx((sql) =>
            sql("select 1 from meal_witnesses where slot=$1", [meal]),
          )
        ).length,
        2,
      );
      await Promise.all(
        [0, 1].map(() => db.tx((sql) => recordDispense(sql, meal, now))),
      );
      const pip = await resident("pip");
      assert.equal(pip.remaining_g, 180);
      assert.equal(pip.last_dispense_g, 20);
      assert.equal(pip.last_job, meal);
      assert.equal(pip.task_state, "open");
      assert.equal((await pending()).filter((r) => r.pet === "pip").length, 1);
      assert.equal(
        (await call(admin, "setHopper", "pip", reading(180, pip.version, 900)))
          .v.error.code,
        "REFILL_PROOF_REQUIRED",
      );
    },
  );

  await t.test(
    "the next scheduled meal keeps the existing refill task and invalidates stale readings",
    async () => {
      const prior = await resident("pip");
      now += DAY;
      for (const [session, role] of [
        [admin, "admin"],
        [keeper, "keeper"],
        [other, "keeper"],
        [vet, "vet"],
        [ops, "operations"],
        [support, "support"],
      ] as const)
        Object.assign(session, await login(role));
      assert.equal((await resident("pip")).remaining_g, 180);
      await worker.tick();
      now += 3500;
      await worker.tick();
      const updated = await resident("pip");
      assert.equal(updated.remaining_g, 160);
      assert.equal(updated.last_dispense_g, 20);
      assert.equal(updated.task_id, prior.task_id);
      assert.equal(updated.created_ms, prior.created_ms);
      assert.equal(
        (
          await call(keeper, "refillHopper", prior.task_id, {
            version: prior.version,
            grams: 50,
            photo_base64: carePhoto,
          })
        ).v.error.code,
        "HOPPER_CHANGED",
      );
    },
  );

  await t.test(
    "only one keeper can add the measured weight and the private evidence stays out of the audit",
    async () => {
      const pip = await resident("pip"),
        id = pip.task_id;
      const proof = {
        version: pip.version,
        grams: 40,
        photo_base64: carePhoto,
      };
      for (const role of [vet, ops, support])
        assert.equal((await call(role, "refillHopper", id, proof)).s, 403);
      for (const bad of [
        { version: pip.version, grams: 40 },
        { version: pip.version, photo_base64: carePhoto },
        { ...proof, grams: 0 },
        { ...proof, grams: 39 },
        { ...proof, grams: 841 },
        { ...proof, grams: 40.2 },
        {
          ...proof,
          photo_base64: Buffer.from("not an image".repeat(15)).toString(
            "base64",
          ),
        },
      ])
        assert.equal((await call(keeper, "refillHopper", id, bad)).s, 422);
      assert.equal((await resident("pip")).remaining_g, 160);
      const concurrent = await Promise.all(
        [keeper, other].map((who) => call(who, "refillHopper", id, proof)),
      );
      assert.deepEqual(concurrent.map((r) => r.s).sort(), [200, 409]);
      assert.equal(
        concurrent.find((r) => r.s === 409)!.v.error.code,
        "REFILL_COMPLETED",
      );
      const done = await resident("pip");
      assert.equal(done.remaining_g, 200);
      assert.equal(done.refill_g, 40);
      assert.equal(done.task_state, "done");
      assert.equal(
        (await pending()).some((r) => r.pet === "pip"),
        false,
      );
      assert.ok(done.photo_id);
      assert.equal((await resident("pip", ops)).photo_id, null);
      assert.equal((await call(ops, "carePhoto", done.photo_id)).s, 403);
      assert.equal((await call(nobody, "carePhoto", done.photo_id)).s, 401);
      assert.ok((await yes(vet, "carePhoto", done.photo_id)).image);
      const photos = await db.tx((sql) =>
        sql("select id,kind from care_photos where pet='pip'"),
      );
      assert.deepEqual(photos, [{ id: done.photo_id, kind: "refill" }]);
      const audit = await db.tx((sql) =>
        sql(
          "select detail from audit where action='refillHopper' and target=$1",
          [id],
        ),
      );
      assert.equal(audit.length, 1);
      assert.equal(audit[0].detail.grams, 40);
      assert.ok(!JSON.stringify(audit).includes(carePhoto));
      await yes(admin, "setHopper", "pip", reading(199, done.version));
      const next = await resident("pip");
      assert.notEqual(next.task_id, id);
      assert.equal(
        (
          await call(keeper, "refillHopper", id, {
            ...proof,
            version: next.version,
          })
        ).s,
        409,
      );
      await db.tx((sql) =>
        sql("update pets set health='departed' where id='pip'"),
      );
      assert.equal(
        (await pending()).some((r) => r.pet === "pip"),
        false,
      );
      assert.equal(await resident("pip"), undefined);
      assert.equal(
        (
          await call(keeper, "refillHopper", next.task_id, {
            ...proof,
            version: next.version,
          })
        ).v.error.code,
        "RESIDENT_DEPARTED",
      );
    },
  );
});
