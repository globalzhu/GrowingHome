"""Hardware-free regression for explicit portions, offline stock and the legacy budget."""
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from datetime import datetime, timezone
import sqlite3

import pytest

from test_fleet import (FEEDER, NOW, command, config, feeding, meal, offline,
                        plan, request, send)


def portion(index, grams, preparation="automatic"):
    due = NOW + index * 60000
    row = meal(due, preparation)
    suffix = datetime.fromtimestamp(due / 1000, timezone.utc).strftime("-%H%M")
    return {**row, "id": row["id"] + suffix, "grams": grams}


def serve(row, now=NOW, version=1):
    return command(row["id"], "feed.dispense", FEEDER, version,
                   {"units": 1, "grams": row["grams"]}, now + 10000)


def test_six_regular_meals_and_five_snacks_have_distinct_durable_budgets(tmp_path):
    j, cfg = tmp_path / "gw", config()
    meals = [portion(i, grams) for i, grams in enumerate([1, 30, 40, 50, 60, 200])]
    assert send(j, request(cfg, schedule=plan(cfg, meals), remaining_g=500))
    now = NOW + 6 * 60000
    with ThreadPoolExecutor(max_workers=4) as pool:
        batches = list(pool.map(lambda _: offline(j, now), range(6)))
    expected = [(m["id"], {"status": "served", "units": 1, "grams": m["grams"]}) for m in meals]
    assert all(batch == expected for batch in batches)
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 6
        assert db.execute("select remaining_g from fleet_state").fetchone()[0] == 119
    v2 = config(2, now)
    reply = send(j, request(v2, serve(meals[0], now, 2), plan(v2, [])), now)
    assert reply[-1]["result"] == {"units": 1, "grams": 1}
    events = [m for m in reply if m.get("kind") == "offline_meal"]
    assert [(e["command_id"], e["grams"], e["version"]) for e in events] == [
        (m["id"], m["grams"], 2) for m in meals]
    conflict = serve(portion(0, 2), now, 2)
    assert send(j, request(v2, conflict), now)[-1]["result"]["cause"] == "id-conflict"
    assert send(j, request(v2, serve(portion(6, 1), now, 2)), now)[-1]["status"] == "rejected"
    for n in range(6):
        snack = command(f"snack-{n}", "treat.toss", FEEDER, 2,
                        {"units": 1, "grams": 50}, now + 10000)
        result = send(j, request(v2, snack), now)[-1]
        assert result["status"] == ("served" if n < 5 else "rejected")
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 11


def test_each_offline_draw_checks_updated_balance_and_stale_reconnect_waits_for_refill(tmp_path):
    j, cfg = tmp_path / "gw", config()
    first, second = portion(0, 35), portion(1, 16)
    assert send(j, request(cfg, schedule=plan(cfg, [first, second]), remaining_g=50, refill_ms=0))
    now = NOW + 60000
    assert [cid for cid, _ in offline(j, now)] == [first["id"]]
    retry = serve(second, now)
    blocked = send(j, request(cfg, retry, remaining_g=50, refill_ms=0), now)
    assert blocked[-1]["result"]["cause"] == "hopper-empty"
    assert blocked[1]["readings"]["remaining_g"] == 15
    assert send(j, request(cfg, retry, remaining_g=50), now)[-1]["result"]["cause"] == "hopper-empty"
    assert send(j, request(cfg, retry, remaining_g=45, refill_ms=now), now)[-1]["status"] == "served"
    assert not send(j, request(cfg, retry, remaining_g=50, refill_ms=0), now)
    with sqlite3.connect(j) as db:
        assert db.execute("select remaining_g from fleet_state").fetchone()[0] == 29
        assert db.execute("select count(*) from actions").fetchone()[0] == 2


def test_legacy_budget_manual_windows_and_signed_portion_are_not_interchangeable(tmp_path):
    j, cfg = tmp_path / "gw", config()
    assert send(j, request(cfg, feeding()))[-1]["result"] == {"units": 1}
    assert send(j, request(cfg, serve(portion(0, 1))))[-1]["status"] == "rejected"
    j = tmp_path / "custom"
    auto, wet, fresh = portion(0, 45), portion(1, 40, "wet"), portion(2, 30, "fresh")
    assert send(j, request(cfg, schedule=plan(cfg, [auto, wet, fresh])))
    assert send(j, request(cfg, serve(portion(0, 44))))[-1]["result"]["cause"] == "portion-mismatch"
    assert send(j, request(cfg, feeding(cid=auto["id"])))[-1]["status"] == "rejected"
    assert not send(j, request(cfg, schedule=plan(cfg, [portion(0, 44)], issued_ms=NOW)))
    now = NOW + 2 * 60000
    assert [cid for cid, _ in offline(j, now)] == [auto["id"]]
    for m in [wet, fresh]:
        assert send(j, request(cfg, serve(m, now)), now)[-1]["result"]["cause"] == "manual-meal"
    assert send(j, request(cfg, feeding(expires=now + 1000)), now)[-1]["status"] == "rejected"


@pytest.mark.parametrize("grams", [None, True, 0, -1, 201, 1.5, "20"])
def test_signed_malformed_portions_rejected_by_command_and_plan(tmp_path, grams):
    j, cfg = tmp_path / "gw", config()
    row = portion(0, grams)
    assert not send(j, request(cfg, schedule=plan(cfg, [row])))
    assert send(j, request(cfg, serve(row)))[-1]["status"] == "rejected"
    snack = command("bad", "treat.toss", FEEDER, params={"units": 1, "grams": 51})
    assert send(j, request(cfg, snack))[-1]["status"] == "rejected"


def test_plan_requires_unique_minute_ids_and_one_format_per_day(tmp_path):
    j, cfg = tmp_path / "gw", config()
    row = portion(0, 42)
    for meals in [[row, meal()], [row, row], [{**row, "due_ms": NOW + 1}],
                  [{**row, "id": portion(1, 42)["id"]}],
                  [portion(i, 5) for i in range(7)]]:
        assert not send(j, request(cfg, schedule=plan(cfg, meals)))
    assert send(j, request(cfg, serve(portion(1, 42))))[-1]["status"] == "rejected"


def test_online_ack_loss_and_offline_retry_share_stock_and_journal(tmp_path):
    j, cfg = tmp_path / "gw", config()
    first, second = portion(0, 30), portion(1, 21)
    snapshot = plan(cfg, [first, second])
    initial = request(cfg, serve(first), snapshot, remaining_g=50, refill_ms=0)
    assert send(j, initial)[-1]["status"] == "served"
    # Losing the cloud ACK must not restore the 30 grams, nor emit a new
    # disconnected report for an action already taken by the online path.
    assert send(j, initial)[-1]["result"] == {"units": 1, "grams": 30}
    assert offline(j, NOW + 60000) == [(first["id"], {"status": "served", "units": 1, "grams": 30})]
    with sqlite3.connect(j) as db:
        assert db.execute("select count(*) from offline_meals").fetchone()[0] == 0
        assert db.execute("select remaining_g from fleet_state").fetchone()[0] == 20
        assert db.execute("select count(*) from actions").fetchone()[0] == 1


def test_mqtt_signed_transport_supports_the_refill_epoch_and_custom_meal(tmp_path, monkeypatch):
    import json
    import mqtt_bridge
    from signed_message import pack, unpack
    from test_mqtt_bridge import KEY, PREFIX, connected, frame

    monkeypatch.setattr(mqtt_bridge, "now_ms", lambda: NOW)
    settings = {"GH_SITE_ID": "demo", "GH_GATEWAY_ID": "gw-hollow", "GH_GATEWAY_KEY": KEY,
                "GH_CONNECTION_ID": "connection", "GH_MQTT_PORT": "18883",
                "GH_GATEWAY_JOURNAL": str(tmp_path / "fleet-gw-hollow.sqlite")}
    bridge, client = connected(settings)
    wire = frame()
    signed_plan = unpack(wire["plan"], KEY)
    row = dict(portion(0, 37), device_id="meal-bin")
    wire["plan"] = pack(dict(signed_plan, meals=[row]), KEY)
    wire["refill_ms"] = 0
    payload = mqtt_bridge.encoded(wire, KEY)
    assert bridge.receive(PREFIX + "/config", payload)
    bridge.on_disconnect(client, None, None, None, None)
    bridge.check_offline()
    bridge.on_connect(client, None, None, SimpleNamespace(is_failure=False), None)
    packets = bridge.receive(PREFIX + "/config", payload)
    events = [unpack(unpack(json.loads(msg), KEY)["message"], KEY)
              for topic, msg, _ in packets if topic.endswith("/event")]
    assert [(m["command_id"], m["grams"]) for m in events] == [(row["id"], 37)]
