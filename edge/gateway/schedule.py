"""A signed 48-hour meal cache for the simulator. No physical equipment."""
import json
import sqlite3
from datetime import datetime, timezone

from fleet_state import (check, configuration, digest, exact, identity, integer,
                         transaction, window)
from signed_message import pack, unpack  # pack remains the local test/CLI helper.


def validate(envelope, key, cfg, now):
    plan = unpack(envelope, key)
    exact(plan, "topic site_id gateway_id version issued_ms expires_ms meals")
    check(plan["topic"] == f"gh/{cfg['site_id']}/{cfg['gateway_id']}/schedule")
    check(plan["site_id"] == cfg["site_id"] and plan["gateway_id"] == cfg["gateway_id"])
    check(integer(plan["version"], 1) and plan["version"] == cfg["version"])
    window(plan, now)
    check(isinstance(plan["meals"], list))
    feeders = {d["id"] for d in cfg["devices"] if "feed.dispense" in d["capabilities"]}
    seen, days = set(), {}
    care = cfg.get("aquatic")
    if care and (care["kind"] != "turtle" or cfg["maintenance"]):
        check(not plan["meals"])
    for meal in plan["meals"]:
        check(isinstance(meal, dict))
        custom = "grams" in meal
        exact(meal, "id pet device_id day due_ms preparation" + (" grams" if custom else ""))
        check(cfg["pet"] is not None and meal["pet"] == cfg["pet"])
        check(isinstance(meal["device_id"], str) and meal["device_id"] in feeders)
        check(meal["preparation"] in ("automatic", "wet", "fresh"))
        when = meal["due_ms"]
        earliest = plan["issued_ms"] - (1799999 if care else 0)
        check(integer(when) and earliest <= when < plan["expires_ms"])
        stamp = datetime.fromtimestamp(when / 1000, timezone.utc)
        day = stamp.date().isoformat()
        if care:
            check(care["valid_until_ms"] is None or when + 1799999 < care["valid_until_ms"])
            check(custom and care["device_id"] == meal["device_id"] and when >= care["approved_ms"])
            check({"time": stamp.strftime("%H:%M"), "grams": meal["grams"]} in care["menu"])
        cid = f"{cfg['pet']}-{day}-meal"
        if custom:
            check(integer(meal["grams"], 1) and meal["grams"] <= 200 and when % 60000 == 0)
            cid += stamp.strftime("-%H%M")
        check(meal["day"] == day and meal["id"] == cid and cid not in seen)
        seen.add(cid)
        style, count = days.get(day, (custom, 0))
        check(style == custom and count < (6 if custom else 1))
        days[day] = (style, count + 1)
    return plan


def store(db, envelope, key, cfg, now):
    plan = validate(envelope, key, cfg, now)
    issued, fingerprint = db.execute("select plan_issued,plan_digest from fleet_state").fetchone()
    incoming = digest(plan)
    if issued is not None:
        check(plan["issued_ms"] > issued or
              (plan["issued_ms"] == issued and incoming == fingerprint))
    # Once the keeper window has begun, omitting the meal from a later
    # snapshot must not make a manual task eligible for automatic execution.
    db.execute("delete from meal_portions where due_ms<?", (now - 86400000,))
    db.execute("delete from aquatic_permits")
    for meal in plan["meals"]:
        if "aquatic" in cfg and meal["preparation"] == "automatic":
            db.execute("insert into aquatic_permits values(?,?,?,?,?,?,?)", (
                meal["id"], cfg["version"], meal["device_id"], meal["grams"],
                meal["due_ms"], plan["expires_ms"], cfg["aquatic"]["id"]))
        if "grams" in meal:
            db.execute("insert or ignore into meal_portions values(?,?,?)",
                       (meal["id"], meal["due_ms"], meal["grams"]))
            check(db.execute("select grams from meal_portions where id=?",
                             (meal["id"],)).fetchone() == (meal["grams"],))
        if meal["preparation"] != "automatic":
            db.execute("insert or replace into manual_meals values(?,?,?)",
                       (meal["id"], meal["due_ms"], plan["version"]))
        elif meal["due_ms"] > now + 1800000:
            db.execute("delete from manual_meals where id=? and version<? and due_ms>?",
                       (meal["id"], plan["version"], now + 1800000))
    db.execute("update fleet_state set plan=?,plan_issued=?,plan_digest=?",
               (json.dumps(envelope), plan["issued_ms"], incoming))
    return plan


def run_offline(journal, key, site, gateway, fault, now):
    """Disconnected from the cloud, with a *local* fault reading from the simulator.

    Missing, invalid or superseded plans are not instructions to feed. The
    transaction serializes reconnection, maintenance and duplicate meal runs.
    """
    if fault != "none":
        return []
    from fleet import handle_command
    try:
        with transaction(journal, site, gateway) as db:
            row = db.execute("""select config,version,identity,issued,expires,
                             plan,plan_issued,plan_digest,fault,remaining_g,capacity_g
                             from fleet_state""").fetchone()
            if not row[0] or not row[5] or row[8] != "none":
                return []
            # A damaged local snapshot must not dispatch or interrupt other zones.
            check(isinstance(row[0], str) and isinstance(row[5], str))
            check(integer(row[9]) and integer(row[10], 100) and row[9] <= row[10] <= 100000)
            cfg = configuration(json.loads(row[0]), key, site, gateway, now)
            check((cfg["version"], identity(cfg), cfg["issued_ms"], cfg["expires_ms"]) == row[1:5])
            if cfg["maintenance"] or not cfg["pet"]:
                return []
            plan = validate(json.loads(row[5]), key, cfg, now)
            check((plan["issued_ms"], digest(plan)) == row[6:8])
            results = []
            remaining = row[9]
            current_day = datetime.fromtimestamp(now / 1000, timezone.utc).date().isoformat()
            for meal in plan["meals"]:
                start = meal["due_ms"]
                # A newly signed late online command is never a missed offline
                # action to catch up after a restart or network failure.
                if "aquatic" in cfg and start < plan["issued_ms"]:
                    continue
                if (meal["preparation"] != "automatic" or meal["day"] != current_day
                        or not start <= now < start + 1800000):
                    continue
                cid = meal["id"]
                grams = meal.get("grams", 20)
                params = {"units": 1}
                if "grams" in meal:
                    params["grams"] = grams
                cmd = {"topic": f"gh/{site}/{gateway}/{meal['device_id']}/cmd",
                       "command_id": cid, "version": cfg["version"],
                       "capability": "feed.dispense", "params": params,
                       "expires_at": min(now + 15000, plan["expires_ms"], cfg["expires_ms"])}
                device = next(d for d in cfg["devices"] if d["id"] == meal["device_id"])
                prior = db.execute("select 1 from actions where id=?", (cid,)).fetchone()
                if not prior and remaining < grams:
                    continue
                result = handle_command(db, cfg, device, cmd, fault, now, remaining, row[10])
                if not prior and result["status"] == "served":
                    db.execute("insert into offline_meals values(?,?,?)", (cid, device["id"], now))
                    remaining -= grams
                    db.execute("update fleet_state set remaining_g=?", (remaining,))
                results.append((cid, result))
            return results
    except (ValueError, OverflowError, OSError, sqlite3.Error, RecursionError):
        return []
