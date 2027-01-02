"""Report a Tuya feeder. Optional control is limited to OFF and 0.5/1 s pulses."""
import base64
import fcntl
import ipaddress
import json
import os
import re
import socket
import stat
import sys
import tempfile
import threading
import time
from contextlib import closing
from datetime import datetime, timezone
from decimal import Decimal
from urllib import error, parse, request

from growinghome.devices import tuya
from growinghome.devices.tuya import _connection, _read_dps, probe
from unit_reconnect import POLL_SECONDS, TuyaReconnect, report_failure
from unit_reader import PollReader
from unit_report import report_opener


RETRY_SECONDS = (5, 10, 20, 30)
NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
COMMAND_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
# Tuya Wi-Fi switch DP19: one Base64-encoded node, first relay enabled,
# followed by an unsigned big-endian duration. Do not guess other formats.
INCHING = {base64.b64encode(bytes([1, 0, s])).decode("ascii"): s for s in range(1, 31)}


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def device_settings(cfg):
    ip = ipaddress.IPv4Address(str(cfg["ip"]))
    dp = cfg["dp"]
    if (not any(ip in network for network in NETWORKS)
            or not re.fullmatch(r"[A-Za-z0-9_-]{4,64}", cfg["device_id"])
            or len(cfg["local_key"].encode("utf-8")) != 16
            or str(cfg["version"]) not in ("3.1", "3.2", "3.3", "3.4", "3.5")
            or type(dp) is not int or not 1 <= dp <= 255):
        raise ValueError("Invalid Tuya pairing")
    if type(cfg.get("control", False)) is not bool or (
            cfg.get("control") and (dp != 1 or str(cfg["version"]) != "3.5")):
        raise ValueError("Invalid feeder control configuration")
    # The driver does not receive the cloud endpoint or its bearer token.
    return {k: cfg[k] for k in ("device_id", "ip", "local_key", "version", "dp")}


def pulse_seconds(raw):
    if (raw.get("1") is not False or type(raw.get("7")) is not int or raw["7"] != 0
            or raw.get("14") != "off" or raw.get("17") != "" or raw.get("18") != ""
            or not isinstance(raw.get("19"), str)):
        return None
    return INCHING.get(raw["19"])


def _verify_address(device, control):
    raw = probe(device)
    if type(raw.get(str(device["dp"]))) is not bool:
        return False
    # Require the full control telemetry, including timer configuration.
    # An ON or unsafe state must remain visible for STOP. Only the normal
    # fresh read and pulse_seconds checks can authorize a subsequent feed.
    return not control or (type(raw.get("7")) is int
                           and all(type(raw.get(k)) is str for k in ("14", "17", "18", "19")))


def _unique(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("Duplicate field")
    return data


def _valid_command(cmd):
    if (not isinstance(cmd, dict) or set(cmd) != {"id", "kind", "seconds", "expires"}
            or not isinstance(cmd["id"], str) or not COMMAND_ID.fullmatch(cmd["id"])
            or type(cmd["expires"]) is not int):
        return False
    seconds = cmd["seconds"]
    if cmd["kind"] == "stop":
        return type(seconds) is int and seconds == 0
    return cmd["kind"] == "feed" and (
        (type(seconds) is int and seconds == 1) or (type(seconds) is float and seconds == 0.5))


def _half_second(token):
    # The sole fractional field in the wire protocol. Avoid rounding a
    # different decimal duration (e.g. 0.50000000000000001) into an accepted one.
    if Decimal(token) != Decimal("0.5"):
        raise ValueError("Unsupported feeder duration")
    return 0.5


def reporter(cfg):
    endpoint = cfg["endpoint"]
    url = parse.urlsplit(endpoint)
    if (re.search(r"[\x00-\x20\\?#\x7f]", endpoint) or url.scheme != "https"
            or not url.hostname or url.username is not None or url.port == 0
            or url.path != "/app/v1/feeder-edge"
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", cfg["key"])
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", cfg["asset"])):
        raise ValueError("Invalid feeder reporting configuration")
    client = report_opener(cfg, NoRedirect)
    headers = {"Content-Type": "application/json", "Origin": "https://" + url.netloc}
    control = cfg.get("control") is True

    def send(on, pulse=None, receipt=None, *, wait=True):
        body = {"asset": cfg["asset"], "at": int(time.time() * 1000), "on": on}
        if control:
            # Software capability is independent of the DP19 hardware cutoff.
            body.update(v=2, pulse=pulse, halfSecond=True)
            if receipt:
                body["receipt"] = receipt
        req = request.Request(endpoint, json.dumps(body).encode(), headers, method="POST")
        req.add_unredirected_header("Authorization", "Bearer " + cfg["key"])
        if control and wait:
            req.add_header("X-GH-Edge-Wait", "1")
        try:
            with client.open(req, timeout=5 + (POLL_SECONDS if control and wait else 0)) as response:
                raw = response.read(1025)
                if response.status != 200 or len(raw) > 1024:
                    raise ValueError("Invalid feeder response")
                wake = control and wait and response.headers.get("X-GH-Edge-Wake") == "1"
        except error.HTTPError as exc:
            exc.close()
            raise
        ack = json.loads(raw, object_pairs_hook=_unique, parse_float=_half_second)
        if not isinstance(ack, dict) or ack.get("ok") is not True:
            raise ValueError("Feeder report was not acknowledged")
        if set(ack) == {"ok"}:
            return None, wake
        if control and set(ack) == {"ok", "command"} and _valid_command(ack["command"]):
            return ack["command"], False
        raise ValueError("Unexpected feeder reply")

    return send


def _private_file(stream):
    info = os.fstat(stream.fileno())
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o600)


def reserve(journal, ident):
    """Record an accepted start before any output, including across restarts."""
    fd = os.open(journal, os.O_CREAT | os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "a+", encoding="ascii") as stream:
        if not _private_file(stream):
            return False
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        stream.seek(0)
        for line in stream:
            if not line.endswith("\n") or not COMMAND_ID.fullmatch(line[:-1]) or line[:-1] == ident:
                return False
        stream.write(ident + "\n")
        stream.flush()
        os.fsync(fd)
        return True


def _fresh(cmd):
    # ECS issues commands with an 8 s lifetime; allow at most 2 s clock skew.
    now = int(time.time() * 1000)
    return now < cmd["expires"] <= now + 10_000


def _readback():
    # Sample the clocks at read completion, not at command or report time.
    return time.monotonic_ns(), time.time_ns() // 1_000_000


def _timing(readbacks):
    start, on_at = readbacks.get("on", (None, None))
    end, off_at = readbacks.get("off", (None, None))
    elapsed = None
    if start is not None and end is not None and end > start and off_at >= on_at:
        elapsed = (end - start + 500_000) // 1_000_000
    return {"onAt": on_at, "offAt": off_at, "durationMs": elapsed}


def _read_off(device, readbacks):
    try:
        off = probe(device).get("1") is False
        if off and readbacks is not None:
            readbacks["off"] = _readback()
        return off
    except Exception:
        return False


def shut_off(device, readbacks=None):
    """Always attempt an independent read, even after a lost OFF write."""
    sent = False
    try:
        with _connection(device, feeder=True) as relay:
            sent = relay.set_status(False, switch=1, nowait=True) is None
    except Exception:
        pass
    return _read_off(device, readbacks) and sent


def _emergency_off(device):
    # A stalled SDK call still owns the driver's per-device lock. After
    # interrupting its socket, use a separate OFF-only client, never that SDK
    # object or its sequence number. The relay also has its own 1 s cutoff.
    relay = tuya.tinytuya.Device(device["device_id"], device["ip"], device["local_key"])
    try:
        relay.set_socketTimeout(0.4)
        relay.set_socketRetryLimit(1)
        relay.set_sendRetryLimit(0)
        relay.set_version(3.5)
        return relay.set_status(False, switch=1, nowait=True) is None
    finally:
        relay.close()


def _read_on(relay):
    # Explicitly query on the already authenticated connection. TinyTuya may
    # return a pending write ACK or an unsolicited status before the query
    # response. Never treat a control echo (7/13), ACK or cache as a reading.
    if relay.status(nowait=True) is not None:
        return False
    for _ in range(4):
        result = relay.receive()
        if not relay.raw_recv:
            return False
        frame = relay.raw_recv[-1]
        if frame.retcode != 0:
            return False
        if frame.cmd in (7, 13) or not frame.payload:
            continue
        if frame.cmd in (8, 10, 16):  # STATUS, DP_QUERY, DP_QUERY_NEW
            return (isinstance(result, dict) and "Err" not in result and "Error" not in result
                    and isinstance(result.get("dps"), dict) and result["dps"].get("1") is True)
    return False


def execute(device, cmd, pulse, journal, readbacks=None):
    if not _valid_command(cmd) or not _fresh(cmd):
        return "blocked"
    if cmd["kind"] == "stop":
        return "off" if shut_off(device) else "unknown"
    if type(pulse) is not int or pulse != 1 or journal is None:
        return "blocked"

    attempted = observed = closed = interrupted = False
    expired = threading.Event()
    using_relay = threading.Lock()

    def cutout():
        nonlocal closed, interrupted
        expired.set()
        if not attempted:
            return
        try:
            if using_relay.acquire(blocking=False):
                try:
                    closed = relay.set_status(False, switch=1, nowait=True) is None
                finally:
                    using_relay.release()
            else:
                # Never wait behind a stalled ON or status read. Reconnect is
                # disabled on the original session, including for a late ON.
                interrupted = True
                try:
                    transport.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                closed = _emergency_off(device)
        except Exception:
            pass  # Fall back to an independent OFF below.

    timer = threading.Timer(cmd["seconds"], cutout)
    try:
        if not reserve(journal, cmd["id"]):
            return "unknown"
        # Read and start on the SAME authenticated session. The feeder driver
        # requires SDK send-retry limit zero. No configuration DP is written.
        with _connection(dict(device, timeout_s=0.4), feeder=True) as relay:
            relay.set_socketPersistent(True)
            if pulse_seconds(_read_dps(relay)) != 1 or not _fresh(cmd):
                return "blocked"
            transport = relay.socket
            if transport is None:
                return "blocked"
            # Keep the authenticated socket only. A lost connection must never
            # be replaced by the SDK while an ON is in progress.
            relay.set_socketRetryLimit(0)
            relay.set_socketTimeout(0.2)
            deadline = time.monotonic() + cmd["seconds"]
            timer.start()
            try:
                with using_relay:
                    attempted = True
                    if expired.is_set() or time.monotonic() >= deadline or not _fresh(cmd):
                        attempted = False
                        return "blocked"
                    sent = relay.set_status(True, switch=1, nowait=True) is None
                    if sent and not expired.is_set() and _read_on(relay):
                        if not expired.is_set() and time.monotonic() < deadline:
                            if readbacks is not None:
                                readbacks["on"] = _readback()
                            observed = True
            finally:
                if not observed:
                    timer.cancel()
                timer.join()
                if attempted and not expired.is_set():
                    cutout()  # Failed read or send: cut power immediately.
    except Exception:
        return "unknown"
    finally:
        if attempted:
            if closed:
                closed = _read_off(device, readbacks)
            else:
                shut_off(device, readbacks)
    return "off" if observed and closed and not interrupted else "unknown"


def _log(message):
    print(datetime.now(timezone.utc).isoformat(timespec="seconds"), message, file=sys.stderr, flush=True)


def _pending_receipt(path, asset):
    """Recover only a measurement, never a command to execute."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "r", encoding="utf-8") as stream:
            if not _private_file(stream) or os.fstat(fd).st_size > 1024:
                raise ValueError
            record = json.load(stream, object_pairs_hook=_unique)
        receipt = record["receipt"]
        timing = receipt["timing"]
        if (record["asset"] != asset or set(receipt) != {"id", "status", "timing"}
                or not COMMAND_ID.fullmatch(receipt["id"])
                or receipt["status"] not in ("off", "blocked", "unknown")
                or set(timing) != {"onAt", "offAt", "durationMs"}
                or not all(v is None or (type(v) is int and 0 <= v < 2**53)
                           for v in timing.values())):
            raise ValueError
        return receipt
    except FileNotFoundError:
        return None
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        _log("喂食器上次计时回执无法恢复，请核对后台记录")
        return None


def _save_receipt(path, asset, receipt):
    # Only one command can be outstanding. The next report acknowledges it
    # before another pulse can be issued. Keep the result across restarts.
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=os.path.dirname(path) or ".", delete=False) as f:
            staged = f.name
            json.dump({"asset": asset, "receipt": receipt}, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(staged, path)
    except OSError:
        if staged:
            try:
                os.unlink(staged)
            except OSError:
                pass
        _log("喂食器计时回执暂存失败，将继续从内存上报")


def run(cfg, journal=None):
    device = device_settings(cfg)
    send = reporter(cfg)
    reconnect = TuyaReconnect(cfg)
    with closing(PollReader(reconnect.enabled and cfg.get("persistent_reads") is True)) as reader:
        _poll(cfg, journal, device, send, reconnect, reader)


def _poll(cfg, journal, device, send, reconnect, reader):
    logged_reuses = 0
    failures = 0
    read_failures = 0
    report_failures = 0
    last_issue = None
    next_log = 0.0
    reported = False
    pending = os.fspath(journal) + ".receipt" if cfg.get("control") and journal else None
    receipt = _pending_receipt(pending, cfg["asset"]) if pending else None
    while True:
        stage = "read"
        try:
            # A switch reading gives no evidence of the quantity dispensed.
            raw = reader.read(reconnect.poll_config(device), probe)
            on = raw.get(str(device["dp"]))
            if type(on) is not bool:
                raise ValueError("Missing boolean feeder switch")
            if reader.reuses > logged_reuses and (not logged_reuses or reader.reuses - logged_reuses >= 60):
                logged_reuses = reader.reuses
                _log(f"喂食器只读连接已复用 {logged_reuses} 次")
            reconnect.read_ok()
            read_failures = 0
            start = time.monotonic()
            stage = "report"
            if cfg.get("control"):
                pulse = pulse_seconds(raw)
                cmd, wake = send(on, pulse, receipt, wait=report_failures == 0)
                if pending and receipt and "timing" in receipt:
                    try:
                        os.unlink(pending)
                    except FileNotFoundError:
                        pass
                    except OSError:
                        _log("喂食器已上报，未能清理本地计时回执")
                receipt = None
            else:
                send(on)
                cmd, wake = None, False
            report_failures = 0
            if cmd:
                delay = 0.25
                stage = "command"
                receipt = {"id": cmd["id"], "status": "unknown"}
                # Both STOP and timed feeds must take their own connection.
                reader.close()
                readbacks: dict[str, tuple[int, int]] | None = {} if cmd["kind"] == "feed" else None
                receipt["status"] = execute(device, cmd, pulse, journal, readbacks)
                if readbacks is not None:
                    receipt["timing"] = _timing(readbacks)
                    if pending:
                        _save_receipt(pending, cfg["asset"], receipt)
            else:
                # A wake requests a fresh report only. The next command
                # must still pass all local pulse and journal checks.
                delay = 0 if wake else max(0, POLL_SECONDS - (time.monotonic() - start))
        except Exception as exc:
            # Never include a driver or HTTP exception, pairing data or raw payload.
            reader.close()
            delay = RETRY_SECONDS[min(failures, len(RETRY_SECONDS) - 1)]
            failures += 1
            now = time.monotonic()
            if stage == "read":
                issue = "设备读取失败"
                candidate = reconnect.read_failed(
                    device, exc, now, lambda d: _verify_address(d, cfg.get("control")))
                delay = reconnect.read_delay(exc, RETRY_SECONDS[min(read_failures, len(RETRY_SECONDS) - 1)])
                read_failures += 1
                if candidate is not None:
                    device = candidate
                    read_failures = 0
                    delay = POLL_SECONDS
                    issue = "已核对新局域网地址"
            elif stage == "report":
                report_failures += 1
                issue, delay = report_failure(exc, report_failures, now - start)
            else:
                issue = "指令执行结果待核对"
            if last_issue != issue or now >= next_log:
                _log(f"喂食器{issue}，连续失败 {failures} 次，{delay:g} 秒后重新采集")
                next_log = now + 300
                last_issue = issue
        else:
            if failures:
                _log(f"喂食器采集已恢复，此前连续失败 {failures} 次")
            elif not reported:
                _log("喂食器首次上报成功")
            reported = True
            failures = 0
            last_issue = None
        # The next cycle always starts with a fresh reading, never a replay.
        time.sleep(delay)


def main(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as pairing:
            if not _private_file(pairing):
                raise SystemExit("喂食器配对文件须归当前用户所有且权限为 0600")
            try:
                fcntl.flock(pairing, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise SystemExit("该配对文件已有喂食器采集进程运行") from None
            cfg = json.load(pairing, object_pairs_hook=_unique)
            if cfg.get("control") is True:
                run(cfg, os.fspath(path) + ".commands")
            else:
                run(cfg)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        raise SystemExit("无法读取喂食器配对配置，请核对文件和接入参数") from None


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("请提供喂食器配对文件路径")
    main(sys.argv[1])
