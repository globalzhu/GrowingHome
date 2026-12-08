"""Persistent state for one simulated gateway. No drivers, network or OS device I/O."""
import hashlib
import json
import re
import sqlite3
from contextlib import contextmanager

from adapter import prepare_actions
from signed_message import unpack

WINDOW = 48 * 3600000
CAPABILITIES = {
    "feeder": {"feed.dispense", "treat.toss", "hopper.level"},
    "sensor": {"env.read"},
    "camera": {"camera.preset"},
    "toy": {"toy.play"},
    "speaker": {"speaker.play"},
}
ID = re.compile(r"[a-z][a-z0-9-]{1,47}")
COMMAND_ID = re.compile(r"[A-Za-z0-9_-]{1,180}")


def check(condition):
    if not condition:
        raise ValueError("Invalid gateway message")


def identifier(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def exact(obj, fields):
    check(isinstance(obj, dict) and set(obj) == set(fields.split()))


def integer(value, minimum=0):
    return type(value) is int and minimum <= value <= 9007199254740991


def digest(obj):
    wire = json.dumps(obj, sort_keys=True, allow_nan=False, separators=(",", ":"))
    return hashlib.sha256(wire.encode()).hexdigest()


def window(obj, now):
    start, end = obj["issued_ms"], obj["expires_ms"]
    check(integer(start) and integer(end) and start <= now < end <= start + WINDOW)


def configuration(envelope, key, site, gateway, now):
    cfg = unpack(envelope, key)
    check(isinstance(cfg, dict))
    exact(cfg, "topic site_id gateway_id habitat_id pet version issued_ms expires_ms maintenance devices streams"
          + (" aquatic" if "aquatic" in cfg else ""))
    check(identifier(site) and identifier(gateway) and identifier(cfg["habitat_id"]))
    check(cfg["site_id"] == site and cfg["gateway_id"] == gateway)
    check(cfg["topic"] == f"gh/{site}/{gateway}/config")
    check(cfg["pet"] is None or identifier(cfg["pet"]))
    check(integer(cfg["version"], 1) and type(cfg["maintenance"]) is bool)
    window(cfg, now)
    check(isinstance(cfg["devices"], list) and isinstance(cfg["streams"], list))
    devices, assigned = {}, set()
    for device in cfg["devices"]:
        exact(device, "id type capabilities")
        did, kind, caps = device["id"], device["type"], device["capabilities"]
        check(identifier(did) and did not in devices)
        check(isinstance(kind, str) and kind in CAPABILITIES and isinstance(caps, list))
        check(all(isinstance(c, str) and c in CAPABILITIES[kind] for c in caps))
        check(len(set(caps)) == len(caps) and not assigned.intersection(caps))
        assigned.update(caps)
        devices[did] = device
    stream_ids, sources = set(), set()
    defaults = 0
    for stream in cfg["streams"]:
        exact(stream, "id device_id source enabled is_default")
        sid, did = stream["id"], stream["device_id"]
        check(identifier(sid) and sid not in stream_ids and identifier(did))
        check(did in devices and devices[did]["type"] == "camera")
        check(type(stream["enabled"]) is bool and type(stream["is_default"]) is bool)
        check(stream["source"] in ("wide", "feeder") and stream["source"] not in sources)
        check(not stream["is_default"] or stream["enabled"])
        sources.add(stream["source"])
        stream_ids.add(sid)
        defaults += int(stream["is_default"])
    check(defaults <= 1)
    if "aquatic" in cfg:
        care = cfg["aquatic"]
        check(isinstance(care, dict))
        if care.get("kind") in ("fish", "observe"):
            exact(care, "kind")
        else:
            exact(care, "kind id device_id device_revision tank revision species stage quantity binding_id zone_id menu approved_ms valid_until_ms")
            check(care["kind"] == "turtle" and cfg["pet"] and identifier(care["device_id"]))
            check(all(isinstance(care[k], str) and care[k].strip()
                      for k in ("tank", "species", "binding_id", "zone_id", "id")))
            check(care["stage"] in ("hatchling", "juvenile", "subadult", "adult"))
            check(all(integer(care[k], 1) for k in ("device_revision", "revision", "quantity")))
            check(integer(care["approved_ms"]) and care["approved_ms"] <= cfg["issued_ms"])
            check(care["valid_until_ms"] is None or
                  (integer(care["valid_until_ms"]) and care["valid_until_ms"] > care["approved_ms"]))
            check("feed.dispense" in devices.get(care["device_id"], {}).get("capabilities", []))
            check(isinstance(care["menu"], list) and 1 <= len(care["menu"]) <= 6)
            times = set()
            for row in care["menu"]:
                exact(row, "time grams")
                check(isinstance(row["time"], str) and re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", row["time"]))
                check(integer(row["grams"], 1) and row["grams"] <= 200 and row["time"] not in times)
                times.add(row["time"])
    return cfg


def identity(cfg):
    # The lease can be renewed without changing the installed content.
    stable = {k: v for k, v in cfg.items() if k not in ("issued_ms", "expires_ms")}
    stable["devices"] = sorted(
        [dict(d, capabilities=sorted(d["capabilities"])) for d in cfg["devices"]],
        key=lambda d: d["id"],
    )
    stable["streams"] = sorted(cfg["streams"], key=lambda s: s["id"])
    return digest(stable)


@contextmanager
def transaction(path, site, gateway):
    db = sqlite3.connect(path, isolation_level=None, timeout=5)
    try:
        prepare_actions(db)
        db.executescript("""
        create table if not exists fleet_state(
            singleton integer primary key check(singleton=1),site text,gateway text,
            seq integer not null default 0,version integer not null default 0,
            config text,identity text,issued integer,expires integer,
            plan text,plan_issued integer,plan_digest text,
            fault text,remaining_g integer,capacity_g integer);
        create table if not exists fleet_commands(
            id text primary key,fingerprint text not null,result text not null,ts integer not null);
        create table if not exists offline_meals(
            id text primary key references actions(id),device text not null,served_ms integer not null);
        create table if not exists manual_meals(
            id text primary key,due_ms integer not null,version integer not null);
        create table if not exists meal_portions(
            id text primary key,due_ms integer not null,grams integer not null);
        create table if not exists stock_epoch(
            singleton integer primary key check(singleton=1),pet text,refill_ms integer not null);
        create table if not exists aquatic_guard(singleton integer primary key check(singleton=1));
        create table if not exists aquatic_permits(
            id text primary key, version integer, device text, grams integer,
            due_ms integer, expires_ms integer, authorization text);
        create table if not exists fleet_events(
            device text,kind text,primary key(device,kind));
        """)
        db.execute("begin immediate")
        db.execute("insert or ignore into fleet_state(singleton,site,gateway) values(1,?,?)",
                   (site, gateway))
        owner = db.execute("select site,gateway from fleet_state").fetchone()
        check(owner == (site, gateway))
        yield db
        db.commit()
    finally:
        db.close()


def check_revision(db, cfg):
    current, installed, issued, expires = db.execute(
        "select version,identity,issued,expires from fleet_state").fetchone()
    version = cfg["version"]
    fingerprint = identity(cfg)
    check(version >= current)
    if db.execute("select 1 from aquatic_guard").fetchone():
        check("aquatic" in cfg)
    if current:
        check(cfg["issued_ms"] >= issued)
    if version == current:
        check(fingerprint == installed and cfg["expires_ms"] >= expires)
    return version, fingerprint, version > current


def install(db, cfg, envelope):
    version, fingerprint, changed = check_revision(db, cfg)
    if "aquatic" in cfg:
        db.execute("insert or ignore into aquatic_guard values(1)")
    if changed:
        db.execute("delete from aquatic_permits")
        # Reconfiguration instantly invalidates even a still-signed previous plan.
        db.execute("update fleet_state set plan=null,plan_issued=null,plan_digest=null")
        for did, in db.execute("select distinct device from fleet_events").fetchall():
            if not any(d["id"] == did for d in cfg["devices"]):
                db.execute("delete from fleet_events where device=?", (did,))
    db.execute("update fleet_state set version=?,config=?,identity=?,issued=?,expires=?",
               (version, json.dumps(envelope), fingerprint, cfg["issued_ms"], cfg["expires_ms"]))


def cache_key(cmd):
    # Renewing a deadline must never turn a retry into a second action.
    return digest({k: v for k, v in cmd.items() if k != "expires_at"})
