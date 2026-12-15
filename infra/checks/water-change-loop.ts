// Run after building the water-change PlatformIO environment.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { garden } from "../../tests/companion-fixture";
import { uuid } from "../../services/api/base";
import { waterPoll } from "../../services/api/water-change";
import type { WaterState } from "../../packages/contracts/water-change";

test(
  "firmware ↔ USB gateway ↔ API with simulated clocks and water levels",
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gh-water-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const board = join(dir, "serial");
    execFileSync("c++", [
      "-std=c++11",
      "-Ifirmware/esp32-core/include",
      "-I" +
        (process.env.ARDUINOJSON_SRC ??
          "firmware/esp32-core/.pio/libdeps/water-change/ArduinoJson/src"),
      "infra/checks/water-change-serial.cpp",
      "-o",
      board,
    ]);
    const f = await garden(t);
    await f.staff("admin");
    for (const outcome of ["done", "leak_2", "heartbeat_timeout", "stopped"]) {
      const kit = uuid(),
        asset = uuid(),
        request = uuid();
      await f.rows("insert into gh_unit_kits values($1,1,$2)", [
        kit,
        JSON.stringify({
          phase: "active",
          profile: "water",
          parts: [{ asset, role: "use" }],
        }),
      ]);
      await f.rows("insert into equipment_assets values($1,'GH-003',$2)", [
        asset,
        JSON.stringify({
          state: "installed",
          inventory: { condition: "normal", in_stock: true },
        }),
      ]);
      const { key } = await f.api("admin", "unitWaterPair", kit, {
        asset,
        revision: 0,
      });
      const bridge = spawn(
        process.env.GH_PYTHON ?? "python3",
        ["-Bu", "infra/checks/water-change-serial.py", board],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      const lines = createInterface({ input: bridge.stdout })[
        Symbol.asyncIterator
      ]();
      let ms = 0;
      async function tick(
        level: number,
        expected: WaterState["phase"],
        action = "sync",
        delta = 2000,
      ) {
        f.advance(delta);
        ms += delta;
        bridge.stdin.write(
          [
            ms,
            Number(level >= 1),
            Number(level === 2),
            Number(action === "leak"),
          ].join(" ") + "\n",
        );
        const line = await lines.next();
        assert.ok(!line.done);
        const state: WaterState = JSON.parse(line.value);
        assert.equal(state.phase, expected);
        assert.equal(state.drain, expected === "drain");
        assert.equal(state.fill, expected === "fill" && level !== 2);
        if (action === "disconnect") bridge.stdin.write('"disconnect"\n');
        else {
          const reply = await f.db.tx((sql) =>
            waterPoll(
              sql,
              kit,
              "Bearer " + key,
              { at: f.now, state, enabled: true },
              f.now,
            ),
          );
          bridge.stdin.write(
            JSON.stringify(action === "arm" ? "local_arm" : reply) + "\n",
          );
        }
        return state;
      }
      try {
        await tick(2, "locked", "arm");
        const { boot, ready } = await tick(2, "idle");
        assert.equal(ready, true);
        await f.api("admin", "unitWaterSave", kit, {
          revision: 1,
          settings: {
            commissioned: true,
            scheduled: false,
            days: 2,
            time: "10:00",
            drainSec: 30,
            fillSec: 40,
          },
        });
        await f.api("admin", "unitWaterStart", kit, {
          revision: 2,
          boot,
          request,
        });
        await tick(2, "idle");
        const s = await tick(
          1,
          "drain",
          outcome === "heartbeat_timeout" ? "disconnect" : "sync",
        );
        assert.equal(s.run, request);
        if (outcome === "done") {
          await tick(1, "drain");
          await tick(0, "settle");
          await tick(0, "fill");
          await tick(1, "fill");
          await tick(1, "fill");
          await tick(2, "fill");
          await tick(2, "done");
        } else {
          if (outcome === "stopped") {
            await f.api("admin", "unitWaterStop", kit);
            await tick(1, "drain");
          }
          const fault = await tick(
            1,
            "fault",
            outcome === "leak_2" ? "leak" : "sync",
            outcome === "heartbeat_timeout" ? 11000 : 2000,
          );
          assert.equal(fault.fault, outcome);
        }
        const { unit } = await f.api("admin", "unitWaterRead", kit);
        assert.equal(unit.history.length, 1);
        assert.equal(unit.history[0].id, request);
        assert.equal(
          unit.history[0].status,
          ["done", "stopped"].includes(outcome) ? outcome : "fault",
        );
        assert.equal(unit.canStart, false);
      } finally {
        bridge.stdin.end();
      }
    }
  },
);
