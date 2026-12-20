"""Forward USB DS18B20 readings and optionally bridge a paired water controller."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.client import HTTPException
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from urllib import error, request

from unit_camera import NoRedirect, ingest_endpoint
import water_change as awc


def read_probe(line):
    match = re.fullmatch(rb"probe_1_c=(-?\d{1,3}\.\d{1,3})", line.strip())
    if match:
        celsius = float(match[1])
        # A DS18B20 can still hold its power-on value before a conversion.
        if math.isfinite(celsius) and -55 <= celsius <= 125 and celsius != 85:
            return celsius
    return None


def temperature_api(config):
    endpoint = ingest_endpoint(config["endpoint"]) + "/water"
    client = request.build_opener(NoRedirect)
    headers = {"Authorization": "Bearer " + config["key"], "Content-Type": "application/json"}

    def send(body):
        try:
            with client.open(request.Request(endpoint, body, headers, method="PUT"), timeout=5):
                pass
        except error.HTTPError as exc:
            exc.close()
            if exc.code in (401, 403):
                raise PermissionError("Unit sensor authorization expired") from None
            raise

    return send


def sample(config, state, celsius):
    body = json.dumps({"asset": config["water_asset"], "at": int(time.time() * 1000),
                       "celsius": celsius}).encode()
    tmp = state.with_suffix(".tmp")
    tmp.write_bytes(body)
    tmp.replace(state)
    return body


@contextmanager
def serial_port(config, timeout):
    import serial

    with serial.Serial(port=None, baudrate=115200, timeout=timeout,
                       write_timeout=0.25, exclusive=True) as port:
        port.dtr = False
        port.rts = False
        port.port = config["serial_port"]
        port.open()
        port.reset_input_buffer()
        yield port


class ProbeStatus:
    """Rate-limit diagnostics without logging serial data, URLs or exceptions."""
    def __init__(self, label):
        self.label = label
        self.warn_at = 0
        self.failed = False

    def report(self, issue=None):
        if issue:
            now = time.monotonic()
            if now < self.warn_at:
                return
            self.warn_at = now + 60
        elif not self.failed:
            return
        self.failed = bool(issue)
        print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), self.label + (issue or "已恢复"),
              file=sys.stderr, flush=True)


def probe_readings(config):
    """Only reopen the read-only port. A paired controller has its own lifecycle."""
    usb = ProbeStatus("水温 USB 采集")
    while True:
        try:
            with serial_port(config, 1) as port:
                last = time.monotonic()
                for line in lines(port, max_age=2):
                    now = time.monotonic()
                    celsius = read_probe(line)
                    if celsius is not None:
                        last = now
                        usb.report()
                    elif now - last >= 30:
                        usb.report("连续 30 秒无有效读数，将重连")
                        break
                    yield celsius
        except PermissionError:
            raise
        except OSError:
            usb.report("连接失败，将重试")
        yield None
        time.sleep(3)


def collect(config, state):
    """Keep sampling during slow HTTPS requests. No backlog or replay."""
    send = temperature_api(config)
    cloud = ProbeStatus("水温云端上报")
    pending = None
    with ThreadPoolExecutor(max_workers=1) as worker, closing(probe_readings(config)) as readings:
        for celsius in readings:
            if pending is not None and pending.done():
                try:
                    pending.result()
                except PermissionError:
                    raise
                except (OSError, HTTPException):
                    cloud.report("失败，请检查网络和配对配置")
                else:
                    cloud.report()
                pending = None
            if celsius is not None:
                body = sample(config, state, celsius)
                if pending is None:
                    pending = worker.submit(send, body)


def lines(port, max_age=None):
    # A timed read may split a USB line. Drop the whole of any oversized frame.
    buf = bytearray()
    overflow = False
    started = None
    while True:
        part = port.readline(awc.MAX_FRAME)
        if max_age is not None and part:
            now = time.monotonic()
            if started is None:
                started = now
            elif now - started >= max_age:
                overflow = True  # Discard the late tail through its newline.
        if not overflow:
            buf.extend(part)
            overflow = len(buf) > awc.MAX_FRAME
        if part.endswith(b"\n"):
            if not overflow:
                yield bytes(buf)
            buf.clear()
            overflow = False
            started = None
        else:
            yield b""  # Bound direct stop waits even on a quiet or noisy link.


def collect_combined(config, cfg, path):
    with serial_port(config, 0.2) as port, awc.listen(path) as listener:
        state = Path(config["water_state"]) if "water_state" in config else None
        temp = awc.Uploader(temperature_api(config), "水温") if state else None
        bridge = awc.Bridge(cfg, listener)
        try:
            for line in lines(port):
                report = awc.read_report(line)
                if report is not None:
                    bridge.receive(port, report)
                elif temp:
                    celsius = read_probe(line)
                    if celsius is not None:
                        temp.take()
                        temp.submit(sample(config, state, celsius))
        finally:
            bridge.close()
            if temp:
                temp.close()


def direct_stop(config):
    """Only used when there is no listening gateway. Never sends arm or start."""
    with serial_port(config, 0.2) as port:
        deadline = time.monotonic() + awc.MAX_AGE
        previous = None
        for line in lines(port):
            if time.monotonic() >= deadline:
                return False
            s = awc.read_report(line)
            if s is None:
                continue
            if previous and s["boot"] == previous["boot"] and s["seq"] > previous["seq"] and awc.confirmed(s, "stop"):
                return True
            awc.write_command(port, awc.command(s, "stop"))
            previous = s


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--arm", action="store_true", help="向正在运行的采集进程请求一次现场解锁")
    actions.add_argument("--stop", action="store_true", help="现场停泵并锁定，无采集进程时尝试独占串口")
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        parser.error("Expected a private config (0600)")
    os.umask(0o077)
    config = json.loads(args.config.read_text())
    path = awc.socket_path(args.config) if "water_change" in config else None
    if args.arm or args.stop:
        if not path:
            parser.error("未配置 water_change")
        try:
            try:
                ok = awc.local_request(path, "stop" if args.stop else "arm")
            except (FileNotFoundError, ConnectionRefusedError):
                ok = args.stop and direct_stop(config)
        except OSError:
            ok = False
        if not ok:
            raise SystemExit("未确认停泵，请立即切断水泵电源并现场检查" if args.stop else
                             "未确认解锁，请检查采集进程、串口及安全开关")
        print("已确认停泵锁定" if args.stop else "已确认解锁，等待启动条件")
        return

    cfg = awc.settings(config) if path else None
    while True:
        try:
            if cfg:
                collect_combined(config, cfg, path)
            else:
                collect(config, Path(config["water_state"]))
        except PermissionError:
            raise
        except OSError:
            time.sleep(3)


if __name__ == "__main__":
    main()
