"""Cross-restart and protocol checks for the local, hardware-free gateway."""
import concurrent.futures
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest

from fleet import process
from schedule import run_offline
from signed_message import pack, unpack

NOW = 1796659200000
HOUR = 3600000
KEY = "simulated-credential"
SITE, GW, PET = "demo", "gw-hollow", "juniper"
ROOT = f"gh/{SITE}/{GW}"
FEEDER, SENSOR, CAMERA = "hollow-bin", "hollow-room", "hollow-cam"


def config(version=1, issued=NOW - 1000, **change):
    return {
        "topic": ROOT + "/config", "site_id": SITE, "gateway_id": GW,
        "habitat_id": "hollow", "version": version, "pet": PET, "maintenance": False,
        "issued_ms": issued, "expires_ms": issued + 48 * HOUR,
        "devices": [
            {"type": "feeder", "id": FEEDER,
             "capabilities": ["feed.dispense", "treat.toss", "hopper.level"]},
            {"type": "sensor", "id": SENSOR, "capabilities": ["env.read"]},
            {"type": "camera", "id": CAMERA, "capabilities": ["camera.preset"]},
            {"type": "speaker", "id": "hollow-speaker", "capabilities": ["speaker.play"]},
        ],
        "streams": [{"id": "view-wide", "device_id": CAMERA, "source": "wide",
                     "enabled": True, "is_default": True}],
        **change,
    }


def meal(at=NOW, preparation="automatic"):
    day = datetime.fromtimestamp(at / 1000, timezone.utc).date().isoformat()
    return {"id": f"{PET}-{day}-meal", "pet": PET, "day": day, "due_ms": at,
            "preparation": preparation, "device_id": FEEDER}


def plan(cfg, meals=None, **change):
    meta = {k: cfg[k] for k in ("site_id", "gateway_id", "version", "issued_ms", "expires_ms")}
    return {**meta, "topic": ROOT + "/schedule", "meals": [meal()] if meals is None else meals, **change}


def command(cid="read-1", cap="env.read", device=SENSOR, version=1, params=None, expires=NOW + 15000):
    return {"topic": f"{ROOT}/{device}/cmd", "command_id": cid, "version": version,
            "capability": cap, "params": {} if params is None else params, "expires_at": expires}


def feeding(version=1, cid=None, **kw):
    return command(cid or meal()["id"], "feed.dispense", FEEDER, version, {"units": 1}, **kw)


def request(cfg, cmd=None, schedule=None, **kw):
    req = {"config": pack(cfg, KEY), "fault": "none", "remaining_g": 359, "capacity_g": 1000, **kw}
    if cmd is not None:
        req["command"] = pack(cmd, KEY)
    if schedule is not None:
        req["plan"] = pack(schedule, KEY)
    return req


def send(j, req, now=NOW, site=SITE, gw=GW):
    reply = process(req, KEY, j, site, gw, now)
    result = [unpack(m, KEY) for m in reply["messages"]]
    for m in result:
        assert m["topic"].startswith(ROOT + "/")
        assert m["ts_ms"] == now and type(m["seq"]) is int and m["seq"] > 0
    return result


def offline(j, now=NOW, fault="none"):
    return run_offline(j, KEY, SITE, GW, fault, now)


def events(batch):
    return [(m["kind"], m["active"]) for m in batch if m["topic"].endswith("/event")]


def test_read_idempotency_sequence_and_conflicting_ids(tmp_path):
    j, cfg = tmp_path / "gw", config()
    cmd = command("level-1", "hopper.level", FEEDER)
    first = send(j, request(cfg, cmd))
    second = send(j, request(cfg, {**cmd, "expires_at": NOW + 30000}, remaining_g=80), NOW + 1)
    batch = first + second
    assert [m["seq"] for m in batch] == list(range(1, len(batch) + 1))
    assert first[-1]["topic"] == f"{ROOT}/{FEEDER}/ack"
    assert first[-1]["status"] == "ok"
    assert first[-1]["result"] == second[-1]["result"] == {
        "level_percent": 35, "remaining_g": 359, "capacity_g": 1000}
    assert second[1]["readings"] == {"remaining_g": 80, "capacity_g": 1000}
    conflict = send(j, request(cfg, command("level-1")))[-1]
    assert conflict["result"]["cause"] == "id-conflict"
    assert send(j, request(cfg, command()))[-1]["result"]["temperature_c"] == 25
    assert send(j, request(cfg, command("bad", params={"units": 1})))[-1]["status"] == "rejected"
    assert send(j, request(cfg, command("stale", version=2)))[-1]["result"]["cause"] == "version"
    assert send(j, request(cfg, command("late", expires=NOW)))[-1]["result"]["cause"] == "expiry"
    assert send(j, request(cfg, command("over", expires=NOW + 60001)))[-1]["status"] == "rejected"
    assert send(j, request(cfg, command("illegal", "speaker.play", "hollow-speaker")))[-1]["status"] == "rejected"
    assert send(j, request(cfg, command("wrong", "env.read", FEEDER)))[-1]["status"] == "rejected"
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 0
        assert db.execute("select count(*) from fleet_commands").fetchone()[0] == 2


def test_reject_tamper_foreign_routes_and_device_config_rollback(tmp_path):
    j, cfg = tmp_path / "gw", config()
    req = request(cfg, command(), plan(cfg))
    for field in ("config", "command", "plan"):
        corrupt = {**req, field: {**req[field], "sig": "0" * 64}}
        assert not send(j, corrupt)
        assert not send(j, {**req, field: {"payload": "bad", "sig": "!"}})
    assert not send(j, req, site="other")
    assert not send(j, req, gw="another")
    assert not send(j, request(cfg, command(device="unknown")))
    for invalid in [
        {"topic": "gh/another/gw-hollow/config"}, {"version": True}, {"version": 0},
        {"expires_ms": NOW}, {"expires_ms": NOW + HOUR * 48}, {"issued_ms": NOW + 1},
        {"devices": [*cfg["devices"], cfg["devices"][0]]}, {"site_id": "bad/slash"},
        {"streams": [{**cfg["streams"][0], "device_id": FEEDER}]},
        {"streams": [{**cfg["streams"][0], "source": "http://example.test"}]},
        {"streams": [], "devices": [{"id": "sensor-test", "type": "sensor", "capabilities": ["feed.dispense"]}]},
    ]:
        assert not send(j, request({**cfg, **invalid}))
    assert send(j, req)[0]["seq"] == 1
    assert not send(j, request(config(maintenance=True)))
    newer = config(2, NOW, maintenance=True)
    assert send(j, request(newer))[0]["version"] == 2
    assert not send(j, req)
    assert not send(j, request(config(2, NOW - 1, maintenance=True)))
    assert send(j, request(config(2, NOW + 1, maintenance=True)), NOW + 1)
    assert offline(j) == []


def test_empty_habitat_and_maintenance_allow_only_read_tests(tmp_path):
    j = tmp_path / "gw"
    empty = config(pet=None, devices=[], streams=[])
    first = send(j, request(empty, schedule=plan(empty, [])))
    assert len(first) == 1 and first[0]["online"]
    sensor = config(2, pet=None, devices=[config()["devices"][1]], streams=[])
    assert send(j, request(sensor, command(version=2)))[-1]["status"] == "ok"
    for n, cfg in enumerate((config(3, pet=None), config(4, maintenance=True)), start=3):
        assert send(j, request(cfg, feeding(n)))[-1]["status"] == "rejected"
        assert send(j, request(cfg, command("read-" + str(n), version=n)))[-1]["status"] == "ok"
        assert offline(j) == []


def test_change_only_events_and_offline_does_not_accept_config(tmp_path):
    j, cfg = tmp_path / "gw", config()
    assert not events(send(j, request(cfg)))
    seq = []
    for fault, expected in [("leak", ["interlock", "leak"]), ("jam", ["jam"]),
                            ("absent", ["interlock"]), ("stream_down", ["stream_down"])]:
        changes = send(j, request(cfg, fault=fault))
        assert sorted(events(changes)) == [(k, True) for k in expected]
        assert not events(send(j, request(cfg, fault=fault)))
        clear = send(j, request(cfg))
        assert sorted(events(clear)) == [(k, False) for k in expected]
        seq.extend(m["seq"] for m in changes + clear)
    assert seq == sorted(set(seq))
    lost = send(j, request(config(2), command(), fault="offline"))
    assert len(lost) == 1 and lost[0]["online"] is False
    with sqlite3.connect(j) as db:
        assert db.execute("select version from fleet_state").fetchone()[0] == 1
    recovered = send(j, request(config(2), command("retry", version=2)))
    assert recovered[0]["online"] and recovered[0]["seq"] > lost[0]["seq"]
    assert recovered[-1]["status"] == "ok"


@pytest.mark.parametrize("reason", ["maintenance", "local-offline", "offline", "jam", "leak", "stream_down",
                                    "absent", "wet", "fresh", "empty", "late", "early", "expired"])
def test_disconnected_vetoes(tmp_path, reason):
    j, cfg = tmp_path / "gw", config(maintenance=reason == "maintenance")
    prep = reason if reason in ("wet", "fresh") else "automatic"
    fault = reason if reason in ("leak", "stream_down", "jam", "absent") else "none"
    assert send(j, request(cfg, schedule=plan(cfg, [meal(preparation=prep)]),
                           fault=fault, remaining_g=19 if reason == "empty" else 1000))
    if reason == "offline":
        send(j, request(cfg, fault="offline"))
    at = {"late": NOW + 1800000, "early": NOW - 1, "expired": NOW + HOUR * 48}.get(reason, NOW)
    assert offline(j, at, "offline" if reason == "local-offline" else "none") == []
    if prep != "automatic":
        # The cloud now omits that meal because it has moved to the keeper queue.
        upgraded = config(2, NOW)
        assert send(j, request(upgraded, feeding(2), plan(upgraded, [])))[-1]["status"] == "rejected"
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 0


def test_schedule_rejects_stale_duplicate_foreign_or_forged_meals(tmp_path):
    j, cfg = tmp_path / "gw", config()
    for change in ({"day": "2026-12-08"}, {"id": "foreign"}, {"pet": "moss"},
                   {"device_id": SENSOR}, {"preparation": "snack"}, {"due_ms": True},
                   {"due_ms": cfg["expires_ms"]}):
        assert not send(j, request(cfg, schedule=plan(cfg, [{**meal(), **change}])))
    for invalid in (plan(cfg, [meal(), meal()]), plan(cfg, version=99),
                    plan(cfg, expires_ms=NOW + 48 * HOUR), plan(cfg, gateway_id="foreign")):
        assert not send(j, request(cfg, schedule=invalid))
    # Only the newest signed schedule with this version is authoritative.
    assert send(j, request(cfg, schedule=plan(cfg)))
    updated = plan(cfg, [], issued_ms=NOW - 5)
    assert send(j, request(cfg, schedule=updated))
    assert not send(j, request(cfg, schedule=plan(cfg)))
    assert not send(j, request(cfg, schedule=plan(cfg, issued_ms=NOW - 5)))
    assert offline(j) == []
    assert send(j, request(cfg, schedule=plan(cfg, issued_ms=NOW)))
    with sqlite3.connect(j) as db:
        db.execute("update fleet_state set plan=?", (json.dumps(pack(plan(cfg), KEY)),))
    assert offline(j) == []


def test_once_across_restarts_concurrent_ticks_version_changes_and_72h_reconciliation(tmp_path):
    j, cfg = tmp_path / "gw", config()
    assert send(j, request(cfg, schedule=plan(cfg)))
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        runs = list(pool.map(lambda _: offline(j), range(6)))
    assert all(run == [(meal()["id"], {"status": "served", "units": 1})] for run in runs)
    with sqlite3.connect(j) as db:
        assert db.execute("select remaining_g from fleet_state").fetchone()[0] == 339
        assert db.execute("select count(*) from actions").fetchone()[0] == 1
        assert db.execute("select count(*) from offline_meals").fetchone()[0] == 1
    seen = []
    for i, age in enumerate([1, 2, 71 * HOUR, 72 * HOUR], start=2):
        cfg = config(i, NOW + age, maintenance=True)
        response = send(j, request(cfg, feeding(i, expires=NOW + age + 1000), plan(cfg, [])), NOW + age)
        assert response[-1]["status"] == "served"
        notices = [m for m in response if m.get("kind") == "offline_meal"]
        if age < 72 * HOUR:
            assert len(notices) == 1
            e = notices[0]
            assert e["served_ms"] == NOW and e["command_id"] == meal()["id"]
            assert e["topic"] == ROOT + "/" + FEEDER + "/event"
            assert e["units"] == 1 and e["version"] == i
            seen.append(e["seq"])
        else:
            assert not notices
    assert len(set(seen)) == 3
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 1


def test_jam_does_not_dispatch_again_or_create_offline_proof(tmp_path):
    j, cfg = tmp_path / "gw", config()
    ack = send(j, request(cfg, feeding(), plan(cfg), fault="jam"))[-1]
    assert ack["status"] == "uncertain"
    next_cfg = config(2, NOW)
    assert send(j, request(next_cfg, feeding(2), plan(next_cfg)))[-1]["status"] == "uncertain"
    assert offline(j)[0][1]["status"] == "uncertain"
    assert not events(send(j, request(next_cfg)))
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 1
        assert db.execute("select count(*) from offline_meals").fetchone()[0] == 0


def test_cli_uses_the_same_journal_and_signed_wire_bytes(tmp_path):
    now = time.time_ns() // 1000000
    cfg = config(issued=now - 1000)
    dinner = meal(at=now)
    env = {**os.environ, "GH_SITE_ID": SITE, "GH_GATEWAY_ID": GW, "GH_GATEWAY_KEY": KEY,
           "GH_GATEWAY_JOURNAL": str(tmp_path / "fleet.sqlite")}

    def cli(script, data):
        result = subprocess.run([sys.executable, str(Path(__file__).with_name(script))],
                                input=json.dumps(data), capture_output=True, text=True,
                                env=env, timeout=5, check=True)
        return json.loads(result.stdout)

    packet = request(cfg, schedule=plan(cfg, [dinner]))
    response = cli("fleet.py", packet)
    assert unpack(response["messages"][0], KEY)["online"]
    completed = cli("offline.py", {"fault": "none", "now_ms": now})["results"]
    assert completed == [{"command_id": dinner["id"], "status": "served", "units": 1}]
    proof = [unpack(m, KEY) for m in cli("fleet.py", packet)["messages"]]
    assert proof[-1]["kind"] == "offline_meal"
    assert proof[-1]["command_id"] == dinner["id"]


def test_provisioned_journal_rejects_legacy_write_and_ambiguous_ownership(tmp_path):
    from adapter import execute

    j = tmp_path / "gw"
    cfg = config(maintenance=True)
    assert send(j, request(cfg))
    cmd = pack({"command_id": "legacy", "pet": PET, "capability": "feed.dispense",
                "params": {"units": 1}, "expires_at": NOW + 1000}, KEY)
    assert execute(cmd, KEY, j, "none", NOW)["status"] == "rejected"
    duplicate = {**cfg["devices"][0], "id": "extra-feeder"}
    assert not send(j, request(config(2, devices=[*cfg["devices"], duplicate])))
    assert not send(j, request(config(), fault="offline"))
    assert not send(j, request(cfg, capacity_g=10, remaining_g=9))
    assert not send(j, request(cfg, remaining_g=1001))
    assert not send(j, request(cfg, remaining_g=True))
    malformed = {**request(cfg, fault="offline"), "plan": {"payload": "", "sig": "x"}}
    assert not send(j, malformed)


def test_second_day_autonomous_meal_checks_local_inventory_and_never_schedules_treats(tmp_path):
    cfg, j = config(), tmp_path / "gw"
    schedule = plan(cfg, [meal(), meal(NOW + 24 * HOUR)])
    assert send(j, request(cfg, schedule=schedule, remaining_g=39))
    assert offline(j)[0][1]["status"] == "served"
    assert offline(j, NOW + 24 * HOUR) == []
    j2 = tmp_path / "other"
    assert send(j2, request(cfg, schedule=schedule, remaining_g=40))
    assert offline(j2)[0][1]["status"] == "served"
    assert offline(j2, NOW + 24 * HOUR)[0][1]["status"] == "served"
    with sqlite3.connect(j2) as db:
        assert db.execute("select remaining_g from fleet_state").fetchone()[0] == 0
        assert db.execute("select cap,count(*) from actions group by cap").fetchall() == [("feed.dispense", 2)]


def test_import_only_the_signed_residents_legacy_actions_once(tmp_path):
    from adapter import execute

    legacy, j = tmp_path / "edge.sqlite", tmp_path / f"fleet-{GW}.sqlite"

    def legacy_action(cid, pet=PET, cap="treat.toss", fault="none"):
        cmd = {"command_id": cid, "capability": cap, "params": {"units": 1},
               "pet": pet, "expires_at": NOW + 5000}
        return execute(pack(cmd, KEY), KEY, legacy, fault, NOW)

    assert legacy_action(meal()["id"], cap="feed.dispense")["status"] == "served"
    assert legacy_action("other-resident", "moss")["status"] == "served"
    assert legacy_action("jammed", fault="jam")["status"] == "uncertain"
    for n in range(4):
        assert legacy_action(f"treat-{n}")["status"] == "served"
    before = legacy.read_bytes()
    cfg = config()
    incoming = request(cfg, feeding(), plan(cfg))
    assert not send(j, {**incoming, "config": pack(cfg, "wrong-key")})
    assert not j.exists()
    first = send(j, incoming)
    assert first[-1]["status"] == "served"
    assert not events(first)
    assert offline(j)[0][1]["status"] == "served"
    assert legacy.read_bytes() == before
    jammed = command("jammed", "treat.toss", FEEDER, 1, {"units": 1})
    assert send(j, request(cfg, jammed))[-1]["status"] == "uncertain"
    blocked = send(j, request(cfg, {**jammed, "command_id": "one-too-many"}))[-1]
    assert blocked["result"]["cause"] == "local-safety"
    # A later edit of the source cannot re-import a different outcome.
    with sqlite3.connect(legacy) as old:
        old.execute("delete from actions where pet=?", (PET,))
    assert send(j, incoming)[-1]["status"] == "served"
    with sqlite3.connect(j) as db:
        assert db.execute("select pet,copied from legacy_action_imports").fetchall() == [(PET, 6)]
        assert db.execute("select distinct pet from actions").fetchall() == [(PET,)]
        assert db.execute("select count(*) from offline_meals").fetchone()[0] == 0
        assert db.execute("select remaining_g from fleet_state").fetchone()[0] == 359


def test_legacy_import_fails_closed_on_external_symlink_or_corrupt_budget(tmp_path):
    legacy, j = tmp_path / "edge.sqlite", tmp_path / f"fleet-{GW}.sqlite"
    original = tmp_path / "unrelated.sqlite"
    original.write_bytes(b"not-a-database")
    legacy.symlink_to(original)
    packet = request(config(), feeding())
    assert not send(j, packet)
    assert original.read_bytes() == b"not-a-database"
    legacy.unlink()
    with sqlite3.connect(legacy) as old:
        old.execute("create table actions(id text,pet text,cap text,day text,ts real,result text)")
        old.execute("insert into actions values(?,?,?,?,?,?)",
                    ("past", PET, "feed.dispense", "2026-12-07", NOW / 1000, "not json"))
    assert not send(j, packet)
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 0
        assert db.execute("select count(*) from fleet_state").fetchone()[0] == 0


def test_offline_window_cannot_consume_the_next_days_budget(tmp_path):
    j, cfg = tmp_path / "gw", config()
    midnight = ((NOW // (24 * HOUR)) + 1) * 24 * HOUR
    assert send(j, request(cfg, schedule=plan(cfg, [meal(midnight - 5000)])))
    assert offline(j, midnight) == []
