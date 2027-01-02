"""All USB, time-sensitive control and HTTPS examples are isolated fixtures."""
import base64
from contextlib import closing, nullcontext
import io
import json
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest.mock import ANY, MagicMock, Mock, patch
from urllib.error import HTTPError

import unit_water as unit
import water_change as awc


CONFIG = json.loads(Path(__file__).with_name("water_change.example.json").read_text())
CFG = CONFIG["water_change"]
RUN = "332fbff5-0f18-4da1-b895-8025d103a85a"
TEMP = {"endpoint": "https://camera.invalid/app/v1/camera-ingest/" + RUN,
        "key": "temperature-only", "water_asset": "fixture-temperature", "serial_port": "USB-fixture"}
READY = dict(boot="1234567890abcdef", seq=1, phase="idle", run=None, fault=None,
             lowWet=True, highWet=True, tankHigh=False, freshLow=False, wasteHigh=False,
             leak1=False, leak2=False, drain=False, fill=False, elapsedMs=0, ready=True)
LOCKED = dict(READY, phase="locked", ready=False)
START = dict(awc.command(READY, "start"), run=RUN, drainSec=3, fillSec=120)
REPORT = {"at": 1, "state": READY, "enabled": True}


def frame(state):
    return b"awc=" + json.dumps(state).encode() + b"\n"


def device(*inputs):
    port = Mock()
    port.readline.side_effect = [*inputs, KeyboardInterrupt()]
    port.write.side_effect = len
    return port


def writes(port):
    frames = [c.args[0] for c in port.write.call_args_list]
    assert all(s.startswith(b"awc!{") and s.endswith(b"}\n") and len(s) < 256 for s in frames)
    return [json.loads(s[4:]) for s in frames]


class Protocol(unittest.TestCase):
    def test_separate_pairing_and_disabled_default(self):
        self.assertEqual(awc.settings(CONFIG), CFG)
        self.assertFalse(awc.settings({"water_change": {"endpoint": CFG["endpoint"], "key": CFG["key"]}})["enabled"])
        with self.assertRaises(ValueError):
            awc.settings(dict(CONFIG, key=CFG["key"]))
        for bad in ({"key": "x"}, {"enabled": "false"}, {"enabled": 1},
                    *({"endpoint": e} for e in [CFG["endpoint"].replace("https", "http"),
                      CFG["endpoint"] + "?key=x", CFG["endpoint"] + "#secret", TEMP["endpoint"],
                      CFG["endpoint"].replace("https://", "https://u:p@")])):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                awc.settings({"water_change": dict(CFG, **bad)})

    def test_strict_reports_and_framing(self):
        air = dict(READY, airC=24.23, humidity=99.2)
        for s in (air, LOCKED, dict(READY, phase="fault", fault="level_conflict", run=RUN)):
            self.assertEqual(awc.read_report(frame(s)), s)
        for bad in ({"phase": "moving"}, {"boot": "bad"}, {"run": False}, {"seq": True}, {"elapsedMs": -1},
                    {"ready": 1}, {"leak1": None}, {"extra": "x"}, {"fault": "Bad"}, {"humidity": float("nan")}):
            self.assertIsNone(awc.read_report(frame(dict(READY, **bad))))
        self.assertIsNone(awc.read_report(frame(READY).replace(b'{"boot"', b'{"seq":2,"boot"')))
        self.assertIsNone(awc.read_report(b"probe_1_c=23.4\n"))
        data = frame(air)
        stream = unit.lines(device(b"X" * awc.MAX_FRAME, data, data[:40], b"", data[40:]))
        self.assertEqual([next(stream) for _ in range(3)], [b""] * 3)
        self.assertEqual(next(stream), data)

    def test_bound_reply_and_recheck_before_start(self):
        self.assertEqual(awc.checked_reply(START, REPORT, READY), START)
        for bad in ({"boot": "0" * 16}, {"seq": 2}, {"seq": True}, {"op": "arm"}, {"extra": True},
                    {"run": "invalid"}, {"drainSec": 2}, {"fillSec": 121}, {"fillSec": True}, {"op": ["start"]}):
            self.assertIsNone(awc.checked_reply(dict(START, **bad), REPORT, READY))
        for change in ({"boot": "0" * 16}, {"seq": 10}, {"seq": 0}, {"ready": False}, {"phase": "locked"},
                       {"drain": True}, {"lowWet": False}, {"highWet": False}, {"run": RUN},
                       *({flag: True} for flag in awc.ALARMS)):
            self.assertIsNone(awc.checked_reply(START, REPORT, dict(READY, **change)))
        self.assertIsNone(awc.checked_reply(START, dict(REPORT, state=LOCKED), READY))
        self.assertIsNone(awc.checked_reply(awc.command(READY, "arm"), REPORT, LOCKED))
        self.assertEqual(awc.checked_reply(START, dict(REPORT, enabled=False), READY), awc.command(READY, "stop"))

    @patch("water_change.request.build_opener")
    def test_private_put_bounded_and_never_redirected(self, opener):
        send = awc.water_api(CFG)
        opener.assert_called_once_with(awc.NoRedirect)
        resp = opener.return_value.open.return_value.__enter__.return_value
        resp.status = 200
        resp.read.return_value = json.dumps(START).encode()
        self.assertEqual(send(REPORT), START)
        req = opener.return_value.open.call_args.args[0]
        self.assertEqual(req.full_url, CFG["endpoint"])
        self.assertEqual(req.method, "PUT")
        self.assertEqual(req.get_header("Authorization"), "Bearer " + CFG["key"])
        self.assertEqual(json.loads(req.data), REPORT)
        resp.read.return_value = b" " * (awc.MAX_FRAME + 1)
        with self.assertRaises(ValueError):
            send(REPORT)
        stream = io.BytesIO(b"private")
        opener.return_value.open.side_effect = HTTPError("private", 401, "private", {}, stream)
        with self.assertRaises(HTTPError):
            send(REPORT)
        self.assertTrue(stream.closed)


class Bridge(unittest.TestCase):
    def setUp(self):
        self.port = device()
        self.listener = Mock()
        self.listener.accept.side_effect = BlockingIOError
        with patch("water_change.Uploader") as uploader:
            self.cloud = uploader.return_value
            self.cloud.busy = False
            self.cloud.take.return_value = None
            self.bridge = awc.Bridge(dict(CFG, enabled=True), self.listener)
        self.addCleanup(self.bridge.close)

    def test_one_shot_latest_frame_and_silence_on_timeout_or_restart(self):
        self.bridge.receive(self.port, READY)
        sent = self.cloud.submit.call_args.args[0]
        self.assertTrue(sent["enabled"])
        self.assertEqual(sent["state"], READY)
        self.cloud.take.return_value = time.monotonic(), sent, START
        self.bridge.receive(self.port, dict(READY, seq=2))
        self.cloud.take.return_value = time.monotonic(), sent, START
        self.bridge.receive(self.port, dict(READY, seq=3))
        old = dict(READY, seq=3)
        self.cloud.take.return_value = time.monotonic() - 4, dict(REPORT, state=old), awc.command(old, "heartbeat")
        self.bridge.receive(self.port, dict(READY, seq=4))
        self.cloud.take.return_value = time.monotonic(), sent, START
        self.bridge.receive(self.port, dict(READY, boot="f" * 16))
        self.assertEqual(writes(self.port), [START])

    def test_fresh_heartbeat_and_cloud_stop_override_local_arm(self):
        self.bridge.receive(self.port, READY)
        self.cloud.take.return_value = time.monotonic(), REPORT, awc.command(READY, "heartbeat")
        self.bridge.receive(self.port, dict(READY, seq=2))
        peer = MagicMock()
        self.cloud.take.return_value = time.monotonic(), REPORT, awc.command(READY, "stop")
        with patch("water_change.local_action", return_value=(peer, "arm")):
            self.bridge.receive(self.port, dict(LOCKED, seq=3))
        peer.sendall.assert_called_once_with(b"0")
        self.assertEqual(writes(self.port), [awc.command(READY, "heartbeat"), awc.command(READY, "stop")])

    def test_disabled_stops_even_between_pumps_without_cloud(self):
        self.bridge.enabled = False
        state = dict(READY, run=RUN, phase="settle", ready=False, highWet=False, lowWet=False)
        self.bridge.receive(self.port, state)
        self.assertEqual(writes(self.port), [awc.command(state, "stop")])
        self.assertFalse(self.cloud.submit.call_args.args[0]["enabled"])

    def test_local_arm_once_only_healthy_and_same_session(self):
        self.bridge.receive(self.port, LOCKED)
        peer = MagicMock()
        with patch("water_change.local_action", return_value=(peer, "arm")):
            self.bridge.receive(self.port, dict(LOCKED, seq=2, leak1=True))
            self.bridge.receive(self.port, dict(LOCKED, seq=3, lowWet=False))
            self.bridge.receive(self.port, dict(LOCKED, boot="0" * 16))
        self.assertFalse(self.port.write.called)
        with patch("water_change.local_action", return_value=(peer, "arm")):
            first = dict(LOCKED, boot="0" * 16)
            self.cloud.take.return_value = time.monotonic(), dict(REPORT, state=first), awc.command(first, "heartbeat")
            s = dict(LOCKED, boot="0" * 16, seq=2, lowWet=False, highWet=False)
            self.bridge.receive(self.port, s)
        self.bridge.receive(self.port, dict(s, seq=3, phase="idle"))
        self.bridge.receive(self.port, dict(s, seq=4, phase="fault"))
        self.assertEqual(writes(self.port), [awc.command(s, "arm")])
        peer.sendall.assert_called_with(b"1")

    def test_arm_needs_enabled_and_fresh_cloud_observation_of_lock(self):
        self.bridge.receive(self.port, LOCKED)
        peer = MagicMock()
        with patch("water_change.local_action", return_value=(peer, "arm")):
            self.bridge.receive(self.port, dict(LOCKED, seq=2))
            self.bridge.enabled = False
            self.cloud.take.return_value = time.monotonic(), dict(REPORT, state=LOCKED), awc.command(LOCKED, "heartbeat")
            self.bridge.receive(self.port, dict(LOCKED, seq=3))
        self.assertEqual(writes(self.port), [awc.command(LOCKED, "heartbeat")])
        self.assertEqual(peer.sendall.call_count, 2)
        peer.sendall.assert_called_with(b"0")

    def test_local_stop_preempts_cloud_and_needs_firmware_confirmation(self):
        self.bridge.receive(self.port, READY)
        self.cloud.take.return_value = time.monotonic(), REPORT, START
        with TemporaryDirectory() as directory:
            path = str(Path(directory) / "control")
            with awc.listen(path) as listener, socket.socket(socket.AF_UNIX) as peer:
                self.bridge.listener = listener
                peer.settimeout(1)
                peer.connect(path)
                peer.sendall(f"stop {time.monotonic()}\n".encode())
                s = dict(READY, seq=2)
                self.bridge.receive(self.port, s)
                self.bridge.receive(self.port, dict(LOCKED, seq=3))
                self.assertEqual(peer.recv(1), b"1")
                self.assertEqual(writes(self.port), [awc.command(s, "stop")])
            self.assertFalse(Path(path).exists())

    def test_direct_stop_and_exclusive_usb(self):
        draining = dict(READY, run=RUN, drain=True, phase="drain", ready=False)
        port = device(b"probe_1_c=24.3\n", frame(draining), frame(dict(LOCKED, seq=2)))
        serial = Mock()
        serial.Serial.return_value = nullcontext(port)
        with patch.dict(sys.modules, {"serial": serial}):
            self.assertTrue(unit.direct_stop(CONFIG))
        self.assertTrue(serial.Serial.call_args.kwargs["exclusive"])
        self.assertEqual(port.port, CONFIG["serial_port"])
        self.assertFalse(port.dtr)
        self.assertFalse(port.rts)
        port.reset_input_buffer.assert_called_once()
        self.assertEqual(writes(port), [awc.command(draining, "stop")])

    def test_old_or_competing_local_arm_is_not_queued_behind_stop(self):
        with TemporaryDirectory() as directory:
            path = str(Path(directory) / "control")
            with awc.listen(path) as listener:
                peers = []
                for op, age in (("arm", 5), ("arm", 0), ("stop", 0)):
                    peer = socket.socket(socket.AF_UNIX)
                    self.addCleanup(peer.close)
                    peer.settimeout(1)
                    peer.connect(path)
                    peer.sendall(f"{op} {time.monotonic() - age}\n".encode())
                    peers.append(peer)
                chosen, op = awc.local_action(listener)
                self.assertEqual(op, "stop")
                awc.acknowledge(chosen, True)
                self.assertEqual([p.recv(1) for p in peers], [b"0", b"0", b"1"])
                self.assertEqual(awc.local_action(listener), (None, None))

    def test_cli_arm_never_opens_serial_or_starts_service(self):
        with TemporaryDirectory() as directory, patch("unit_water.direct_stop", return_value=True) as direct, \
                patch("unit_water.collect_combined") as service, patch("water_change.socket_path", return_value="fixture"), \
                patch("water_change.local_request", side_effect=FileNotFoundError), patch("builtins.print"):
            path = Path(directory) / "unit.json"
            path.write_text(json.dumps(CONFIG))
            path.chmod(0o600)
            with patch.object(os, "umask"), patch.object(sys, "argv", ["unit_water.py", str(path), "--arm"]), \
                    self.assertRaisesRegex(SystemExit, "未确认解锁"):
                unit.main()
            direct.assert_not_called()
            service.assert_not_called()
            with patch.object(os, "umask"), patch.object(sys, "argv", ["unit_water.py", str(path), "--stop"]):
                unit.main()
            direct.assert_called_once_with(CONFIG)


class Temperature(unittest.TestCase):
    def test_power_on_value_and_late_usb_fragments_are_not_readings(self):
        for invalid in (b"85.0", b"85.000", b"-127.0", b"unavailable"):
            self.assertIsNone(unit.read_probe(b"probe_1_c=" + invalid + b"\n"))
        port = device(b"probe_1_c=24.1", b"25\r\n", b"probe_1_c=25.1", b"", b"25\n", b"probe_1_c=26.0\n")
        with patch("unit_water.time") as clock:
            clock.monotonic.side_effect = [0, 0.1, 1, 12, 13]
            stream = unit.lines(port, max_age=2)
            self.assertEqual([unit.read_probe(next(stream)) for _ in range(5)],
                             [None, 24.125, None, None, 26.0])

    def test_no_good_readings_reopens_exclusively_and_same_temperature_keeps_it_open(self):
        now = 0
        def ticks(*frames):
            def read(_):
                nonlocal now
                now += 10
                return next(inputs)
            inputs = iter(frames)
            return read

        first, second = MagicMock(), MagicMock()
        first.readline.side_effect = ticks(b"", b"probe_1_c=unavailable\n", b"probe_1_c=85.000\n")
        second.readline.side_effect = ticks(*[b"probe_1_c=24.125\n"] * 4)
        serial = Mock()
        serial.Serial.side_effect = [first, OSError("private"), second]
        for port in (first, second):
            port.__enter__.return_value = port
        with patch.dict(sys.modules, {"serial": serial}), patch("unit_water.time") as clock, \
                patch("sys.stderr", new_callable=io.StringIO) as log:
            clock.monotonic.side_effect = lambda: now
            clock.strftime.return_value = "time"
            readings = unit.probe_readings(TEMP)
            try:
                self.assertEqual([next(readings) for _ in range(3)], [None] * 3)
                first.__exit__.assert_called_once()
                self.assertIsNone(next(readings))
                self.assertEqual([next(readings) for _ in range(4)], [24.125] * 4)
            finally:
                readings.close()
            self.assertEqual(serial.Serial.call_count, 3)
            self.assertTrue(serial.Serial.call_args.kwargs["exclusive"])
            for port in (first, second):
                port.reset_input_buffer.assert_called_once()
                port.write.assert_not_called()
                self.assertFalse(port.dtr)
                self.assertFalse(port.rts)
            self.assertEqual(log.getvalue().count("水温 USB 采集"), 2)
            self.assertIn("连续 30 秒", log.getvalue())
            self.assertIn("已恢复", log.getvalue())
            self.assertNotIn("private", log.getvalue())

    def test_slow_upload_does_not_delay_local_state_or_queue_replays(self):
        started, release = threading.Event(), threading.Event()
        sent = []
        def send(body):
            sent.append(json.loads(body))
            started.set()
            release.wait(2)

        def readings(_, levels_path):
            self.assertIsNone(levels_path)
            yield 21.0
            self.assertTrue(started.wait(1))
            yield 21.0
            yield 22.0
            self.assertEqual(json.loads(state.read_bytes()), dict(asset=TEMP["water_asset"], at=3000, celsius=22))
            release.set()

        with TemporaryDirectory() as directory, patch("unit_water.probe_readings", readings), \
                patch("unit_water.temperature_api", return_value=send), patch("unit_water.time") as clock:
            state = Path(directory) / "water.json"
            clock.time.side_effect = [1, 2, 3]
            unit.collect(TEMP, state)
            self.assertEqual(sent, [dict(asset=TEMP["water_asset"], at=1000, celsius=21)])

    def test_cloud_failure_logging_recovery_and_terminal_auth_denial(self):
        port = device(*[b"probe_1_c=24.125\n"] * 4, b"")
        with TemporaryDirectory() as directory, patch("unit_water.serial_port", return_value=nullcontext(port)), \
                patch("unit_water.ThreadPoolExecutor") as pool, patch("sys.stderr", new_callable=io.StringIO) as log:
            submit = pool.return_value.__enter__.return_value.submit
            submit.return_value.done.return_value = True
            submit.return_value.result.side_effect = [OSError("private"), OSError("private"), None, PermissionError()]
            with self.assertRaises(PermissionError):
                unit.collect(TEMP, Path(directory) / "water.json")
            self.assertEqual(submit.call_count, 4)
            self.assertEqual(log.getvalue().count("上报失败"), 1)
            self.assertEqual(log.getvalue().count("上报已恢复"), 1)
            self.assertNotIn("private", log.getvalue())

    def test_legacy_probe_never_writes_usb(self):
        port = device(frame(READY), b"probe_1_c=unavailable\n", b"probe_1_c=126.0\n", b"probe_1_c=24.125\n")
        with TemporaryDirectory() as directory, patch("unit_water.serial_port", return_value=nullcontext(port)), \
                patch("unit_water.request.build_opener") as client:
            state = Path(directory) / "water.json"
            with self.assertRaises(KeyboardInterrupt):
                unit.collect(TEMP, state)
            req = client.return_value.open.call_args.args[0]
            self.assertEqual(req.full_url, TEMP["endpoint"] + "/water")
            self.assertEqual(req.get_header("Authorization"), "Bearer " + TEMP["key"])
            self.assertEqual(json.loads(req.data)["celsius"], 24.125)
            self.assertEqual(req.data, state.read_bytes())
            self.assertFalse(port.write.called)

    @patch("unit_report.sys.platform", "darwin")
    def test_temperature_uses_own_route_accepts_204_and_preserves_auth_failure(self):
        with (patch("socket.create_connection", side_effect=AssertionError("unexpected network")),
              patch("unit_camera.InterfaceHTTPSConnection") as factory):
            conn = factory.return_value
            responses = []
            for code in (204, 204, 403):
                response = MagicMock(status=code, length=0, reason="fixture")
                response.__enter__.return_value = response
                response.read.return_value = b""
                responses.append(response)
            conn.getresponse.side_effect = responses
            send = unit.temperature_api(dict(TEMP, report_interface="en0", ingest_interface="en1"))
            send(b"first")
            send(b"second")
            with self.assertRaises(PermissionError):
                send(b"denied")
            factory.assert_called_once_with("camera.invalid", None, "en0")
            self.assertEqual([c.args[:3] for c in conn.request.call_args_list], [
                ("PUT", "/app/v1/camera-ingest/" + RUN + "/water", body)
                for body in (b"first", b"second", b"denied")])
            conn.close.assert_called_once()

    def test_stalled_temperature_does_not_delay_safety_or_steal_serial(self):
        started, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        def blocked(_):
            started.set()
            release.wait(2)

        def readings(_):
            yield b"probe_1_c=21.0\n"
            self.assertTrue(started.wait(1))
            yield frame(dict(READY, ready=False, phase="drain", drain=True, run=RUN))

        port, listener = device(), Mock()
        listener.accept.side_effect = BlockingIOError
        with TemporaryDirectory() as directory, patch("unit_water.serial_port", return_value=nullcontext(port)) as usb, \
                patch("unit_water.temperature_api", return_value=blocked), patch("water_change.water_api", return_value=blocked), \
                patch("water_change.listen", return_value=nullcontext(listener)), patch("unit_water.lines", readings):
            state = Path(directory) / "water.json"
            unit.collect_combined(dict(TEMP, water_state=str(state)), CFG, "fixture")
            self.assertEqual(json.loads(state.read_bytes())["celsius"], 21)
            usb.assert_called_once()
            self.assertEqual(writes(port), [awc.command(READY, "stop")])


class Microphone(unittest.TestCase):
    packet = bytes(range(256)) * 2 + bytes(range(128))
    line = b"mic_pcm=" + base64.b64encode(packet) + b"\n"
    config = dict(TEMP, esp32_audio_socket="/fixture/audio.sock", audio=True)

    @staticmethod
    def stream(*chunks):
        port = Mock(in_waiting=64000)
        port.read.side_effect = [*chunks, KeyboardInterrupt()]
        return port

    def test_mixed_usb_sends_pcm_locally_and_only_temperature_to_https(self):
        data = self.line + b"probe_1_c=24.125\r\n" + self.line[:-1] + b"\r\n"
        cut = len(self.line) + 8
        port = self.stream(data[:110], data[110:cut], data[cut:])
        serial = Mock()
        serial.Serial.return_value = nullcontext(port)
        with TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as receiver, \
                patch.dict(sys.modules, {"serial": serial}), patch("unit_water.temperature_api") as api:
            dest = str(Path(directory) / "mic.sock")
            receiver.bind(dest)
            receiver.settimeout(1)
            state = Path(directory) / "water.json"
            with self.assertRaises(KeyboardInterrupt):
                unit.collect(dict(self.config, esp32_audio_socket=dest), state)
            self.assertEqual([receiver.recv(1024), receiver.recv(1024)], [self.packet] * 2)
            self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
            self.assertTrue(serial.Serial.call_args.kwargs["exclusive"])
            port.readline.assert_not_called()
            port.write.assert_not_called()
            self.assertTrue(all(call.args == (4096,) for call in port.read.call_args_list))
            api.return_value.assert_called_once_with(state.read_bytes())
            self.assertEqual(json.loads(state.read_bytes()), dict(
                asset=TEMP["water_asset"], at=ANY, celsius=24.125))
            self.assertEqual(set(Path(directory).iterdir()), {Path(dest), state})

    def test_audio_requires_explicit_consent_even_on_fast_usb(self):
        for choice in (None, False, 1, "true"):
            port = self.stream(self.line + b"probe_1_c=22.0\n")
            config = dict(self.config, audio=choice)
            if choice is None:
                del config["audio"]
            serial = Mock()
            serial.Serial.return_value = nullcontext(port)
            with self.subTest(choice=choice), patch.dict(sys.modules, {"serial": serial}), \
                    patch("unit_water.socket.socket") as sock, closing(unit.probe_readings(config)) as readings:
                self.assertIsNone(next(readings))
                self.assertEqual(next(readings), 22.0)
                self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
                sock.assert_not_called()

    def test_only_unpaired_esp32_audio_changes_the_serial_protocol(self):
        for config in (TEMP, dict(TEMP, audio=True), dict(self.config, esp32_audio_socket=""),
                       dict(self.config, water_change=dict(CFG, enabled=False))):
            serial = Mock()
            port = device(b"probe_1_c=23.5\n")
            serial.Serial.return_value = nullcontext(port)
            with patch.dict(sys.modules, {"serial": serial}), patch("unit_water.socket.socket") as sock, \
                    closing(unit.probe_readings(config)) as readings:
                self.assertEqual(next(readings), 23.5)
                self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 115200)
                port.read.assert_not_called()
                sock.assert_not_called()

    def test_invalid_socket_path_mutes_audio_but_keeps_thermometer(self):
        for bad in ("mic.sock", "/tmp/bad\0name", 123, "/" + "a" * 103):
            config = dict(self.config, esp32_audio_socket=bad)
            serial = Mock()
            serial.Serial.return_value = nullcontext(self.stream(self.line + b"probe_1_c=23.5\n"))
            with self.subTest(bad=bad), patch.dict(sys.modules, {"serial": serial}), \
                    patch("unit_water.socket.socket") as sock, patch("sys.stderr", new_callable=io.StringIO) as log, \
                    closing(unit.probe_readings(config)) as readings:
                self.assertIsNone(next(readings))
                self.assertEqual(next(readings), 23.5)
                self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
                self.assertEqual(log.getvalue(), "麦克风路径无效，仅采集水温\n")
                sock.assert_not_called()

    def test_bad_audio_never_reaches_the_socket(self):
        sender = Mock()
        for bad in (self.line[:-1], b" " + self.line, self.line + b"\n", self.line.replace(b"=", b"?"),
                    b"mic_pcm=" + b"!" * 856 + b"\n", self.line[:-4] + b"z==\n",
                    b"mic_pcm=" + base64.b64encode(self.packet[:-1]) + b"\n",
                    b"mic_pcm=" + base64.b64encode(self.packet + b"X") + b"\n"):
            unit.forward_pcm(sender, "/fixture/audio.sock", bad)
        sender.sendto.assert_not_called()

    def test_unavailable_or_full_socket_and_overflow_do_not_restart_probe(self):
        port = self.stream(b"x" * awc.MAX_FRAME, self.line, self.line * 3 + b"probe_1_c=21.0\n")
        with patch("unit_water.serial_port", return_value=nullcontext(port)) as usb, \
                patch("unit_water.socket.socket") as sock, patch("sys.stderr", new_callable=io.StringIO) as log:
            sender = sock.return_value.__enter__.return_value
            sender.sendto.side_effect = [FileNotFoundError(), BlockingIOError(), 640]
            observations = []
            with self.assertRaises(KeyboardInterrupt):
                for celsius in unit.probe_readings(self.config):
                    if celsius is not None:
                        observations.append(celsius)
            self.assertEqual(observations, [21.0])
            sender.setblocking.assert_called_once_with(False)
            self.assertEqual(sender.sendto.call_count, 3)
            self.assertEqual(log.getvalue(), "")
            usb.assert_called_once()

    def test_explicit_probe_fault_keeps_mic_live_without_faking_temperature(self):
        port = self.stream()
        chunks = iter([b"probe_1_c=unavailable\r\n", self.line] * 4 + [b"probe_1_c=23.125\n"])
        def tick(_):
            clock.monotonic.return_value += 6
            return next(chunks)
        port.read.side_effect = tick
        with patch("unit_water.serial_port", return_value=nullcontext(port)) as usb, \
                patch("unit_water.socket.socket") as sender, patch("unit_water.time") as clock, \
                patch("sys.stderr", new_callable=io.StringIO) as log, closing(unit.probe_readings(self.config)) as readings:
            clock.monotonic.return_value = 0
            self.assertEqual([next(readings) for _ in range(9)], [None] * 8 + [23.125])
            self.assertEqual(sender.return_value.__enter__.return_value.sendto.call_count, 4)
            self.assertEqual(log.getvalue().count("探头不可用"), 1)
            self.assertIn("已恢复", log.getvalue())
            usb.assert_called_once()
            clock.sleep.assert_not_called()

    def test_audio_and_quiet_reads_do_not_mask_missing_probe(self):
        first = self.stream()
        chunks = iter([self.line, b"", self.line])
        def tick(_):
            clock.monotonic.return_value += 10
            return next(chunks)
        first.read.side_effect = tick
        second = self.stream(b"probe_1_c=20.0\n")
        sender = MagicMock()
        with patch("unit_water.serial_port", side_effect=[nullcontext(first), nullcontext(second)]) as usb, \
                patch("unit_water.socket.socket", side_effect=[sender, OSError()]), patch("unit_water.time") as clock, \
                patch("sys.stderr", new_callable=io.StringIO) as log, closing(unit.probe_readings(self.config)) as readings:
            clock.monotonic.return_value = 0
            self.assertEqual([next(readings) for _ in range(4)], [None, None, None, 20.0])
            self.assertEqual(sender.__enter__.return_value.sendto.call_count, 2)
            self.assertIn("连续 30 秒", log.getvalue())
            self.assertIn("已恢复", log.getvalue())
            self.assertEqual(usb.call_count, 2)
            clock.sleep.assert_called_once_with(3)


class WaterChangeMic(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "unit.json"
        self.state = self.path.with_name("water.json")
        self.config = dict(Microphone.config, usb_profile="water-change-mic", water_state=str(self.state))

    def run_cli(self, config, *actions):
        self.path.write_text(json.dumps(config))
        self.path.chmod(0o600)
        with patch.object(os, "umask"), patch.object(sys, "argv", ["unit_water.py", str(self.path), *actions]):
            unit.main()

    def test_mixed_usb_publishes_levels_locally_without_pairing_or_commands(self):
        status = frame(dict(LOCKED, highWet=False))
        bad = frame(dict(READY, lowWet=1)) + b"x" * awc.MAX_FRAME + frame(READY)
        port = Microphone.stream(Microphone.line[:100], Microphone.line[100:] + bad[:1000],
                                 bad[1000:] + status[:35], status[35:] + b"probe_1_c=24.125\n")
        serial, feed = Mock(), Mock()
        serial.Serial.return_value = nullcontext(port)
        with patch.dict(sys.modules, {"serial": serial}), patch("unit_water.temperature_api") as api, \
                patch("water_change.level_feed", return_value=nullcontext(feed)) as session, \
                patch("water_change.listen") as control, patch("water_change.Bridge") as bridge, \
                patch("unit_water.socket.socket") as sock, patch("sys.stderr", new_callable=io.StringIO) as log:
            with self.assertRaises(KeyboardInterrupt):
                self.run_cli(self.config)
            session.assert_called_once_with(self.path)
            feed.assert_called_once_with(dict(LOCKED, highWet=False))
            sock.return_value.__enter__.return_value.sendto.assert_called_once_with(
                Microphone.packet, self.config["esp32_audio_socket"])
            control.assert_not_called()
            bridge.assert_not_called()
            port.write.assert_not_called()
            self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
            api.return_value.assert_called_once_with(self.state.read_bytes())
            self.assertEqual(json.loads(self.state.read_bytes()), dict(
                asset=TEMP["water_asset"], at=ANY, celsius=24.125))
            self.assertEqual(log.getvalue(), "")

    def test_paired_mode_controls_first_even_with_full_mic_socket(self):
        draining = dict(READY, phase="drain", ready=False, drain=True, run=RUN)
        status = frame(draining)
        port = Microphone.stream(Microphone.line + b"probe_1_c=22.5\nawc={}\n" + status[:12], status[12:])
        port.write.side_effect = len
        listener, serial, sender = Mock(), Mock(), Mock()
        listener.accept.side_effect = BlockingIOError
        serial.Serial.return_value = nullcontext(port)
        sender.sendto.side_effect = BlockingIOError
        feed = Mock(side_effect=lambda _: self.assertEqual(writes(port), [awc.command(draining, "stop")]))
        temp, cloud = Mock(), Mock(busy=False)
        cloud.take.return_value = None
        with patch.dict(sys.modules, {"serial": serial}), patch("water_change.socket_path", return_value="fixture"), \
                patch("water_change.listen", return_value=nullcontext(listener)), \
                patch("water_change.level_feed", return_value=nullcontext(feed)), \
                patch("unit_water.audio_sender", return_value=nullcontext(sender)), \
                patch("water_change.Uploader", side_effect=[temp, cloud]), \
                patch("sys.stderr", new_callable=io.StringIO) as log:
            with self.assertRaises(KeyboardInterrupt):
                self.run_cli(dict(self.config, water_change=dict(CFG, enabled=False)))
        self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
        port.readline.assert_not_called()
        self.assertTrue(all(c.args == (4096,) for c in port.read.call_args_list))
        feed.assert_called_once_with(draining)
        sender.sendto.assert_called_once_with(Microphone.packet, self.config["esp32_audio_socket"])
        temp.submit.assert_called_once_with(self.state.read_bytes())
        cloud.submit.assert_called_once_with(dict(at=ANY, state=draining, enabled=False))
        self.assertEqual(log.getvalue(), "")

    def test_muted_and_invalid_audio_preserve_fast_mode_and_safety(self):
        for audio in (None, False, 1, "true", True):
            config = dict(self.config, audio=audio, water_change=CFG)
            if audio is True:
                config["esp32_audio_socket"] = "bad.sock"
            serial = Mock()
            port = Microphone.stream(Microphone.line + frame(LOCKED))
            serial.Serial.return_value = nullcontext(port)
            with self.subTest(audio=audio), patch.dict(sys.modules, {"serial": serial}), \
                    patch("water_change.listen", return_value=nullcontext(Mock())), \
                    patch("water_change.Bridge") as bridge, patch("water_change.Uploader"), \
                    patch("unit_water.socket.socket") as sock, patch("sys.stderr", new_callable=io.StringIO) as log:
                with self.assertRaises(KeyboardInterrupt):
                    unit.collect_combined(config, CFG, "fixture")
                self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
                bridge.return_value.receive.assert_called_once_with(port, LOCKED)
                sock.assert_not_called()
                self.assertNotIn("mic_pcm", log.getvalue())
                self.assertNotIn("bad.sock", log.getvalue())

    def test_direct_stop_handles_mixed_stream_even_without_audio_settings(self):
        config = dict(CONFIG, usb_profile="water-change-mic")
        port = Microphone.stream(Microphone.line + frame(READY), frame(dict(LOCKED, seq=2)))
        port.write.side_effect = len
        serial = Mock()
        serial.Serial.return_value = nullcontext(port)
        with patch.dict(sys.modules, {"serial": serial}), patch("unit_water.socket.socket") as sock:
            self.assertTrue(unit.direct_stop(config))
        self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
        self.assertTrue(serial.Serial.call_args.kwargs["exclusive"])
        self.assertEqual(writes(port), [awc.command(READY, "stop")])
        port.readline.assert_not_called()
        sock.assert_not_called()

    def test_legacy_paired_with_audio_path_stays_at_115200_without_local_audio_or_levels(self):
        port = device(Microphone.line, frame(LOCKED))
        serial = Mock()
        serial.Serial.return_value = nullcontext(port)
        with patch.dict(sys.modules, {"serial": serial}), patch("water_change.socket_path", return_value="fixture"), \
                patch("water_change.listen", return_value=nullcontext(Mock())), patch("water_change.Bridge") as bridge, \
                patch("water_change.level_feed") as listener, patch("unit_water.socket.socket") as sock:
            with self.assertRaises(KeyboardInterrupt):
                self.run_cli(dict(Microphone.config, water_change=CFG))
        self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 115200)
        port.read.assert_not_called()
        bridge.return_value.receive.assert_called_once_with(port, LOCKED)
        listener.assert_not_called()
        sock.assert_not_called()

    def test_unpaired_can_read_levels_and_probe_without_mic(self):
        port = Microphone.stream(Microphone.line + frame(LOCKED) + b"probe_1_c=25.0\n")
        serial, feed = Mock(), Mock()
        serial.Serial.return_value = nullcontext(port)
        config = dict(TEMP, usb_profile="water-change-mic")
        with patch.dict(sys.modules, {"serial": serial}), patch("unit_water.socket.socket") as sock, \
                patch("water_change.level_feed", return_value=nullcontext(feed)), \
                closing(unit.probe_readings(config, self.path)) as readings:
            self.assertEqual([next(readings) for _ in range(3)], [None, None, 25.0])
        self.assertEqual(serial.Serial.call_args.kwargs["baudrate"], 921600)
        feed.assert_called_once_with(LOCKED)
        sock.assert_not_called()
        port.write.assert_not_called()

    def test_levels_command_and_profile_errors_never_open_serial(self):
        with patch("unit_water.serial_port") as usb, patch("water_change.level_feed") as feed, \
                patch("water_change.show_levels") as show, patch("water_change.local_request") as control, \
                patch("sys.stderr", new_callable=io.StringIO) as log:
            self.run_cli(self.config, "--levels")
            show.assert_called_once_with(self.path)
            for settings, actions in [(TEMP, ["--levels"]), (self.config, ["--levels", "--arm"]),
                                      (self.config, ["--levels", "--stop"]), (self.config, ["--arm"]),
                                      (dict(CONFIG, usb_profile="typo"), ["--stop"]),
                                      (dict(TEMP, usb_profile=None), [])]:
                with self.subTest(actions=actions), self.assertRaises(SystemExit):
                    self.run_cli(settings, *actions)
            self.assertIn("usb_profile", log.getvalue())
            control.assert_not_called()
            feed.assert_not_called()
            usb.assert_not_called()
            show.assert_called_once()

    def test_passive_listener_lifetime_follows_exclusive_port(self):
        first = Microphone.stream()
        first.read.side_effect = OSError
        session = MagicMock()
        with patch("unit_water.serial_port", side_effect=[OSError, nullcontext(first)]), \
                patch("water_change.level_feed", return_value=session) as listener, \
                patch("unit_water.audio_sender", return_value=nullcontext(None)), \
                patch("unit_water.time.sleep"), patch("sys.stderr", new_callable=io.StringIO), \
                closing(unit.probe_readings(self.config, self.path)) as readings:
            self.assertIsNone(next(readings))
            listener.assert_not_called()
            self.assertIsNone(next(readings))
            listener.assert_called_once_with(self.path)
            session.__exit__.assert_called_once()


if __name__ == "__main__":
    unittest.main()
