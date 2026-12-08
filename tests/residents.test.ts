import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { randomBytes } from "node:crypto";
import { operations } from "../packages/contracts/operations";
import { database, type Row } from "../services/api/db";
import { server } from "../services/api/server";
import { seed } from "../services/api/welfare";
import { nonce, one } from "../services/api/base";

const now = Date.parse("2026-12-08T12:00:00Z");
const form = {
  name: "小松果",
  species: "rabbit",
  habitat: "meadow",
  sex: "unknown",
  breed: "垂耳兔",
  origin: "内部来源 only • rescue@example.test",
  tags: ["亲近同伴", "爱探索"],
  intro: "喜欢在阳光下伸懒腰。",
  birthday_est: "2025-04-09",
  arrival: "2025-07-01",
  revision: 1,
};
const fresh = { ...form, revision: 0, habitat: "garden-new" };
async function setup(t: test.TestContext) {
  const db = await database();
  const staffKeys = {
    admin: nonce(),
    operations: nonce(),
    keeper: nonce(),
    vet: nonce(),
    support: nonce(),
  };
  const app = await server(
    db,
    {
      now: () => now,
      secret: nonce(),
      staffKeys,
      mail: async () => {},
      local: true,
      mediaBase: "",
    },
    ".local/media",
  );
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const sessions: Record<string, Record<string, string>> = {};
  async function call(
    actor: string,
    op: keyof typeof operations,
    id = "",
    body?: Row,
    expected: number | number[] = 200,
  ) {
    const route = operations[op];
    const res = await fetch(
      url + route.path.replace("{id}", encodeURIComponent(id)),
      {
        method: route.method,
        headers: { "content-type": "application/json", ...sessions[actor] },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    const data = await res.json();
    assert.ok(
      [expected].flat().includes(res.status),
      op + " received " + res.status + " " + JSON.stringify(data.error),
    );
    if (op === "guest")
      sessions.visitor = { authorization: "Bearer " + data.access_token };
    if (op === "staffLogin")
      sessions[actor] = {
        cookie: res.headers.get("set-cookie")!.split(";")[0],
        "x-csrf-token": data.csrf,
      };
    if (res.ok && ["residentDesk", "residentAvatar"].includes(op))
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    return data;
  }
  for (const [role, password] of Object.entries(staffKeys))
    await call(role, "staffLogin", "", { role, password });
  sessions.unsafe = { cookie: sessions.admin.cookie };
  const get = async (id = "clover") =>
    (await call("vet", "residentDesk")).items.find((r: Row) => r.id === id);
  const room = async (id: string, kind = "rabbit", zone_id = "garden") =>
    call("admin", "saveFleet", "", {
      id,
      name: "新小屋",
      entity: "habitat",
      kind,
      zone_id,
      revision: 0,
    });
  const audit = () =>
    db.tx((sql) =>
      sql(
        "select actor,action,target,detail from audit where action in ('saveResident','residentPhoto','residentDesk')",
      ),
    );
  return { call, get, db, room, audit };
}

test("resident profiles separate private sources from public facts, date authorities and stale editors", async (t) => {
  const { call, get, db, audit } = await setup(t);
  await call("public", "residentDesk", "", undefined, 401);
  await call("keeper", "residentDesk", "", undefined, 403);
  await call("support", "residentDesk", "", undefined, 403);
  await call("vet", "saveResident", "clover", form, 403);
  await call("unsafe", "saveResident", "clover", form, 403);
  const initial = await get();
  assert.equal(initial.revision, 1);
  assert.equal(initial.age_months, null);
  assert.equal(initial.can_relocate, false);
  const results = await Promise.all(
    ["operations", "admin"].map((role) =>
      call(role, "saveResident", "clover", form, [200, 409]),
    ),
  );
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.find((r) => r.error).error.code, "RESIDENT_CONFLICT");
  const r = await get();
  assert.equal(r.revision, 2);
  assert.equal(r.origin, form.origin);
  assert.equal(r.age_months, 19);
  assert.equal(r.age_estimated, true);
  assert.equal(r.birthday, null);
  const pet = await call("public", "pet", "clover");
  assert.equal(pet.name, form.name);
  assert.equal(pet.breed, form.breed);
  assert.equal(pet.age_months, 19);
  assert.equal(pet.arrival, form.arrival);
  assert.deepEqual(pet.tags, form.tags);
  for (const key of [
    "origin",
    "birthday",
    "birthday_est",
    "revision",
    "can_relocate",
    "recorded_by",
    "policy",
  ])
    assert.ok(!(key in pet), key);
  assert.ok(!JSON.stringify(pet).includes(form.origin));
  await db.tx(async (sql) => {
    assert.equal(
      (await sql("select * from placement_profiles where pet='clover'")).length,
      0,
    );
    assert.equal(
      (await sql("select * from resident_birthdays where pet='clover'")).length,
      0,
    );
    const [m] = await sql(
      "select * from resident_milestones where pet='clover'",
    );
    assert.equal(m.kind, "arrival");
    assert.equal(Number(m.at_ms), Date.parse("2025-07-01T00:00:00Z"));
  });
  const edit = { ...form, revision: 2 };
  assert.equal(
    (
      await call(
        "admin",
        "saveResident",
        "clover",
        { ...edit, arrival: null },
        409,
      )
    ).error.code,
    "RESIDENT_ARRIVAL_LOCKED",
  );
  await call("vet", "setResidentBirthday", "clover", {
    birthday: "2024-12-08",
  });
  const confirmed = await get();
  assert.equal(confirmed.revision, 3);
  assert.equal(confirmed.birthday_est, null);
  assert.equal(confirmed.age_estimated, false);
  assert.equal(confirmed.age_months, 24);
  await call("admin", "saveResident", "clover", edit, 409);
  await call("admin", "saveResident", "clover", { ...edit, revision: 3 }, 422);
  await call("admin", "saveResident", "clover", {
    ...edit,
    birthday_est: null,
    revision: 3,
  });
  await call("vet", "setResidentBirthday", "clover", { birthday: null });
  assert.equal((await get()).age_months, null);
  const log = await audit();
  assert.ok(log.some((x) => x.action === "residentDesk" && x.actor === "vet"));
  assert.equal(log.filter((x) => x.action === "saveResident").length, 2);
  assert.ok(!JSON.stringify(log).includes("rescue@example.test"));
});

test("rejects public contacts, addresses, malformed dates and duplicate labels before any changes", async (t) => {
  const { call, get } = await setup(t);
  for (const patch of [
    { name: "人员＠example.test" },
    { tags: ["微", "信号"] },
    { intro: "位于中山路６６号" },
    { intro: "１２３ ４５６ ７８９０" },
    { intro: "GPS 31.2222, 121.3333" },
    { intro: "12 Main St" },
    { breed: "私人电话" },
    { intro: "http://example.test" },
    { intro: "原住址保密" },
    { intro: "请到 ５５５-３３３-３２２２" },
    { name: "abc\u200bdef" },
  ])
    assert.equal(
      (
        await call(
          "operations",
          "saveResident",
          "clover",
          { ...form, ...patch },
          422,
        )
      ).error.code,
      "UNSAFE_PUBLIC_TEXT",
    );
  for (const patch of [
    { birthday_est: "2025-07-02" },
    { arrival: "2026-12-09" },
    { birthday_est: "2025-02-29" },
    { tags: ["Soft", "soft"] },
    { age_months: 0 },
    { policy: { snacks: 100 } },
  ])
    await call(
      "operations",
      "saveResident",
      "clover",
      { ...form, ...patch },
      422,
    );
  assert.equal((await get()).revision, 1);
  await call("operations", "saveResident", "clover", {
    ...form,
    arrival: null,
  });
  await call(
    "keeper",
    "recordMilestone",
    "clover",
    { kind: "arrival", at_ms: Date.parse("2025-01-01") },
    422,
  );
  await call("keeper", "recordMilestone", "clover", {
    kind: "arrival",
    at_ms: Date.parse("2025-05-01"),
  });
  const external = await get();
  assert.equal(external.arrival, "2025-05-01");
  assert.equal(external.revision, 3);
  await call(
    "operations",
    "saveResident",
    "clover",
    { ...form, revision: 2 },
    409,
  );
});

test("room assignment preserves commissioning hold, fleet ownership and existing meal plans", async (t) => {
  const { call, get, room, db } = await setup(t);
  for (const id of ["garden-new", "garden-more", "garden-wired"])
    await room(id);
  await call("admin", "saveFleet", "", {
    id: "gw-wired",
    name: "待命网关",
    entity: "gateway",
    revision: 0,
    habitat_id: "garden-wired",
  });
  const old = await db.tx((sql) =>
    sql("select id,pet,kind from slots order by id"),
  );
  const change = {
    entity: "habitat",
    name: "草地",
    id: "meadow",
    kind: "rabbit",
    zone_id: "garden",
    revision: 1,
  };
  await call("admin", "saveFleet", "", { ...change, kind: "cat" }, 409);
  await call("admin", "saveFleet", "", change);
  await call(
    "operations",
    "saveResident",
    "clover",
    { ...form, habitat: "garden-new" },
    409,
  );
  await call(
    "operations",
    "saveResident",
    "clover",
    { ...form, species: "dog" },
    409,
  );
  await call("operations", "saveResident", "BAD-id", fresh, 422);
  await call(
    "admin",
    "saveResident",
    "cherry",
    { ...fresh, habitat: "meadow" },
    409,
  );
  await call(
    "admin",
    "saveResident",
    "cherry",
    { ...fresh, habitat: "garden-wired" },
    409,
  );
  await call(
    "admin",
    "saveResident",
    "cherry",
    { ...fresh, species: "cat" },
    422,
  );
  const result = await Promise.all(
    ["cherry", "berry"].map((id) =>
      call("operations", "saveResident", id, fresh, [200, 409]),
    ),
  );
  assert.equal(result.filter((r) => r.ok).length, 1);
  const id = result[0].ok ? "cherry" : "berry";
  const first = await get(id);
  assert.equal(first.health, "resting");
  assert.equal(first.revision, 1);
  assert.ok(first.can_relocate);
  await call("operations", "saveResident", id, {
    ...form,
    habitat: "garden-more",
  });
  assert.equal((await get(id)).habitat, "garden-more");
  await db.tx(async (sql) => {
    const events = await sql(
      "select channel,detail from event_outbox where kind='state' and detail->>'pet'=$1 order by seq",
      [id],
    );
    assert.deepEqual(
      events.map((e) => e.channel),
      ["habitat:garden-new", "habitat:garden-new", "habitat:garden-more"],
    );
    for (const e of events)
      assert.deepEqual(e.detail, {
        pet: id,
        health: "resting",
        available: false,
      });
    const p = await one(sql, "select * from pets where id=$1", [id]);
    assert.equal(p.zone, "garden");
    assert.equal(p.stream_paused, true);
    for (const [key, value] of Object.entries({
      allow_meal: false,
      allow_snack: false,
      play_daily_seconds: 0,
      voice_per_hour: 0,
      onboarding_hold: true,
      snacks: 0,
    }))
      assert.equal(p.policy[key], value, key);
    assert.deepEqual(
      await sql("select id,pet,kind from slots order by id"),
      old,
    );
    assert.deepEqual(await sql("select * from jobs where pet=$1", [id]), []);
    await sql(
      "insert into placement_profiles values($1,false,false,$2,'admin')",
      [id, now],
    );
  });
  assert.equal((await get(id)).can_relocate, false);
  await call("operations", "saveResident", id, { ...fresh, revision: 2 }, 409);
  await db.tx((sql) =>
    sql("update pets set health='departed' where id=$1", [id]),
  );
  await call(
    "admin",
    "saveResident",
    id,
    { ...form, revision: 2, habitat: "garden-more" },
    409,
  );
});

test("avatar validation, one-shot publication, rotation and withdrawal never retain original metadata", async (t) => {
  const { call, get, audit, db } = await setup(t);
  const photo = (revision: number, photo_base64: string | null) => ({
    revision,
    photo_base64,
    reviewed: true,
  });
  const jpeg = await sharp(randomBytes(660 * 520 * 3), {
    raw: { width: 660, height: 520, channels: 3 },
  })
    .withExif({ IFD0: { Artist: "Private marker" } })
    .jpeg()
    .toBuffer();
  const img = jpeg.toString("base64");
  assert.ok(img.length > 32768);
  assert.ok((await sharp(jpeg).metadata()).exif);
  await call("vet", "residentPhoto", "clover", photo(1, img), 403);
  await call(
    "admin",
    "residentPhoto",
    "clover",
    { ...photo(1, img), reviewed: false },
    422,
  );
  for (const [w, h] of [
    [127, 130],
    [4097, 130],
  ]) {
    const png = await sharp({
      create: { width: w, height: h, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    await call(
      "operations",
      "residentPhoto",
      "clover",
      photo(1, png.toString("base64")),
      422,
    );
  }
  for (const raw of ["@@@", "bm90LWltYWdl", "PHN2Zy8+"])
    await call("admin", "residentPhoto", "clover", photo(1, raw), 422);
  assert.equal((await get()).revision, 1);
  await call("operations", "residentPhoto", "clover", photo(1, img));
  const first = (await get()).photo_id;
  assert.equal((await call("public", "pet", "clover")).photo_id, first);
  const view = await call("public", "residentAvatar", first);
  const rendered = Buffer.from(view.image_base64, "base64");
  const result = await sharp(rendered).metadata();
  assert.equal(result.format, "jpeg");
  assert.equal(result.width, 512);
  assert.equal(result.height, 512);
  assert.ok(!result.exif && !result.xmp && !result.iptc);
  assert.ok(!rendered.includes("Private marker"));
  await call("admin", "residentPhoto", "clover", photo(1, null), 409);
  await call("admin", "saveResident", "clover", form, 409);
  const png = await sharp({
    create: { width: 160, height: 180, channels: 4, background: "blue" },
  })
    .png()
    .toBuffer();
  await call(
    "admin",
    "residentPhoto",
    "clover",
    photo(2, png.toString("base64")),
  );
  const second = (await get()).photo_id;
  assert.notEqual(first, second);
  await call("public", "residentAvatar", first, undefined, 404);
  await call("public", "residentAvatar", second);
  await call("operations", "residentPhoto", "clover", photo(3, null));
  await call("public", "residentAvatar", second, undefined, 404);
  assert.equal((await get()).photo_id, null);
  assert.deepEqual(
    await db.tx((sql) => sql("select pet from resident_avatars")),
    [],
  );
  const rows = await audit();
  assert.equal(rows.filter((r) => r.action === "residentPhoto").length, 3);
  assert.ok(!JSON.stringify(rows).includes(img.slice(0, 100)));
  const changes = await db.tx((sql) =>
    sql(
      "select detail from event_outbox where channel='habitat:meadow' and kind='state' order by seq",
    ),
  );
  assert.equal(changes.length, 3);
  for (const e of changes)
    assert.deepEqual(e.detail, {
      pet: "clover",
      health: "active",
      available: true,
    });
});

test("onboarding survives seeding and both status APIs until veterinary review, no sales in an unequipped room", async (t) => {
  const { call, get, room, db } = await setup(t);
  const id = "apricot";
  await room(fresh.habitat);
  await call("operations", "saveResident", id, fresh);
  const status = {
    health: "active",
    version: 1,
    public_note: "",
    return_ms: null,
  };
  const legacy = await call("vet", "health", id, { health: "active" }, 409);
  assert.equal(legacy.error.code, "WELFARE_REVIEW_REQUIRED");
  const current = await call("vet", "setResidence", id, status, 409);
  assert.equal(current.error.code, "WELFARE_REVIEW_REQUIRED");
  await db.tx(async (sql) => {
    await seed(sql, now);
    await seed(sql, now + 86400000);
    const p = await one(sql, "select * from pets where id=$1", [id]);
    assert.equal(p.health, "resting");
    assert.equal(p.policy.onboarding_hold, true);
    assert.equal(p.stream_paused, true);
    assert.deepEqual(await sql("select id from slots where pet=$1", [id]), []);
    assert.deepEqual(await sql("select id from jobs where pet=$1", [id]), []);
    assert.deepEqual(
      await sql("select id from gateways where habitat_id=$1", [fresh.habitat]),
      [],
    );
  });
  await call("public", "meals", id, undefined, 410);
  const welfare = (await call("vet", "welfareDesk")).items.find(
    (r: Row) => r.id === id,
  );
  const review = {
    version: welfare.version,
    policy: {
      ...welfare.policy,
      allow_meal: true,
      allow_snack: true,
      snacks: 2,
    },
  };
  await call("operations", "saveWelfare", id, review, 403);
  const reviewed = await call("vet", "saveWelfare", id, review);
  assert.equal(reviewed.health, "resting");
  await call("vet", "setResidence", id, {
    ...status,
    version: reviewed.version,
  });
  const pet = await call("public", "pet", id);
  assert.equal(pet.health, "active");
  assert.equal(pet.available, false);
  assert.equal((await get(id)).can_relocate, false);
  await call("public", "meals", id, undefined, 410);
  await call("public", "petProducts", id, undefined, 410);
  await call("public", "watchMeals", id, undefined, 401);
  await call("visitor", "guest", "", {});
  const awaiting = (await call("visitor", "watchMeals", id)).items.filter(
    (m: Row) => m.due_ms > now,
  );
  assert.ok(
    awaiting.length > 0 &&
      awaiting.every((m: Row) => !m.can_join && m.state === "paused"),
  );
  assert.equal(
    (await call("visitor", "joinMeal", awaiting[0].id, {}, 409)).error.code,
    "MEAL_OBSERVE_ONLY",
  );

  await db.tx(async (sql) => {
    const [r] = await sql(
      "select count(*)::int total from slots where pet=$1",
      [id],
    );
    assert.equal(r.total, 16);
    assert.deepEqual(await sql("select id from jobs where pet=$1", [id]), []);
  });
});
