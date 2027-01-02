"""Report CT3AM outlets, including an optional basking lamp on S4."""
import json
import sys
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from urllib.parse import urlsplit

from growinghome.devices.tuya import TuyaReadError, TuyaSwitch, _check, _connection, _read_dps, probe
from unit_reconnect import POLL_SECONDS, TuyaReconnect, report_failure
from unit_reader import PollReader
from unit_report import report_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


local = build_opener(ProxyHandler({}), NoRedirect())

RECEIPT_SECONDS = 2
READ_RETRY_SECONDS = (2, 5, 10, 20, 30)


def api(opener, url, token, payload=None, *, wait=None):
    # Hub calls use the raw response. Both short and long cloud polls can
    # receive a command; only a held response can request an early read.
    parts = urlsplit(url)
    headers = {"Authorization": "Bearer " + token, "Origin": parts.scheme + "://" + parts.netloc}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode()
    if wait:
        headers["X-GH-Edge-Wait"] = "1"
    try:
        response = opener.open(Request(url, data=data, headers=headers), timeout=5 + (POLL_SECONDS if wait else 0))
    except HTTPError as error:
        # HTTPError also owns the response stream, including on rejected polls.
        error.close()
        raise
    with response:
        reply = json.load(response)
        if wait is not None:
            return reply["command"], wait and response.headers.get("X-GH-Edge-Wake") == "1"
        return reply


def _basking_dp(dps):
    # Never infer the DP from the socket number or an unrelated boolean.
    dp = dps.get("switch_4")
    if type(dp) is not int or not 1 <= dp <= 255:
        return None
    if any(str(other) == str(dp) for key, other in dps.items() if key != "switch_4"):
        return None
    return dp


def _outlet_states(cfg, raw):
    values = [raw.get(str(cfg["dps"]["switch_" + str(i)])) for i in (1, 2, 3)]
    if not all(type(v) is bool for v in values):
        return None
    # A missing S4 reading must not take the other three outlets offline.
    dp = _basking_dp(cfg["dps"])
    if dp is not None and type(raw.get(str(dp))) is bool:
        values.append(raw[str(dp)])
    return values


def states(cfg, reader=None):
    values = _outlet_states(cfg, reader.read(cfg, probe) if reader else probe(cfg))
    if values is None:
        raise ValueError("Incomplete outlet report")
    return values


def _verify_address(cfg):
    # Existing S1–S3 readings may survive a missing S4. Before switching
    # addresses, however, require all of the configured sockets.
    return len(states(cfg)) == (4 if "switch_4" in cfg["dps"] else 3)


# Never log a driver exception, its payload, a device identifier or a URL.
_READ_FAILURES = {
    "connect": "局域网连接失败",
    "offline": "局域网设备不可达",
    "timeout": "设备响应超时",
    "session": "设备会话协商失败",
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


def _log(message):
    timestamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    print(timestamp, message, file=sys.stderr, flush=True)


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


def _switch_35(cfg, cmd, dp):
    outlet, on = cmd["outlet"], cmd["on"]
    if (type(dp) is not int or not 1 <= dp <= 255
            or sum(str(v) == str(dp) for v in cfg["dps"].values()) != 1):
        return "blocked", None
    # The idle reader has been closed. Keep only this command's authenticated
    # preflight socket for the write, with no reconnect or payload replay.
    with _connection(cfg) as strip:
        strip.set_socketPersistent(True)
        before = _outlet_states(cfg, _read_dps(strip))
        if (before is None or outlet > len(before) or before[outlet - 1] == on
                or strip.socket is None or not hasattr(strip, "set_sendRetryLimit")):
            return "blocked", None
        strip.set_socketRetryLimit(0)
        strip.set_sendRetryLimit(0)
        if time.time() * 1000 >= cmd["expires"]:
            return "blocked", None
        ack = strip.set_status(on, switch=dp)
        if ack is not None:
            _check(ack)
        if strip.cmd_retcode not in (None, 0):
            return "unknown", None

    # Discard all control echoes. Only an independent read can confirm the
    # result. A transport failure may retry this read once, never the write.
    try:
        raw = probe(cfg)
    except TuyaReadError as exc:
        if (exc.reason not in ("connect", "offline", "timeout", "session")
                or time.time() * 1000 >= cmd["expires"]):
            return "unknown", None
        raw = probe(cfg)
    after = _outlet_states(cfg, raw)
    if after is not None and outlet <= len(after) and after[outlet - 1] == on:
        return "confirmed", after
    return "unknown", None


def execute(cfg, cmd):
    """Only a successful write and full readback can supply the next report."""
    outlet, on = cmd["outlet"], cmd["on"]
    if type(outlet) is not int or outlet not in (1, 2, 3, 4) or type(on) is not bool:
        return "blocked", None
    dp = _basking_dp(cfg["dps"]) if outlet == 4 else cfg["dps"][f"switch_{outlet}"]
    if dp is None or time.time() * 1000 >= cmd["expires"]:
        return "blocked", None
    if (outlet != 1 and cfg.get("persistent_reads") is True and str(cfg.get("version")) == "3.5"
            and not cfg.get("hub_token")):
        return _switch_35(cfg, cmd, dp)
    before = states(cfg)
    if outlet > len(before) or before[outlet - 1] == on:
        return "blocked", None
    if outlet == 1 and on and not heat_ready(cfg):
        return "blocked", None
    use_hub = outlet == 1 and bool(cfg.get("hub_token"))
    if use_hub and not heater_bound(cfg):
        return "blocked", None
    if time.time() * 1000 >= cmd["expires"]:
        return "blocked", None
    if use_hub:
        result = api(local, "http://127.0.0.1:8080/api/devices/heater", cfg["hub_token"], {"state": on, "minutes": 30})
        if not result.get("ok"):
            return "unknown", None
        after = states(cfg)
    else:
        raw = TuyaSwitch("outlet", dict(cfg, dp=dp)).set_and_read(on)
        after = _outlet_states(cfg, raw)
        # Some devices report only the changed DP. Query the full strip once
        # in that case, without repeating the write or mixing two samples.
        if after is None or (len(after) == 3 and _basking_dp(cfg["dps"]) is not None):
            after = states(cfg)
    if outlet <= len(after) and after[outlet - 1] == on:
        return "confirmed", after
    return "unknown", None


def run(cfg):
    if urlsplit(cfg["endpoint"]).scheme != "https":
        raise ValueError("HTTPS required")
    remote = report_opener(cfg, NoRedirect)
    reconnect = TuyaReconnect(cfg)
    with closing(PollReader(reconnect.enabled and cfg.get("persistent_reads") is True)) as reader:
        _poll(cfg, remote, reconnect, reader)


def _poll(cfg, remote, reconnect, reader):
    logged_reuses = 0
    receipt = None
    verified = None
    failures = 0
    report_failures = 0
    last_issue = None
    next_log = 0.0
    failed_cycles = 0
    outage_start = 0.0
    last_success = None
    while True:
        delay: float = POLL_SECONDS
        stage = "read"
        try:
            reading = verified if verified is not None else states(reconnect.poll_config(cfg), reader)
            verified = None  # Even after a failed upload, retry with a fresh reading.
            if reader.reuses > logged_reuses and (not logged_reuses or reader.reuses - logged_reuses >= 60):
                logged_reuses = reader.reuses
                _log(f"排插只读连接已复用 {logged_reuses} 次")
            failures = 0
            reconnect.read_ok()
            # The local heater checks also consume the age of the sample.
            start = time.monotonic()
            stage = "report"
            sampled = int(time.time() * 1000)
            payload = {"device": cfg["device_id"], "states": reading, "at": sampled, "heatReady": heat_ready(cfg)}
            if receipt:
                payload["receipt"] = receipt
            cmd, wake = api(remote, cfg["endpoint"], cfg["key"], payload, wait=report_failures == 0)
            report_failures = 0
            receipt = None
            now = time.monotonic()
            if last_issue:
                _log(f"插排{len(reading)}路读取及上报已恢复，连续失败 {failed_cycles} 次，距首次失败 {now - outage_start:.1f} 秒")
                last_issue = None
                failed_cycles = 0
            elif last_success is None:
                _log(f"插排首次上报成功，空闲采集间隔 {POLL_SECONDS} 秒")
            last_success = now
            if not cmd:
                # A wake-up authorizes only a fresh read and report. Older
                # servers reply immediately, so sleep out the idle interval.
                delay = 0 if wake else max(0, POLL_SECONDS - (now - start))
            else:
                delay = RECEIPT_SECONDS
                stage = "command"
                receipt = {"id": cmd["id"], "status": "unknown"}
                # Never share the poll socket or its device lock with a write.
                reader.close()
                # A command must refer to a socket in this exact poll, even
                # if a later read could already see the lamp again.
                if cmd["outlet"] == 4 and len(reading) < 4:
                    receipt["status"] = "blocked"
                else:
                    receipt["status"], verified = execute(cfg, cmd)
                    if verified is not None:
                        continue  # Send this exact readback and receipt immediately.
        except Exception as exc:
            reader.close()
            now = time.monotonic()
            if stage == "read":
                # Keep a pending receipt until a full read can accompany it.
                # It must not force fast retries for the duration of an outage.
                failures += 1
                delay = READ_RETRY_SECONDS[min(failures, len(READ_RETRY_SECONDS)) - 1]
                issue = _read_failure(exc)
                candidate = reconnect.read_failed(cfg, exc, now, _verify_address)
                delay = reconnect.read_delay(exc, delay)
                if candidate is not None:
                    cfg = candidate
                    failures = 0
                    delay = POLL_SECONDS
                    issue = "已核对新局域网地址，等待重新采集"
            elif stage == "report":
                report_failures += 1
                issue, delay = report_failure(exc, report_failures, now - start)
            else:
                issue = "开关操作结果不确定，等待回读"
            if not failed_cycles:
                outage_start = now
            failed_cycles += 1
            if issue != last_issue or now >= next_log:
                last = "本次启动后尚未上报" if last_success is None else f"距上次上报 {now - last_success:.1f} 秒"
                _log(f"插排采集暂缓 {issue}，连续失败 {failed_cycles} 次，{last}，{delay:g} 秒后重试")
                last_issue = issue
                next_log = now + 300
        time.sleep(delay)


def main(path):
    # On the Mac/Linux gateway, keep one collector per pairing file even if
    # another process is started manually alongside the service.
    import fcntl
    with Path(path).open(encoding="utf-8") as pairing:
        try:
            fcntl.flock(pairing, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("该配对文件已有插排采集进程运行") from None
        run(json.load(pairing))


if __name__ == "__main__":
    main(sys.argv[1])
