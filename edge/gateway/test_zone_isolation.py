"""Fault injection against two independently provisioned simulated gateways."""
import sqlite3

import pytest

from fleet import process
from schedule import run_offline
from signed_message import pack, unpack
from test_fleet import NOW, SITE, config, meal


def zone(name):
    gw, key = "gw-" + name, "sim-key-" + name
    root = f"gh/{SITE}/{gw}"
    cfg = config(gateway_id=gw, habitat_id=name, pet=name, topic=root + "/config")
    for dev in cfg["devices"]:
        dev["id"] = dev["id"].replace("hollow", name)
    feeder = cfg["devices"][0]["id"]
    cfg["streams"][0]["device_id"] = cfg["devices"][2]["id"]
    item = dict(meal(), pet=name, id=name + "-" + meal()["day"] + "-meal", device_id=feeder)
    plan = {k: cfg[k] for k in ("site_id", "gateway_id", "version", "issued_ms", "expires_ms")}
    plan.update(topic=root + "/schedule", meals=[item])
    packet = dict(config=pack(cfg, key), plan=pack(plan, key), fault="none",
                  remaining_g=100, capacity_g=1000)
    return gw, key, packet


@pytest.mark.parametrize("fault", ["leak", "absent", "jam"])
def test_independent_zones_during_cloud_outage(tmp_path, fault):
    a, b = tmp_path / "east.db", tmp_path / "west.db"
    ga, ka, pa = zone("east")
    gb, kb, pb = zone("west")
    response = process(dict(pa, fault=fault), ka, a, SITE, ga, NOW)
    alerts = [unpack(m, ka) for m in response["messages"]]
    kind = "interlock" if fault == "absent" else fault
    assert any(m.get("kind") == kind and m["active"] for m in alerts)
    assert process(pb, kb, b, SITE, gb, NOW)["messages"]
    # Neither a misrouted update nor a swapped journal may displace the valid plan.
    assert not process(pa, kb, b, SITE, gb, NOW)["messages"]
    assert not process(pa, ka, b, SITE, gb, NOW)["messages"]
    assert run_offline(a, ka, SITE, ga, "none", NOW) == []
    for tick in (NOW, NOW + 1000):
        result = run_offline(b, kb, SITE, gb, "none", tick)
        assert len(result) == 1 and result[0][1]["status"] == "served"
    for path, expected in ((a, (0, 100)), (b, (1, 80))):
        with sqlite3.connect(path) as db:
            assert db.execute("select (select count(*) from actions),remaining_g from fleet_state").fetchone() == expected


@pytest.mark.parametrize("invalid", [None, "unknown", 1001])
def test_corrupt_inventory_is_contained_in_its_zone(tmp_path, invalid):
    for name in ("east", "west"):
        gw, key, packet = zone(name)
        path = tmp_path / name
        assert process(packet, key, path, SITE, gw, NOW)["messages"]
        if name == "east":
            with sqlite3.connect(path) as db:
                db.execute("update fleet_state set remaining_g=?", (invalid,))
            assert run_offline(path, key, SITE, gw, "none", NOW) == []
            with sqlite3.connect(path) as db:
                assert db.execute("select count(*) from actions").fetchone() == (0,)
        else:
            assert run_offline(path, key, SITE, gw, "none", NOW)[0][1]["status"] == "served"
