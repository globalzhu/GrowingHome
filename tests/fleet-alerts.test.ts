import assert from "node:assert/strict";
import test from "node:test";
import { database, type SQL, type Row } from "../services/api/db";
import { DAY, day, Failure } from "../services/api/base";
import { seed } from "../services/api/welfare";
import { refund } from "../services/api/orders";
import {
  fleetAlerts,
  fleetHealth,
  sampleFleet,
} from "../services/api/fleet-alerts";

const start = Date.parse("2026-12-01T12:00:00Z");
const active = (home: Row) =>
  home.alerts.filter((a: Row) => a.closed_ms === null) as Row[];
const kinds = (home: Row) =>
  active(home)
    .map((a) => a.kind)
    .sort();
async function setup(sql: SQL) {
  await seed(sql, start);
}
async function heartbeat(sql: SQL, now: number) {
  await sql("update gateways set online=true,last_seen_ms=$1", [now]);
  await sql("update devices set online=true,last_seen_ms=$1", [now]);
  await sql("update streams set online=true");
}

test("fleet monitoring distinguishes missing samples, one incident per outage, recovery and re-opening", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(setup);
  let now = start;
  const tick = () =>
    db.tx(async (sql) => {
      await sampleFleet(sql, now);
      return fleetHealth(sql, now);
    });
  const act = (
    actor: string,
    op: "ackFleetAlert" | "fleetRules",
    id: string,
    body = {},
  ) =>
    db.tx((sql) =>
      fleetAlerts(op, {
        sql,
        now,
        staff: { actor },
        params: { id },
        body,
        env: {
          now: () => now,
          mediaBase: "",
          secret: "test",
          local: true,
          staffKeys: {},
          mail: async () => {},
        },
        headers: {},
        query: {},
        raw: "",
        ip: "test",
      }),
    );
  let data = await tick();
  assert.deepEqual(data.pond, {
    score: null,
    uptime: null,
    stability: null,
    success: null,
    alerts: [],
    rules: { offline_seconds: 45, low_percent: 20 },
  });
  now += 44_999;
  assert.deepEqual(kinds((await tick()).pond), []);
  now++;
  data = await tick();
  assert.deepEqual(kinds(data.pond), ["gateway_offline"]);
  assert.equal(data.pond.score, 0);
  assert.equal(data.pond.success, null);
  const [offline] = active(data.pond);
  assert.equal(offline!.level, "critical");
  assert.equal(offline!.reminder_ms, now);
  await assert.rejects(
    act("support", "ackFleetAlert", offline!.id),
    (e: Failure) => e.status === 403,
  );
  await act("keeper", "ackFleetAlert", offline!.id);
  const acknowledged = now;
  now += 10_000;
  await act("vet", "ackFleetAlert", offline!.id);
  const [same] = active((await tick()).pond);
  assert.equal(same!.id, offline!.id);
  assert.equal(same!.ack_ms, acknowledged);
  const rules = { offline_seconds: 20, low_percent: 30 };
  await assert.rejects(
    act("keeper", "fleetRules", "pond", rules),
    (e: Failure) => e.status === 403,
  );
  await db.tx((sql) => heartbeat(sql, now));
  now += 10_000;
  data = await tick();
  assert.equal(data.pond.score, 33);
  assert.equal(data.pond.alerts[0].closed_ms, now);
  await assert.rejects(
    act("admin", "ackFleetAlert", offline!.id),
    (e: Failure) => e.code === "ALERT_CLOSED",
  );
  await act("admin", "fleetRules", "pond", rules);
  now += 10_000;
  data = await tick();
  assert.deepEqual(data.pond.rules, rules);
  assert.deepEqual(kinds(data.pond), ["gateway_offline"]);
  assert.deepEqual(kinds(data.meadow), []);
  const [again] = active(data.pond);
  assert.notEqual(again!.id, offline!.id);
  assert.equal(again!.ack_ms, null);
  await Promise.all([tick(), tick()]);
  await db.tx(async (sql) => {
    assert.equal(
      (
        await sql(
          "select * from fleet_duty_reminders r join fleet_alerts a on a.id=r.alert_id where a.habitat_id='pond' and r.channel='simulated_mobile'",
        )
      ).length,
      2,
    );
    assert.equal(
      (
        await sql(
          "select * from audit where action='fleet.opened' and detail->>'habitat'='pond'",
        )
      ).length,
      2,
    );
    assert.equal(
      (
        await sql(
          "select * from audit where action='fleet.recovered' and target=$1",
          [offline!.id],
        )
      ).length,
      1,
    );
    assert.equal(
      (await sql("select * from fleet_samples where habitat_id='pond'")).length,
      4,
    );
    await sql(
      "insert into habitats(id,zone_id,name,kind) values('empty','garden','Empty','other')",
    );
  });
  await act("admin", "fleetRules", "empty", rules);
  assert.equal((await tick()).empty.score, null);
  await db.tx((sql) => sql("delete from habitats where id='empty'"));
});

test("device, stream, hopper and environmental alarms respect maintenance and real sampling denominators", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await setup(sql);
    await heartbeat(sql, start);
    await sql("update devices set online=false where id='pond-feeder'");
    await sql(
      "update devices set readings='{\"leak\":true,\"interlock\":true}' where id='pond-sensor'",
    );
    await sql("update streams set online=false where id='pond-wide-view'");
    await sql(
      "insert into hoppers(pet,capacity_g,remaining_g) values('moss',1000,199)",
    );
    await sampleFleet(sql, start);
    const { pond, orchard } = await fleetHealth(sql, start);
    assert.deepEqual(kinds(pond), [
      "device_offline",
      "environment_fault",
      "low_hopper",
      "stream_down",
    ]);
    assert.equal(pond.uptime, 67);
    assert.equal(pond.stability, 50);
    assert.equal(pond.score, 59);
    assert.equal(orchard.score, 100);
    assert.deepEqual(kinds(orchard), []);
    for (const a of active(pond))
      assert.equal(a.reminder_ms, a.level === "critical" ? start : null);
    await sql("update habitats set manual=true where id='pond'");
    await sampleFleet(sql, start + 10000);
    const held = (await fleetHealth(sql, start + 10000)).pond;
    assert.deepEqual(kinds(held), ["environment_fault", "low_hopper"]);
    assert.equal(held.score, pond.score);
    await sql("update habitats set manual=false where id='pond'");
    await sql("update devices set readings='{}',online=true");
    await sql("update hoppers set remaining_g=200 where pet='moss'");
    await sql(
      "update streams set enabled=false,is_default=false where id='pond-wide-view'",
    );
    await sampleFleet(sql, start + 20000);
    const back = (await fleetHealth(sql, start + 20000)).pond;
    assert.deepEqual(kinds(back), []);
    assert.equal(back.stability, 67);
    assert.equal(back.uptime, 83);
    assert.equal(back.alerts.length, 3);
    const cleared = (await fleetHealth(sql, start + DAY + 20000)).pond;
    assert.equal(cleared.score, null);
    assert.deepEqual(cleared.alerts, []);
  });
});

test("actual feeding outcomes include manual service, reject voluntary refund noise, and expose overdue work", async (t) => {
  const db = await database();
  t.after(() => db.close());
  await db.tx(async (sql) => {
    await setup(sql);
    const slot = "moss-" + day(start) + "-snack";
    const yesterday = "moss-" + day(start - DAY) + "-snack";
    await sql(
      "insert into slots(id,pet,kind,due_ms,day,capacity,amount_minor) values($1,'moss','snack',$2,$3,3,100)",
      [
        yesterday,
        Date.parse(day(start - DAY) + "T00:00:00Z"),
        day(start - DAY),
      ],
    );
    await sql(
      `insert into jobs(id,pet,slot,state,due_ms,created_ms,cause,served_ms) values
     ('ok','moss',$1,'served',$2,$2,'manual-evidence',$2),
     ('cancel','moss',$1,'waiting_pet',$5,$5,'WAITING_PET',null),
     ('late','moss',$3,'refunded',$4,$4,'manual-timeout',null),
     ('due','moss',$1,'manual',$5,$5,'planned-wet',null)`,
      [slot, start - 50000, yesterday, start - DAY - 1000, start - 1800001],
    );
    // The worker's previous WAITING_PET cause survives a voluntary refund.
    // Only an actual timeout should contribute a failed outcome.
    await sql(
      "insert into users(id,nickname,created_ms) values('buyer','Buyer',$1)",
      [start - 1800001],
    );
    const [order] = await sql(
      `insert into orders(id,user_id,slot,idem,state,amount_minor,created_ms,hold_until)
       values('withdrawn','buyer',$1,'one','paid',100,$2,$2) returning *`,
      [slot, start - 1800001],
    );
    await sql("insert into job_orders values('cancel','withdrawn')");
    await refund(sql, order, start - 5, "user-request");
    await sampleFleet(sql, start);
    const data = (await fleetHealth(sql, start)).pond;
    assert.equal(data.success, 50);
    assert.equal(data.score, 50);
    assert.deepEqual(kinds(data), [
      "fulfillment_backlog",
      "fulfillment_failed",
    ]);
    await sql("update pets set maintenance=true where id='moss'");
    await sampleFleet(sql, start + 100);
    assert.deepEqual(kinds((await fleetHealth(sql, start + 100)).pond), [
      "fulfillment_failed",
    ]);
    await sql("update pets set maintenance=false where id='moss'");
    await sql(
      "update jobs set state='served',served_ms=$1,cause='manual-evidence' where id='due'",
      [start + 5000],
    );
    await sampleFleet(sql, start + 5000);
    const recovered = (await fleetHealth(sql, start + 5000)).pond;
    assert.deepEqual(kinds(recovered), []);
    assert.equal(recovered.success, 67);
    await sql(
      "insert into jobs(id,pet,slot,state,due_ms,created_ms,cause) values('jam','moss',$1,'manual',$2,$2,'jam')",
      [slot, start],
    );
    await sampleFleet(sql, start + 6000);
    assert.deepEqual(kinds((await fleetHealth(sql, start + 6000)).pond), [
      "fulfillment_failed",
    ]);
  });
});
