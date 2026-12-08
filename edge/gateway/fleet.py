"""Signed fleet CLI for the simulator. Communicates over stdin/stdout only."""
import json
import math
import stat
from datetime import datetime, timezone
from pathlib import Path
import os
import sqlite3
import sys
import time

from adapter import CAPS, feed, portion, reject, replay
from fleet_state import (COMMAND_ID, cache_key, check, check_revision, configuration, exact,
                         install, integer, transaction)
from schedule import store, validate
from signed_message import pack, unpack

FAULTS = ("none", "offline", "jam", "leak", "stream_down", "absent")


def import_legacy_actions(db, journal, cfg, now):
    """Upgrade a local demo in place without reopening its old action budget.

    Only the signed resident's rows in the simulator's fixed sibling database
    are considered. Imported actions are already accounted for, never events.
    """
    pet = cfg["pet"]
    target = Path(journal)
    if not pet or target.name != f"fleet-{cfg['gateway_id']}.sqlite":
        return
    db.execute("""create table if not exists legacy_action_imports(
               pet text primary key,copied integer not null,applied_ms integer not null)""")
    if db.execute("select 1 from legacy_action_imports where pet=?", (pet,)).fetchone():
        return
    source = target.parent.resolve() / "edge.sqlite"
    try:
        info = source.lstat()
    except FileNotFoundError:
        return
    check(stat.S_ISREG(info.st_mode) and not target.samefile(source))
    old = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=1)
    copied = 0
    try:
        old.execute("pragma query_only=on")
        old.execute("pragma trusted_schema=off")
        old.execute("begin")
        schema = old.execute("select type from sqlite_schema where name='actions'").fetchone()
        if schema:
            check(schema == ("table",))
            for cid, cap, day, stamp, raw in old.execute(
                """select id,cap,day,ts,result from actions
                   where pet=? and cap in ('feed.dispense','treat.toss')""", (pet,)
            ):
                check(isinstance(cid, str) and COMMAND_ID.fullmatch(cid))
                check(type(stamp) in (float, int) and math.isfinite(stamp) and stamp >= 0)
                check(datetime.fromtimestamp(stamp, timezone.utc).date().isoformat() == day)
                check(isinstance(raw, str))
                ack = json.loads(raw)
                check(isinstance(ack, dict))
                core = ack.copy()
                if "grams" in core:
                    check(portion(cap, {"units": 1, "grams": core.pop("grams")}) is not None)
                check(core == {"status": "uncertain", "cause": "jam"} or
                      (core == {"status": "served", "units": 1} and type(core["units"]) is int))
                existing = db.execute("select pet,cap,result from actions where id=?", (cid,)).fetchone()
                if existing:
                    check(existing[:2] == (pet, cap) and json.loads(existing[2]) == ack)
                    continue
                db.execute("insert into actions values(?,?,?,?,?,?)",
                           (cid, pet, cap, day, stamp, json.dumps(ack)))
                copied += 1
    finally:
        old.close()
    db.execute("insert into legacy_action_imports values(?,?,?)", (pet, copied, now))


def command_device(cmd, cfg):
    exact(cmd, "topic command_id version capability params expires_at")
    check(isinstance(cmd["command_id"], str) and COMMAND_ID.fullmatch(cmd["command_id"]))
    check(integer(cmd["version"], 1) and isinstance(cmd["capability"], str))
    check(isinstance(cmd["params"], dict) and integer(cmd["expires_at"]))
    for device in cfg["devices"]:
        if cmd["topic"] == f"gh/{cfg['site_id']}/{cfg['gateway_id']}/{device['id']}/cmd":
            return device
    raise ValueError("Unbound command")


def readings(device, fault, remaining, capacity):
    caps = device["capabilities"]
    if "env.read" in caps:
        return {"temperature_c": 25, "humidity_percent": 58, "leak": fault == "leak",
                "low_water": False, "interlock": fault in ("leak", "absent")}
    if "hopper.level" in caps:
        return {"remaining_g": remaining, "capacity_g": capacity}
    if device["type"] == "camera":
        return {"stream_online": fault != "stream_down"}
    return {}


def events(db, device, fault):
    did = device["id"]
    previous = {row[0] for row in db.execute("select kind from fleet_events where device=?", (did,))}
    active = set()
    if device["type"] == "sensor" and fault == "leak":
        active.add("leak")
    if device["type"] == "sensor" and fault in ("leak", "absent"):
        active.add("interlock")
    if device["type"] == "camera" and fault == "stream_down":
        active.add("stream_down")
    if device["type"] == "feeder" and fault == "jam":
        active.add("jam")
    for kind in sorted(previous ^ active):
        if kind in active:
            db.execute("insert into fleet_events values(?,?)", (did, kind))
        else:
            db.execute("delete from fleet_events where device=? and kind=?", (did, kind))
        yield {"kind": kind, "active": kind in active}


def handle_command(db, cfg, device, cmd, fault, now, remaining, capacity):
    cid, cap, params = cmd["command_id"], cmd["capability"], cmd["params"]
    if cap not in device["capabilities"]:
        return reject("capability")
    if cap in CAPS and "aquatic" in cfg:
        care = cfg["aquatic"]
        # No mg conversion, fallback portions, anonymous or out-of-plan commands.
        if (care["kind"] != "turtle" or cap != "feed.dispense" or cfg["maintenance"]
                or (care["valid_until_ms"] is not None and now >= care["valid_until_ms"])
                or cmd["version"] != cfg["version"] or portion(cap, params) is None
                or "grams" not in params or device["id"] != care["device_id"]):
            return reject("aquatic-hold")
        permit = db.execute("""select due_ms from aquatic_permits where id=? and version=?
                             and device=? and grams=? and authorization=? and expires_ms>?""",
                            (cid, cfg["version"], device["id"], params["grams"], care["id"], now)).fetchone()
        if not permit or not permit[0] <= now < permit[0] + 1800000:
            return reject("aquatic-hold")
    if cap in CAPS:
        # An acknowledged portion (including a jam with an unknown outcome)
        # remains final across lease renewals, maintenance and version changes.
        prior = db.execute("select pet,cap,result from actions where id=?", (cid,)).fetchone()
        if prior:
            return replay(prior, cfg["pet"], cap, params)
    if cmd["version"] != cfg["version"]:
        return reject("version")
    key = cache_key(cmd)
    old = db.execute("select fingerprint,result from fleet_commands where id=?", (cid,)).fetchone()
    if old:
        return json.loads(old[1]) if old[0] == key else reject("id-conflict")
    if not now < cmd["expires_at"] <= now + 60000:
        return reject("expiry")
    if cap in ("env.read", "hopper.level") and not params:
        if db.execute("select 1 from actions where id=?", (cid,)).fetchone():
            return reject("id-conflict")
        result = {"status": "ok", **readings(device, fault, remaining, capacity)}
        if cap == "hopper.level":
            result["level_percent"] = remaining * 100 // capacity
    elif cap in CAPS:
        if not cfg["pet"] or cfg["maintenance"]:
            return reject("local-safety")
        if db.execute("select 1 from manual_meals where id=?", (cid,)).fetchone():
            return reject("manual-meal")
        grams = portion(cap, params)
        if grams is None:
            return reject("capability")
        planned = db.execute("select grams from meal_portions where id=?", (cid,)).fetchone()
        if planned and (cap != "feed.dispense" or planned[0] != params.get("grams")):
            return reject("portion-mismatch")
        if remaining < grams:
            return reject("hopper-empty")
        result = feed(db, dict(cmd, pet=cfg["pet"]), fault, now)
    else:
        return reject("capability")
    # Transient vetoes are not irrevocable acknowledgements. A successful read
    # or a possibly completed action retains the first outcome across restarts.
    if result["status"] in ("ok", "served", "uncertain"):
        db.execute("insert into fleet_commands values(?,?,?,?)", (cid, key, json.dumps(result), now))
    return result


def process(request, key, journal, site, gateway, now):
    """An invalid signature or route never receives an authenticated reply."""
    try:
        check(isinstance(request, dict) and "config" in request and integer(now))
        cfg = configuration(request["config"], key, site, gateway, now)
        fault = request.get("fault")
        remaining, capacity = request.get("remaining_g"), request.get("capacity_g")
        check(fault in FAULTS and integer(remaining) and integer(capacity, 100) and remaining <= capacity <= 100000)
        cmd = unpack(request["command"], key) if "command" in request else None
        device = command_device(cmd, cfg) if cmd is not None else None
        prefix = f"gh/{site}/{gateway}"
        messages = []
        with transaction(journal, site, gateway) as db:
            seq, = db.execute("select seq from fleet_state").fetchone()

            def emit(topic, **data):
                nonlocal seq
                seq += 1
                messages.append(pack({"topic": prefix + "/" + topic, "ts_ms": now, "seq": seq,
                                      "version": cfg["version"], **data}, key))

            if fault == "offline":
                # Simulated last will only. Never acknowledge or install a new version.
                check_revision(db, cfg)
                if "plan" in request:
                    validate(request["plan"], key, cfg, now)
                db.execute("update fleet_state set fault='offline'")
                emit("status", online=False)
            else:
                install(db, cfg, request["config"])
                if "plan" in request:
                    store(db, request["plan"], key, cfg, now)
                import_legacy_actions(db, journal, cfg, now)
                # The first reconnect snapshot may predate several disconnected
                # servings. Only a completed refill can raise the local balance.
                previous = db.execute("""select e.pet,e.refill_ms,f.remaining_g
                                        from stock_epoch e join fleet_state f using(singleton)""").fetchone()
                if "refill_ms" in request or previous:
                    epoch = request.get("refill_ms", previous[1] if previous else 0)
                    check(integer(epoch) and epoch <= now + 2000)
                    if previous and previous[0] == cfg["pet"]:
                        check(epoch >= previous[1])
                        if epoch == previous[1]:
                            remaining = min(remaining, previous[2])
                    db.execute("insert or replace into stock_epoch values(1,?,?)", (cfg["pet"], epoch))
                db.execute("update fleet_state set fault=?,remaining_g=?,capacity_g=?",
                           (fault, remaining, capacity))
                emit("status", online=True)
                for d in cfg["devices"]:
                    emit(d["id"] + "/telemetry", online=True,
                         readings=readings(d, fault, remaining, capacity))
                    for event in events(db, d, fault):
                        emit(d["id"] + "/event", **event)
                # Re-publish until the 72-hour reconciliation horizon. The
                # command ID, not the ever-increasing transport sequence, is
                # the cloud ledger's stable identity for this serving.
                db.execute("delete from offline_meals where served_ms<=?", (now - 72 * 3600000,))
                bound = {d["id"] for d in cfg["devices"] if "feed.dispense" in d["capabilities"]}
                for cid, did, served, raw in db.execute(
                    """select o.id,o.device,o.served_ms,a.result from offline_meals o
                       join actions a on a.id=o.id where a.pet=? and o.served_ms<=?
                       order by o.served_ms,o.id""", (cfg["pet"], now)
                ):
                    if did in bound:
                        result = json.loads(raw)
                        dose = {"grams": result["grams"]} if "grams" in result else {}
                        emit(did + "/event", kind="offline_meal", command_id=cid,
                             served_ms=served, units=1, **dose)
                if cmd is not None:
                    prior = db.execute("select 1 from actions where id=?", (cmd["command_id"],)).fetchone()
                    result = handle_command(db, cfg, device, cmd, fault, now, remaining, capacity)
                    if not prior and result["status"] == "served":
                        db.execute("update fleet_state set remaining_g=remaining_g-?",
                                   (portion(cmd["capability"], cmd["params"]),))
                    emit(device["id"] + "/ack", command_id=cmd["command_id"],
                         status=result["status"], result={k: v for k, v in result.items() if k != "status"})
            db.execute("update fleet_state set seq=?", (seq,))
        return {"messages": messages}
    except (ValueError, OverflowError, RecursionError, OSError, sqlite3.Error):
        return {"messages": []}


if __name__ == "__main__":
    try:
        result = process(json.load(sys.stdin), os.environ["GH_GATEWAY_KEY"],
                         os.environ["GH_GATEWAY_JOURNAL"], os.environ["GH_SITE_ID"],
                         os.environ["GH_GATEWAY_ID"], int(time.time() * 1000))
    except (KeyError, ValueError, RecursionError):
        result = {"messages": []}
    print(json.dumps(result, separators=(",", ":")))
