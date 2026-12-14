"""Report three confirmed CT3AM outlets and execute short-lived unit commands once."""
import json
import sys
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from urllib.parse import urlsplit

from growinghome.devices.tuya import TuyaReadError, TuyaSwitch, probe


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


# Never log a driver exception, its payload, a device identifier or a URL.
_READ_FAILURES = {
    "connect": "局域网连接失败",
    "offline": "局域网设备不可达",
    "timeout": "设备响应超时",
    "session": "设备会话未建立，请核对密钥与协议版本",
    "decode": "设备回复解码失败",
    "no_data": "设备未返回读数",
    "reply": "设备回复异常",
}


def _read_failure(error):
    if isinstance(error, TuyaReadError):
        return _READ_FAILURES.get(error.reason, "设备回复异常")
    if isinstance(error, ValueError):
        return "三路开关状态不完整"
    return "设备读取失败"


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
    failures = 0
    last_issue = None
    next_log = 0
    while True:
        delay = 2
        stage = "read"
        try:
            reading = states(cfg)
            failures = 0
            stage = "report"
            payload = {"device": cfg["device_id"], "states": reading, "at": int(time.time() * 1000),
                       "heatReady": heat_ready(cfg)}
            if receipt:
                payload["receipt"] = receipt
            cmd = api(remote, cfg["endpoint"], cfg["key"], payload)["command"]
            receipt = None
            if last_issue:
                print("插排三路读取及上报已恢复", file=sys.stderr, flush=True)
                last_issue = None
            if cmd:
                stage = "command"
                receipt = {"id": cmd["id"], "status": "unknown"}
                receipt["status"] = execute(cfg, cmd)
        except Exception as exc:
            if stage == "read":
                # Keep a pending receipt until a full read can accompany it.
                # It must not force fast retries for the duration of an outage.
                failures += 1
                if failures > 4:
                    delay = (4, 8, 16, 30)[min(failures - 5, 3)]
                issue = _read_failure(exc)
            elif stage == "report":
                issue = "云端拒绝上报" if isinstance(exc, HTTPError) and 400 <= exc.code < 500 else "云端上报失败"
            else:
                issue = "开关操作结果不确定，等待回读"
            now = time.monotonic()
            if issue != last_issue or now >= next_log:
                print("插排采集暂缓", issue, file=sys.stderr, flush=True)
                last_issue = issue
                next_log = now + 300
        time.sleep(delay)


if __name__ == "__main__":
    run(json.loads(Path(sys.argv[1]).read_text()))
