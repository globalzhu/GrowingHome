"""Report three confirmed CT3AM outlets and execute short-lived unit commands once."""
import json
import sys
import time
from pathlib import Path
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from urllib.parse import urlsplit

from growinghome.devices.tuya import TuyaSwitch, probe


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


remote = build_opener(NoRedirect())
local = build_opener(ProxyHandler({}), NoRedirect())


def api(opener, url, token, payload=None):
    parts = urlsplit(url)
    headers = {"Authorization": "Bearer " + token, "Origin": parts.scheme + "://" + parts.netloc}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode()
    with opener.open(Request(url, data=data, headers=headers), timeout=5) as response:
        return json.load(response)


def states(cfg):
    raw = probe(cfg)
    values = [raw.get(str(cfg["dps"]["switch_" + str(i)])) for i in (1, 2, 3)]
    if not all(type(v) is bool for v in values):
        raise ValueError("Incomplete outlet report")
    return values


def heater_bound(cfg):
    devices = api(local, "http://127.0.0.1:8080/api/tuya", cfg["hub_token"])["devices"]
    return any(d["device_id"] == cfg["device_id"] and d["ip"] == cfg["ip"] and
               any(c["role"] == "heater" and c["dp"] == cfg["dps"]["switch_1"] for c in d["channels"])
               for d in devices)


def heat_ready(cfg):
    if not cfg.get("hub_token"):
        return False
    try:
        s = api(local, "http://127.0.0.1:8080/api/status", cfg["hub_token"])
        fresh = s["fresh_readings"]
        return (s["simulation"] is False and s["node"]["online"] is True and not s["alerts"]
                and fresh.get("level_low") is False and fresh.get("leak") is False
                and any(type(fresh.get(k)) in (float, int) for k in ("water_temp_1", "water_temp_2"))
                and heater_bound(cfg))
    except (OSError, ValueError, KeyError):
        return False


def execute(cfg, cmd):
    outlet, on = cmd["outlet"], cmd["on"]
    if type(outlet) is not int or outlet not in (1, 2, 3) or type(on) is not bool:
        return "blocked"
    if states(cfg)[outlet - 1] == on:
        return "blocked"
    if outlet == 1 and on and not heat_ready(cfg):
        return "blocked"
    use_hub = outlet == 1 and bool(cfg.get("hub_token"))
    if use_hub and not heater_bound(cfg):
        return "blocked"
    if time.time() * 1000 >= cmd["expires"]:
        return "blocked"
    if use_hub:
        result = api(local, "http://127.0.0.1:8080/api/devices/heater", cfg["hub_token"], {"state": on, "minutes": 30})
        if not result.get("ok"):
            return "unknown"
    else:
        TuyaSwitch("outlet", dict(cfg, dp=cfg["dps"]["switch_" + str(outlet)])).set(on)
    return "confirmed" if states(cfg)[outlet - 1] == on else "unknown"


def run(cfg):
    if urlsplit(cfg["endpoint"]).scheme != "https":
        raise ValueError("HTTPS required")
    receipt = None
    while True:
        try:
            reading = states(cfg)
            payload = {"device": cfg["device_id"], "states": reading, "at": int(time.time() * 1000),
                       "heatReady": heat_ready(cfg)}
            if receipt:
                payload["receipt"] = receipt
            cmd = api(remote, cfg["endpoint"], cfg["key"], payload)["command"]
            receipt = None
            if cmd:
                receipt = {"id": cmd["id"], "status": "unknown"}
                receipt["status"] = execute(cfg, cmd)
        except Exception as exc:
            print("插排采集暂缓", type(exc).__name__, file=sys.stderr, flush=True)
        time.sleep(2)


if __name__ == "__main__":
    run(json.loads(Path(sys.argv[1]).read_text()))
