import test from "node:test";
import assert from "node:assert/strict";
import { garden } from "./companion-fixture";
import { uuid } from "../services/api/base";
import { edgePoll, memberPower } from "../services/api/unit-power";

test("unit adoption, outlet interlock, freshness and single delivery", async (t) => {
  const f = await garden(t);
  await f.staff("admin");
  const kit = uuid(),
    profile = uuid(),
    device = "strip-fixture",
    strip = "power-strip";
  const assets = ["heater", "pump", "light"],
    ids = [strip, ...assets],
    plans = ["GH-039", "GH-027", "GH-044", "GH-045"];
  const name = "隔离缸";
  await f.db.tx(async (sql) => {
    await sql("insert into gh_app_accounts values('fixture','a')");
    await sql("insert into gh_trial_profiles values($1,'a','fixture')", [
      profile,
    ]);
    await sql("insert into gh_unit_kits values($1,1,$2)", [
      kit,
      JSON.stringify({
        unit: { name },
        phase: "draft",
        parts: ids.map((asset) => ({ asset, role: "use" })),
      }),
    ]);
    for (const [i, id] of ids.entries()) {
      const location =
        name +
        (i
          ? ` · 排插 ${strip} · 插孔 ${i} · 涂鸦 ${device} / switch_${i}`
          : ` · 涂鸦 CT3AM · ${device}`);
      await sql(
        "insert into equipment_plans values($1,1,'{}') on conflict do nothing",
        [plans[i]],
      );
      await sql("insert into equipment_assets values($1,$2,$3)", [
        id,
        plans[i],
        JSON.stringify({ state: "installed", location }),
      ]);
    }
  });
  const { key } = await f.api("admin", "unitPowerPair", kit, {
    strip,
    device,
    assets,
  });
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: null,
    adopter: profile,
  });
  const poll = (states: boolean[], receipt?: object) => {
    f.advance(10);
    return f.db.tx((sql) =>
      edgePoll(
        sql,
        "Bearer " + key,
        { device, at: f.now, states, heatReady: false, receipt },
        f.now,
      ),
    );
  };
  const act = (who: string, outlet: number, request = uuid()) =>
    f.db.tx((sql) =>
      memberPower(sql, who, f.now, {
        kit,
        outlet,
        request,
        on: true,
        expected: false,
      }),
    );
  assert.equal((await poll([false, false, false])).command, null);
  await assert.rejects(act("b", 3), /FORBIDDEN/);
  await assert.rejects(act("a", 1), /HEATER_INTERLOCK/);
  const request = uuid();
  await act("a", 3, request);
  await act("a", 3, request);
  assert.equal((await poll([false, false, false])).command?.id, request);
  assert.equal((await poll([false, false, false])).command, null);
  await poll([false, false, true], { id: request, status: "confirmed" });
  const r = await f.api("admin", "unitPowerRead", kit);
  assert.equal(r.unit.latest.status, "confirmed");
  assert.equal(r.unit.outlets[2].on, true);
  await act("a", 2);
  await f.api("admin", "unitPowerAdopt", kit, {
    previous: profile,
    adopter: null,
  });
  assert.equal((await poll([false, false, true])).command, null);
  f.advance(16000);
  assert.equal(
    (await f.api("admin", "unitPowerRead", kit)).unit.outlets[1].on,
    null,
  );
  await assert.rejects(
    f.db.tx((sql) => edgePoll(sql, undefined, {}, f.now)),
    /EDGE_KEY/,
  );
});
