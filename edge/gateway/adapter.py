"""Local transport for the cloud simulator. This entry point has no hardware driver."""
import json
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from signed_message import unpack

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "GrowingHome-ECS/hub"))
from growinghome.safety import SafetyEngine, Snapshot, check_feeding

# Simulation fixtures. Live equipment must use its approved species profile.
PROFILE = {
    "water_temp": {"hard_min": 19, "hard_max": 29},
    "bask_temp": {"max": 33},
    "air_temp": {"max": 30},
    "feeding": {"adult": {"max_units": 1}, "max_feeds_per_day": 6, "min_interval_h": 0},
}
CAPS = {"feed.dispense": 1, "treat.toss": 5}
LIMITS = {"feed.dispense": 200, "treat.toss": 50}


def portion(cap, params):
    if (cap not in CAPS or not isinstance(params, dict) or
            set(params) not in ({"units"}, {"units", "grams"}) or
            type(params["units"]) is not int or params["units"] != 1):
        return None
    grams = params.get("grams", 20 if cap == "feed.dispense" else 5)
    return grams if type(grams) is int and 1 <= grams <= LIMITS[cap] else None


def replay(prior, pet, cap, params):
    result = json.loads(prior[2])
    if (prior[:2] != (pet, cap) or portion(cap, params) is None or
            result.get("grams") != params.get("grams")):
        return reject("id-conflict")
    return result


def reject(cause):
    return {"status": "rejected", "cause": cause}


def prepare_actions(db):
    db.execute("""create table if not exists actions (
        id text primary key,pet text,cap text,day text,ts real,result text)""")


def feed(db, cmd, fault, now):
    """One safety check and journal for both provisioned and legacy simulation."""
    cid, pet, cap = cmd["command_id"], cmd["pet"], cmd["capability"]
    params = cmd.get("params")
    if portion(cap, params) is None:
        return reject("capability")
    old = db.execute("select pet,cap,result from actions where id=?", (cid,)).fetchone()
    if old:
        return replay(old, pet, cap, params)
    expires = cmd.get("expires_at")
    if type(expires) is not int or not now < expires <= now + 60000:
        return reject("expiry")
    stamp = datetime.fromtimestamp(now / 1000, timezone.utc)
    sensors = {"water_temp_1": 25, "water_temp_2": 25, "leak": fault == "leak"}
    state = SafetyEngine(PROFILE, {}).evaluate(Snapshot(sensors, fault != "offline", stamp))
    day = stamp.date().isoformat()
    history = db.execute("select ts,result from actions where pet=? and day=? and cap=?",
                         (pet, day, cap)).fetchall()
    limit = CAPS[cap]
    if cap == "feed.dispense":
        custom = "grams" in params
        # A legacy command may use an opaque ID, but may never impersonate
        # a time-specific meal or extend a legacy day's single serving.
        if custom:
            prefix = f"{pet}-{day}-meal-"
            if (not cid.startswith(prefix) or
                    not re.fullmatch(r"(?:[01][0-9]|2[0-3])[0-5][0-9]", cid[len(prefix):]) or
                    cid[len(prefix):] > stamp.strftime("%H%M")):
                return reject("meal-slot")
            if any("grams" not in json.loads(raw) for _, raw in history):
                return reject("local-safety")
            limit = 6
        elif re.search(r"-meal-[0-9]{4}$", cid):
            return reject("meal-slot")
    allowed, _ = check_feeding(1, now / 1000, [{"ts": t} for t, _ in history], PROFILE, "adult")
    if (state.safe_mode or state.feeding_blocked or not allowed
            or len(history) >= limit
            or fault not in ("none", "jam")):
        return reject("local-safety")
    # A jam has unknown physical outcome. Journal it and require inspection.
    result = ({"status": "uncertain", "cause": "jam"} if fault == "jam"
              else {"status": "served", "units": 1})
    if "grams" in params:
        result["grams"] = params["grams"]
    db.execute("insert into actions values(?,?,?,?,?,?)",
               (cid, pet, cap, day, now / 1000, json.dumps(result)))
    return result


def execute(envelope, key, journal, fault, now):
    try:
        cmd = unpack(envelope, key)
    except (ValueError, RecursionError):
        return reject("signature")
    if (not all(isinstance(cmd.get(k), str) and cmd[k] for k in ("command_id", "pet", "capability"))
            or not isinstance(cmd.get("params"), dict) or type(cmd.get("expires_at")) is not int):
        return reject("capability")
    cap = cmd["capability"]
    if cap == "toy.play":
        from toy import execute as step
        return step(cmd, fault, journal, now)
    if cap == "speaker.play":
        from speaker import play
        return play(cmd, fault, journal, now)
    db = sqlite3.connect(journal, isolation_level=None)
    try:
        prepare_actions(db)
        db.execute("begin immediate")
        # A provisioned journal accepts fresh actions only via its signed
        # fleet route. The legacy adapter can still replay a prior result.
        configured = db.execute(
            "select 1 from sqlite_master where type='table' and name='fleet_state'").fetchone()
        if (configured and db.execute("select 1 from fleet_state where version>0").fetchone()
                and not db.execute("select 1 from actions where id=?", (cmd["command_id"],)).fetchone()):
            return reject("provisioned")
        result = feed(db, cmd, fault, now)
        db.commit()
        return result
    finally:
        db.close()


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(execute(request["envelope"], os.environ["GH_GATEWAY_KEY"],
                             os.environ["GH_GATEWAY_JOURNAL"], request["fault"], int(time.time() * 1000))))
