"""Single-owner USB water change bridge. Only the serial loop may write commands."""
from contextlib import contextmanager, suppress
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import queue
import re
import socket
import stat
import sys
import threading
import time
from urllib import error, parse, request

from unit_camera import NoRedirect


UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
ALARMS = {"tankHigh", "freshLow", "wasteHigh", "leak1", "leak2"}
FLAGS = ALARMS | {"lowWet", "highWet", "drain", "fill", "ready"}
REQUIRED = FLAGS | {"boot", "seq", "phase", "run", "fault", "elapsedMs"}
RUNNING = {"drain", "settle", "fill"}
LOCKED = {"locked", "fault"}
POLL_SECONDS = 2
MAX_AGE = 3
MAX_FRAME = 1024


def settings(config):
    cfg = config.get("water_change")
    if not isinstance(cfg, dict) or type(cfg.get("enabled", False)) is not bool:
        raise ValueError("Expected water_change configuration with boolean enabled")
    endpoint = cfg.get("endpoint", "")
    if not isinstance(endpoint, str) or re.search(r"[\s?#]", endpoint):
        raise ValueError("Invalid water change endpoint")
    url = parse.urlsplit(endpoint)
    if (url.scheme != "https" or not url.hostname or url.username is not None or url.query or
            url.fragment or not re.fullmatch("/app/v1/water-change/" + UUID, url.path)):
        raise ValueError("Expected a private HTTPS water change endpoint")
    key = cfg.get("key")
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", key) or key == config.get("key"):
        raise ValueError("Expected a separate water change pairing key")
    return {"endpoint": endpoint, "key": key, "enabled": cfg.get("enabled", False)}


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate field")
    return obj


def read_report(line):
    if not line.startswith(b"awc=") or len(line) > MAX_FRAME:
        return None
    try:
        s = json.loads(line[4:], object_pairs_hook=_unique)
        if not isinstance(s, dict) or not REQUIRED <= s.keys() <= REQUIRED | {"airC", "humidity"}:
            return None
        if not re.fullmatch("[0-9a-f]{16}", s["boot"]) or s["phase"] not in LOCKED | RUNNING | {"idle", "done"}:
            return None
        if any(type(s[k]) is not bool for k in FLAGS):
            return None
        if any(type(s[k]) is not int or not 0 <= s[k] <= 0xffffffff for k in ("seq", "elapsedMs")) or not s["seq"]:
            return None
        if s["run"] is not None and not re.fullmatch(UUID, s["run"]):
            return None
        if s["fault"] is not None and not re.fullmatch("[a-z][a-z0-9_]{0,47}", s["fault"]):
            return None
        for k, low, high in (("airC", -40, 125), ("humidity", 0, 100)):
            if k in s and (type(s[k]) not in (float, int) or not low <= s[k] <= high):
                return None
        return s
    except (ValueError, TypeError, RecursionError):
        return None


def healthy(s):
    return (not any(s[k] for k in ALARMS) and not s["drain"] and not s["fill"]
            and (s["lowWet"] or not s["highWet"]))


def command(state, op):
    return {"boot": state["boot"], "seq": state["seq"], "op": op}


def checked_reply(reply, report, current):
    """Validate the exact echo, then re-check physical eligibility at write time."""
    sent = report["state"]
    if (not isinstance(reply, dict) or type(reply.get("seq")) is not int or
            reply.get("boot") != sent["boot"] or reply["seq"] != sent["seq"] or
            current["boot"] != sent["boot"] or not 0 <= current["seq"] - sent["seq"] <= 8):
        return None
    if reply.get("op") in ("stop", "heartbeat") and reply.keys() == {"boot", "seq", "op"}:
        return reply
    if (reply.get("op") != "start" or
            reply.keys() != {"boot", "seq", "op", "run", "drainSec", "fillSec"} or
            not isinstance(reply["run"], str) or not re.fullmatch(UUID, reply["run"]) or
            any(type(reply[k]) is not int or not 3 <= reply[k] <= 120 for k in ("drainSec", "fillSec"))):
        return None
    if not report["enabled"]:
        return command(current, "stop")
    for s in (sent, current):
        if not (s["ready"] and s["phase"] in ("idle", "done") and healthy(s) and
                s["lowWet"] and s["highWet"] and s["run"] != reply["run"]):
            return None
    return reply


def write_command(port, cmd):
    data = b"awc!" + json.dumps(cmd, separators=(",", ":")).encode() + b"\n"
    if port.write(data) != len(data):
        raise OSError("Incomplete USB command")


class Uploader:
    """One in-flight request, no retry queue. A stalled network cannot hold USB."""
    def __init__(self, upload, label):
        self.upload = upload
        self.label = label
        self.tasks = queue.SimpleQueue()
        self.results = queue.SimpleQueue()
        self.busy = False
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        warn_at = 0
        while (task := self.tasks.get()) is not None:
            stamp, payload = task
            result = None
            try:
                if time.monotonic() - stamp <= MAX_AGE:
                    result = (stamp, payload, self.upload(payload))
            except (OSError, HTTPException, ValueError, RecursionError):
                if time.monotonic() >= warn_at:
                    print(self.label + "上报失败，请检查网络和配对配置", file=sys.stderr, flush=True)
                    warn_at = time.monotonic() + 60
            finally:
                self.results.put(result)

    def take(self):
        # Only the serial thread touches busy. A completion must be consumed
        # before a new request may be queued, even at a poll boundary.
        try:
            result = self.results.get_nowait()
        except queue.Empty:
            return None
        self.busy = False
        return result

    def submit(self, payload):
        if not self.busy:
            self.busy = True
            self.tasks.put((time.monotonic(), payload))

    def close(self):
        self.tasks.put(None)


def water_api(cfg):
    client = request.build_opener(NoRedirect)
    headers = {"Authorization": "Bearer " + cfg["key"], "Content-Type": "application/json"}

    def upload(payload):
        req = request.Request(cfg["endpoint"], json.dumps(payload).encode(), headers, method="PUT")
        try:
            with client.open(req, timeout=2) as resp:
                data = resp.read(MAX_FRAME + 1)
                if resp.status != 200 or len(data) > MAX_FRAME:
                    raise ValueError("Unexpected water change response")
                return json.loads(data, object_pairs_hook=_unique)
        except error.HTTPError as exc:
            exc.close()
            raise

    return upload


def socket_path(config_path):
    # Keep the AF_UNIX path short on macOS. The directory is private to the user.
    folder = Path("/tmp") / f"gh-water-{os.geteuid()}"
    folder.mkdir(mode=0o700, exist_ok=True)
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise PermissionError("Expected a private water control directory")
    return str(folder / hashlib.sha256(os.fsencode(config_path.resolve())).hexdigest()[:24])


@contextmanager
def listen(path):
    # Only create the socket after taking exclusive ownership of the serial port.
    with socket.socket(socket.AF_UNIX) as listener:
        Path(path).unlink(missing_ok=True)
        listener.bind(path)
        try:
            listener.listen(4)
            listener.setblocking(False)
            yield listener
        finally:
            Path(path).unlink(missing_ok=True)


@contextmanager
def level_feed(config_path):
    """Separate, read-only endpoint owned by the current USB session.

    A connection gets the next new controller frame only. There is no stored
    last-known value, command parser, audio stream or serial write on this path.
    """
    boot, seq = None, 0
    with listen(socket_path(config_path) + ".levels") as listener:
        def feed(state):
            nonlocal boot, seq
            if state["boot"] == boot and state["seq"] <= seq:
                return
            boot, seq = state["boot"], state["seq"]
            for _ in range(4):
                try:
                    peer, _ = listener.accept()
                except OSError:  # Includes EAGAIN. Inspection must never stall control.
                    break
                with peer, suppress(OSError):
                    peer.setblocking(False)
                    peer.sendall(b"awc=" + json.dumps(state, separators=(",", ":")).encode() + b"\n")

        yield feed


def show_levels(config_path):
    """Wait for one fresh report from the serial owner, never open USB directly."""
    try:
        with socket.socket(socket.AF_UNIX) as peer:
            peer.settimeout(MAX_AGE)
            peer.connect(socket_path(config_path) + ".levels")
            with peer.makefile("rb") as stream:
                line = stream.readline(MAX_FRAME + 1)
    except OSError:
        raise SystemExit("未收到新水位报告，请检查采集进程、USB 和固件版本") from None
    state = read_report(line) if line.endswith(b"\n") else None
    if state is None:
        raise SystemExit("水位报告无效或连接已断开")
    # A missing float must remain visible even while the controller is locked.
    fields = ("lowWet", "highWet", "phase", "drain", "fill", "ready", "fault")
    result = {k: state[k] for k in fields}
    result["alarms"] = sorted(k for k in ALARMS if state[k])
    if state["highWet"] and not state["lowWet"]:
        result["alarms"].append("level_conflict")
    print(json.dumps(result, separators=(",", ":")))


def local_request(path, op):
    with socket.socket(socket.AF_UNIX) as peer:
        peer.settimeout(MAX_AGE + 1)
        peer.connect(path)
        peer.sendall(f"{op} {time.monotonic()}\n".encode())
        return peer.recv(1) == b"1"


def acknowledge(peer, success):
    with peer, suppress(OSError):
        peer.sendall(b"1" if success else b"0")


def local_action(listener):
    chosen, action = None, None
    for _ in range(4):
        try:
            peer, _ = listener.accept()
        except BlockingIOError:
            break
        try:
            peer.settimeout(0.05)
            op, stamp = peer.recv(64).decode("ascii").split()
            if op in ("arm", "stop") and 0 <= time.monotonic() - float(stamp) < MAX_AGE:
                if not chosen or (op == "stop" and action == "arm"):
                    if chosen:
                        acknowledge(chosen, False)
                    chosen, action = peer, op
                    continue
        except (ValueError, OSError):
            pass
        acknowledge(peer, False)
    return chosen, action


def confirmed(state, op):
    phases = LOCKED if op == "stop" else {"idle"}
    return state["phase"] in phases and not state["drain"] and not state["fill"]


class Bridge:
    """A new instance per open port. Old replies and local requests die on disconnect."""
    def __init__(self, cfg, listener):
        self.listener = listener
        self.enabled = cfg["enabled"]
        self.cloud = Uploader(water_api(cfg), "换水")
        self.next_poll = 0
        self.boot = None
        self.last_seq = 0
        self.last_write = 0
        self.pending = None
        self.arm_until = 0

    def close(self):
        self.cloud.close()
        if self.pending:
            acknowledge(self.pending[0], False)

    def receive(self, port, s):
        same_boot = s["boot"] == self.boot
        if same_boot and s["seq"] <= self.last_seq:
            return
        if not same_boot:
            self.boot, self.last_write, self.next_poll = s["boot"], 0, 0
        if not same_boot or s["phase"] not in LOCKED or not healthy(s):
            self.arm_until = 0
        self.last_seq = s["seq"]
        if self.pending:
            peer, op = self.pending
            self.pending = None
            acknowledge(peer, same_boot and confirmed(s, op))

        cmd = None
        result = self.cloud.take()
        if result:
            stamp, report, reply = result
            if time.monotonic() - stamp < MAX_AGE:
                candidate = checked_reply(reply, report, s)
                if candidate and (candidate["seq"] > self.last_write or
                                  candidate["seq"] == self.last_write and candidate["op"] == "stop"):
                    cmd = candidate
                    # Do not clear a fault or a local stop before the paired
                    # backend has actually observed the locked controller.
                    prior = report["state"]
                    if (cmd["op"] == "heartbeat" and prior["phase"] in LOCKED and
                            prior["phase"] == s["phase"] and prior["fault"] == s["fault"] and
                            healthy(prior) and healthy(s)):
                        self.arm_until = stamp + 5
        if not self.enabled and (s["phase"] in RUNNING or s["drain"] or s["fill"]):
            cmd = command(s, "stop")

        peer, op = local_action(self.listener)
        if op == "stop" or (op == "arm" and self.enabled and time.monotonic() < self.arm_until
                             and same_boot and s["phase"] in LOCKED and healthy(s)
                             and (not cmd or cmd["op"] != "stop")):
            cmd = command(s, op)
            self.pending = peer, op
        elif peer:
            acknowledge(peer, False)
        if cmd:
            if cmd["op"] != "heartbeat":
                self.arm_until = 0
            write_command(port, cmd)
            self.last_write = cmd["seq"]
        now = time.monotonic()
        if now >= self.next_poll and not self.cloud.busy:
            self.cloud.submit({"at": int(time.time() * 1000), "state": s, "enabled": self.enabled})
            self.next_poll = now + POLL_SECONDS
