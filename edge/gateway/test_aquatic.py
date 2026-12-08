"""Simulated signed packets only. No live actuator, animal or power test."""
import sqlite3

import pytest

from test_fleet import (FEEDER, NOW, command, config, feeding, offline, plan,
                        request, send)
from test_portions import portion, serve


def turtle(**changes):
    return dict(kind="turtle", id="approval-one", tank="test-water",
                device_id=FEEDER, device_revision=1, quantity=1, revision=1,
                zone_id="test-zone", species="fixture", stage="juvenile",
                binding_id="test-recipe", approved_ms=NOW - 5000, valid_until_ms=None,
                menu=[{"time": "16:00", "grams": 7}]) | changes


@pytest.mark.parametrize("kind", ["fish", "observe"])
def test_no_rounding_legacy_or_downgrade_on_guarded_gateway(tmp_path, kind):
    journal = tmp_path / "edge"
    cfg = config(aquatic={"kind": kind})
    assert send(journal, request(cfg, schedule=plan(cfg, [])))
    for cmd in (feeding(), serve(portion(0, 1)),
                command("fine", "feed.dispense", FEEDER, 1, {"units": 1, "amount_mg": 5}),
                command("snack", "treat.toss", FEEDER, 1, {"units": 1})):
        assert send(journal, request(cfg, cmd))[-1]["status"] == "rejected"
    for meal in (portion(0, 10), portion(0, .3)):
        assert not send(journal, request(cfg, schedule=plan(cfg, [meal])))
    assert not send(journal, request(config(2, NOW), feeding()))
    assert not offline(journal)
    with sqlite3.connect(journal) as db:
        assert db.execute("select count(*) from actions").fetchone() == (0,)


def test_signed_turtle_requires_exact_current_calibrated_slot(tmp_path):
    journal = tmp_path / "edge"
    meal = portion(0, 7)
    time = meal["id"][-4:-2] + ":" + meal["id"][-2:]
    care = turtle(menu=[{"time": time, "grams": 7}])
    cfg = config(aquatic=care)
    assert send(journal, request(cfg, serve(meal)))[-1]["status"] == "rejected"
    assert not send(journal, request(cfg, schedule=plan(cfg, [portion(0, 8)])))
    assert send(journal, request(cfg, schedule=plan(cfg, [meal])))
    assert send(journal, request(cfg, serve(portion(0, 8))))[-1]["status"] == "rejected"
    assert offline(journal, fault="leak") == []
    assert offline(journal, fault="absent") == []
    assert offline(journal) == [(meal["id"], {"status": "served", "units": 1, "grams": 7})]
    assert send(journal, request(cfg, serve(meal)))[-1]["status"] == "served"
    for bad in ({"quantity": 0}, {"revision": 0}, {"device_id": "wrong-device"},
                {"stage": "unknown"}, {"menu": [{"time": time, "grams": 0.4}]}):
        assert not send(journal, request(config(2, NOW, aquatic=care | bad)))
    changed = config(2, NOW, aquatic={"kind": "observe"})
    assert send(journal, request(changed, schedule=plan(changed, [])))
    assert not send(journal, request(cfg, serve(meal)))
    assert send(journal, request(changed, serve(meal, version=2)))[-1]["status"] == "rejected"
    assert offline(journal) == []
    with sqlite3.connect(journal) as db:
        assert db.execute("select count(*) from actions").fetchone() == (1,)
        assert db.execute("select count(*) from aquatic_permits").fetchone() == (0,)


def test_signed_stop_supersedes_scheduled_turtle_on_restart(tmp_path):
    journal = tmp_path / "edge"
    meal = portion(1, 7)
    at = meal["id"][-4:-2] + ":" + meal["id"][-2:]
    cfg = config(aquatic=turtle(menu=[{"time": at, "grams": 7}]))
    assert send(journal, request(cfg, schedule=plan(cfg, [meal])))
    assert send(journal, request(cfg, serve(meal)))[-1]["status"] == "rejected"
    stopped = config(2, NOW, aquatic=cfg["aquatic"], maintenance=True)
    assert send(journal, request(stopped, schedule=plan(stopped, [])))
    assert not offline(journal, NOW + 60000)
    assert not send(journal, request(cfg, schedule=plan(cfg, [meal])), NOW + 60000)
    with sqlite3.connect(journal) as db:
        assert db.execute("select count(*) from actions").fetchone() == (0,)


def test_no_plan_may_outlive_calibration(tmp_path):
    meal = portion(0, 7)
    tm = meal["id"][-4:-2] + ":" + meal["id"][-2:]
    cfg = config(aquatic=turtle(menu=[{"time": tm, "grams": 7}], valid_until_ms=NOW + 1))
    journal = tmp_path / "edge"
    assert not send(journal, request(cfg, schedule=plan(cfg, [meal])))
    assert send(journal, request(cfg, serve(meal)))[-1]["status"] == "rejected"


def test_reconnect_does_not_backfill_a_missed_meal(tmp_path):
    meal = portion(0, 7)
    tm = meal["id"][-4:-2] + ":" + meal["id"][-2:]
    cfg = config(2, NOW + 1000, aquatic=turtle(menu=[{"time": tm, "grams": 7}]))
    journal = tmp_path / "edge"
    assert send(journal, request(cfg, schedule=plan(cfg, [meal])), NOW + 1000)
    assert not offline(journal, NOW + 2000)
    with sqlite3.connect(journal) as db:
        assert db.execute("select count(*) from actions").fetchone() == (0,)
