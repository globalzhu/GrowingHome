"""The feeder, time and ECS transport are all isolated fixtures."""
import io
import json
import socket
import stat
import sys
import threading
import unittest
from contextlib import redirect_stderr
from http.client import HTTPMessage
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, call, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hub"))
import unit_feeder as feeder
from unit_report import ReportHTTPSHandler


CFG: dict[str, Any] = dict(
    device_id="fixture-feeder", local_key="fixture-localkey", ip="192.168.80.9",
    version=3.5, dp=7, asset="GH-040-0001", endpoint="https://cloud.invalid/app/v1/feeder-edge", key="X" * 43)
CONTROL = dict(CFG, control=True, dp=1)
READY = {"1": False, "7": 0, "14": "off", "17": "", "18": "", "19": "AQAB"}
FEED: dict[str, Any] = {"id": "04d99d3c-e29e-4a6e-bbb1-522415d89414", "kind": "feed", "seconds": 1, "expires": 108000}
HALF = dict(FEED, seconds=0.5)
REAL_TIMER = threading.Timer


class FeederReports(unittest.TestCase):
    @patch("unit_feeder.request.build_opener")
    @patch("growinghome.devices.tuya.tinytuya")
    def test_read_only_and_minimal_report_even_if_server_replies_with_command(self, sdk, opener):
        device = sdk.OutletDevice.return_value
        device.status.side_effect = [{"dps": {"7": True, "1": False}}, {"dps": {"7": False}}]
        client = opener.return_value
        response = client.open.return_value.__enter__.return_value
        response.status = 200
        response.read.side_effect = [b'{"ok":true,"command":{"on":true}}', b'{"ok":true}']
        log = io.StringIO()
        with (redirect_stderr(log), patch("unit_feeder.time") as clock,
              self.assertRaises(KeyboardInterrupt)):
            clock.time.side_effect = [101, 106]
            clock.monotonic.return_value = 100
            clock.sleep.side_effect = [None, KeyboardInterrupt]
            feeder.run(CFG)
        self.assertIn("云端上报失败", log.getvalue())
        self.assertIn("已恢复", log.getvalue())
        self.assertEqual(device.status.call_count, 2)
        sdk.Device.assert_not_called()
        device.set_value.assert_not_called()
        device.set_status.assert_not_called()
        opener.assert_called_once()
        redirect, transport = opener.call_args.args
        self.assertIs(redirect, feeder.NoRedirect)
        self.assertIsInstance(transport, ReportHTTPSHandler)
        self.assertIsNone(transport.interface)
        self.assertEqual(client.open.call_count, 2)
        for index, on in enumerate((True, False)):
            req = client.open.call_args_list[index].args[0]
            self.assertEqual(req.get_method(), "POST")
            self.assertEqual(req.full_url, CFG["endpoint"])
            self.assertEqual(req.get_header("Authorization"), "Bearer " + CFG["key"])
            self.assertEqual(req.get_header("Origin"), "https://cloud.invalid")
            self.assertEqual(req.get_header("Content-type"), "application/json")
            self.assertIsNone(req.get_header("X-gh-edge-wait"))
            self.assertEqual(client.open.call_args_list[index].kwargs["timeout"], 5)
            self.assertEqual(json.loads(req.data), {"asset": CFG["asset"], "at": 101000 + index * 5000, "on": on})
            self.assertNotIn("Authorization", req.headers)
            self.assertIsNone(feeder.NoRedirect().redirect_request(req, None, 307, "", {}, "https://other.invalid"))

    @patch("unit_feeder.request.build_opener")
    def test_bounded_response_and_close_on_rejection(self, opener):
        send = feeder.reporter(CFG)
        client = opener.return_value
        response = client.open.return_value.__enter__.return_value
        response.status = 200
        for raw in [b"{}", b'{"ok":1}', b'{"ok":false}', b"[]", b" " * 1025, b"not-json"]:
            response.read.return_value = raw
            with self.assertRaises(ValueError):
                send(True)
            response.read.assert_called_with(1025)
        stream = io.BytesIO(b"private")
        client.open.side_effect = HTTPError("private", 403, "private", HTTPMessage(), stream)
        with self.assertRaises(HTTPError):
            send(False)
        self.assertTrue(stream.closed)

    def test_failures_back_off_without_replaying_or_logging_credentials(self):
        readings = [OSError(str(CFG)), {}, {"7": 1}, {"7": "true"}, {"7": None},
                    {"7": True}, {"7": False}, {"7": False}, {}]
        log = io.StringIO()
        with (patch("unit_feeder.probe", side_effect=readings) as read,
              patch("unit_feeder.reporter") as reporter, redirect_stderr(log),
              patch("unit_feeder.time") as clock, self.assertRaises(KeyboardInterrupt)):
            clock.monotonic.return_value = 100
            clock.sleep.side_effect = [None] * (len(readings) - 1) + [KeyboardInterrupt]
            reporter.return_value.side_effect = [TimeoutError(str(CFG)), None, None]
            feeder.run(CFG)
        self.assertEqual(read.call_count, len(readings))
        self.assertEqual(read.call_args.args[0], dict(feeder.device_settings(CFG), timeout_s=2))
        self.assertEqual(reporter.return_value.call_args_list, [call(True), call(False), call(False)])
        # Local read failures must not delay the first cloud retry.
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [5, 10, 20, 30, 30, 5, 5, 5, 5])
        self.assertEqual(log.getvalue().count("设备读取失败"), 2)
        for name in ("device_id", "local_key", "ip", "endpoint", "key", "asset"):
            self.assertNotIn(CFG[name], log.getvalue())

    def test_private_single_owner_pairing(self):
        with TemporaryDirectory() as folder, patch("unit_feeder.run") as run:
            path = Path(folder) / "fixture.json"
            path.write_text(json.dumps(CFG))
            path.chmod(0o644)
            with self.assertRaisesRegex(SystemExit, "0600"):
                feeder.main(path)
            path.chmod(0o600)
            link = Path(folder) / "link.json"
            link.symlink_to(path)
            with self.assertRaises(SystemExit):
                feeder.main(link)
            run.assert_not_called()

            def duplicate(cfg):
                with self.assertRaisesRegex(SystemExit, "已有喂食器"):
                    feeder.main(path)

            run.side_effect = duplicate
            feeder.main(path)
            run.assert_called_once_with(CFG)
            run.side_effect = None
            feeder.main(path)
            self.assertEqual(run.call_count, 2)

    @patch("unit_feeder.probe")
    @patch("unit_feeder.request.build_opener")
    def test_validate_before_connecting(self, opener, read):
        invalid_configs: list[dict[str, object]] = [
            {"ip": "127.0.0.1"}, {"ip": "1.2.3.4"}, {"version": 4}, {"local_key": "short"},
            {"dp": True}, {"dp": 0}, {"dp": 256}, {"key": "X" * 42}, {"asset": ""},
            {"control": "true"}, {"control": 1}, {"control": True},
            {"control": True, "dp": 1, "version": 3.3},
            *({"endpoint": url} for url in [
                CFG["endpoint"].replace("https:", "http:"),
                CFG["endpoint"].replace("//", "//user:secret@"),
                CFG["endpoint"].replace("feeder-edge", "power-edge"),
                CFG["endpoint"] + "?token=secret", CFG["endpoint"] + "#token",
            ]),
        ]
        for invalid in invalid_configs:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                feeder.run(dict(CFG, **invalid))
        opener.assert_not_called()
        read.assert_not_called()


class FeederControl(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.journal = Path(folder.name) / "fixture.commands"
        self.device = feeder.device_settings(CONTROL)
        self.sdk = self.enterContext(patch("growinghome.devices.tuya.tinytuya"))
        self.writer = self.sdk.Device.return_value
        self.writer.set_status.return_value = None  # TinyTuya nowait
        self.writer.status.side_effect = lambda nowait=False: None if nowait else {"dps": READY}
        self.writer.raw_recv = [SimpleNamespace(cmd=16, payload=b"status", retcode=0)]
        self.writer.receive.return_value = {"dps": {"1": True}}
        self.reader = self.sdk.OutletDevice.return_value
        self.reader.status.return_value = {"dps": {"1": False}}
        self.clock = self.enterContext(patch("unit_feeder.time"))
        self.clock.time.return_value = 100
        self.clock.monotonic.return_value = 1
        self.timer = self.enterContext(patch("unit_feeder.threading.Timer"))
        self.timer.return_value.join.side_effect = self.fire_unless_cancelled

    def fire_unless_cancelled(self):
        if not self.timer.return_value.cancel.called:
            self.timer.call_args.args[1]()

    def execute(self, cmd=FEED, pulse=1):
        return feeder.execute(self.device, cmd, pulse, self.journal)

    @patch("unit_feeder.reporter")
    def test_address_change_recovers_pending_receipt_without_replaying_feed(self, reporter):
        pending = Path(str(self.journal) + ".receipt")
        receipt = dict(id=FEED["id"], status="off", timing=dict(onAt=100100, offAt=101100, durationMs=1000))
        feeder._save_receipt(pending, CONTROL["asset"], receipt)
        new = "192.168.80.44"
        lan = SimpleNamespace(rediscover_tuya=MagicMock(return_value=new))
        self.reader.status.side_effect = [{"Err": "901"}, {"Err": "905"}, {"Err": "902"},
                                          {"dps": READY}, {"dps": {**READY, "1": True}}, {"dps": READY}]
        self.clock.sleep.side_effect = [None] * 4 + [KeyboardInterrupt]
        send = reporter.return_value
        send.return_value = (None, False)
        log = io.StringIO()
        with (patch.dict(sys.modules, {"unit_lan": lan}), redirect_stderr(log),
              self.assertRaises(KeyboardInterrupt)):
            feeder.run(CONTROL, self.journal)
        lan.rediscover_tuya.assert_called_once_with(
            dict(ip=CONTROL["ip"], device_id=CONTROL["device_id"], version=3.5))
        self.assertEqual([c.args for c in self.sdk.OutletDevice.call_args_list],
                         [(CONTROL["device_id"], ip, CONTROL["local_key"]) for ip in [CONTROL["ip"]] * 3 + [new] * 3])
        self.assertEqual([c.args[0] for c in self.clock.sleep.call_args_list], [0.4, 2, 5, 5, 5])
        self.assertEqual(send.call_args_list, [call(True, None, receipt, wait=True), call(False, 1, None, wait=True)])
        self.assertFalse(pending.exists())
        self.assertFalse(self.journal.exists())
        self.sdk.Device.assert_not_called()
        self.reader.set_status.assert_not_called()
        for secret in (new, CONTROL["ip"], CONTROL["device_id"], CONTROL["local_key"], CONTROL["key"]):
            self.assertNotIn(secret, log.getvalue())

    @patch("unit_feeder.reporter")
    def test_transient_failures_resample_without_extending_a_cloud_outage_or_feeding(self, reporter):
        self.reader.status.side_effect = [
            {"dps": READY}, {"Err": "914"}, {"Err": "902"}, {"dps": {**READY, "1": True}},
            {"Err": "905"}, {"dps": READY}]
        reporter.return_value.side_effect = [TimeoutError(), (None, False), (None, False)]
        self.clock.sleep.side_effect = [None] * 5 + [KeyboardInterrupt]
        with redirect_stderr(io.StringIO()), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual([c.args[0] for c in self.clock.sleep.call_args_list], [5, 0.4, 2, 5, 0.4, 5])
        self.assertEqual(self.reader.set_socketTimeout.call_args_list, [call(2)] * 6)
        self.assertEqual(reporter.return_value.call_args_list, [
            call(False, 1, None, wait=True), call(True, None, None, wait=False), call(False, 1, None, wait=True)])
        self.sdk.Device.assert_not_called()
        self.reader.set_status.assert_not_called()
        self.assertFalse(self.journal.exists())

    @patch("unit_feeder.reporter")
    def test_incomplete_candidate_keeps_old_address_and_cloud_timeouts_never_rediscover(self, reporter):
        new = "192.168.80.44"
        lan = SimpleNamespace(rediscover_tuya=MagicMock(return_value=new))
        self.reader.status.side_effect = [{"Err": "901"}] * 3 + [{"dps": {"1": False}}] + [{"dps": READY}] * 4
        self.clock.sleep.side_effect = [None] * 6 + [KeyboardInterrupt]
        self.clock.monotonic.side_effect = [0, 5, 15, 60, 80, 120, 140, 180, 200, 240, 241]
        reporter.return_value.side_effect = [TimeoutError()] * 3 + [(None, False)]
        with (patch.dict(sys.modules, {"unit_lan": lan}), redirect_stderr(io.StringIO()),
              self.assertRaises(KeyboardInterrupt)):
            feeder.run(CONTROL, self.journal)
        lan.rediscover_tuya.assert_called_once()
        self.assertEqual([c.args[1] for c in self.sdk.OutletDevice.call_args_list],
                         [CONTROL["ip"]] * 3 + [new] + [CONTROL["ip"]] * 4)
        # Address verification and prolonged failures get the full timeout.
        self.assertEqual(self.reader.set_socketTimeout.call_args_list,
                         [call(2)] * 3 + [call(5)] * 2 + [call(2)] * 3)
        self.assertEqual(reporter.return_value.call_args_list,
                         [call(False, 1, None, wait=wait) for wait in (True, False, False, False)])
        self.sdk.Device.assert_not_called()
        self.reader.set_status.assert_not_called()

    def test_only_known_inching_format_and_fully_safe_state(self):
        self.assertEqual(feeder.pulse_seconds(READY), 1)
        self.assertEqual(feeder.pulse_seconds({**READY, "19": "AQAe"}), 30)
        for key in READY:
            self.assertIsNone(feeder.pulse_seconds({k: v for k, v in READY.items() if k != key}))
        invalid_pulses: dict[str, list[object]] = {
            "1": [True, 0, "false"], "7": [False, 1, "0", 0.0], "14": ["memory", "on", 0],
            "17": ["timer", None], "18": ["timer", False],
            "19": ["", "AAAB", "AwAB", "AQAA", "AQAf", "AQAB\n", "010001", "AQABAQAB", [], 1],
        }
        for key, values in invalid_pulses.items():
            for value in values:
                self.assertIsNone(feeder.pulse_seconds({**READY, key: value}))

    def test_start_once_observe_on_then_force_and_confirm_off(self):
        def check_reserved(on, **kwargs):
            self.assertEqual(self.journal.read_text(), FEED["id"] + "\n")
            self.timer.return_value.start.assert_called_once()

        self.writer.set_status.side_effect = check_reserved
        self.assertEqual(self.execute(), "off")
        self.timer.assert_called_once()
        self.assertEqual(self.timer.call_args.args[0], 1)
        self.timer.return_value.join.assert_called_once()
        self.assertEqual(stat.S_IMODE(self.journal.stat().st_mode), 0o600)
        self.assertEqual(self.execute(), "unknown")  # Same command after reopening journal.
        self.assertEqual(self.writer.set_status.call_args_list, [
            call(True, switch=1, nowait=True), call(False, switch=1, nowait=True)])
        self.writer.set_sendRetryLimit.assert_called_once_with(0)
        self.assertEqual(self.writer.set_socketRetryLimit.call_args_list, [call(1), call(0)])
        self.assertEqual(self.writer.status.call_args_list, [call(), call(nowait=True)])
        self.writer.receive.assert_called_once_with()
        self.writer.set_value.assert_not_called()
        self.reader.status.assert_called_once()

    def test_half_second_skips_ack_and_control_echo_until_status(self):
        responses = iter(((13, None), (13, {"dps": {"1": True}}), (8, {"dps": {"1": True}})))

        def receive():
            cmd, result = next(responses)
            self.writer.raw_recv = [SimpleNamespace(cmd=cmd, payload=b"data" if result else b"", retcode=0)]
            return result

        self.writer.receive.side_effect = receive
        self.assertEqual(self.execute(HALF), "off")
        self.assertEqual(self.timer.call_args.args[0], 0.5)
        self.timer.return_value.cancel.assert_not_called()
        self.assertEqual(self.writer.receive.call_count, 3)
        self.assertEqual(self.writer.status.call_args_list, [call(), call(nowait=True)])
        self.assertEqual(self.writer.set_status.call_args_list, [
            call(True, switch=1, nowait=True), call(False, switch=1, nowait=True)])
        self.assertEqual(self.execute(FEED), "unknown")  # Same ID, different duration.
        self.assertEqual(self.writer.set_status.call_count, 2)

    def test_missing_or_ambiguous_status_is_never_on(self):
        for cmd, retcode, data in [
            (13, 0, {"dps": {"1": True}}), (7, 0, {"dps": {"1": True}}),
            (16, 0, None), (8, 1, {"dps": {"1": True}}), (8, 0, {"dps": {"1": 1}}),
            (16, 0, {"dps": {"1": True}, "Err": "902"}), (9, 0, {"dps": {"1": True}}),
        ]:
            with self.subTest(cmd=cmd, data=data):
                self.writer.raw_recv = [SimpleNamespace(cmd=cmd, payload=b"data", retcode=retcode)]
                self.writer.receive.return_value = data
                self.assertFalse(feeder._read_on(self.writer))
        self.writer.raw_recv = []
        self.assertFalse(feeder._read_on(self.writer))
        self.writer.set_status.assert_not_called()

    def test_timer_fired_before_on_never_sends_late_start(self):
        self.timer.return_value.start.side_effect = lambda: self.timer.call_args.args[1]()
        self.assertEqual(self.execute(HALF), "blocked")
        self.writer.set_status.assert_not_called()
        self.writer.receive.assert_not_called()

    def test_elapsed_local_deadline_alone_blocks_a_delayed_start(self):
        self.clock.monotonic.side_effect = [1.0, 1.5]
        self.assertEqual(self.execute(HALF), "blocked")
        self.writer.set_status.assert_not_called()

    def test_expiry_while_arming_does_not_start(self):
        self.clock.time.side_effect = [100, 107.99, 108]
        self.assertEqual(self.execute(HALF), "blocked")
        self.timer.return_value.start.assert_called_once()
        self.writer.set_status.assert_not_called()

    def test_elapsed_local_deadline_rejects_late_on_readback(self):
        self.clock.monotonic.side_effect = [1.0, 1.01, 1.501]
        self.assertEqual(self.execute(HALF), "unknown")
        self.timer.return_value.cancel.assert_called_once()
        self.assertEqual(self.writer.set_status.call_args_list, [
            call(True, switch=1, nowait=True), call(False, switch=1, nowait=True)])

    def test_real_timer_interrupts_stalled_read_and_sends_off_before_it_returns(self):
        stopped = threading.Event()
        emergency = MagicMock()
        self.sdk.Device.side_effect = [self.writer, emergency]
        ordering = []

        def stalled_read():
            ordering.append("reading")
            stopped.wait(timeout=2)
            ordering.append("late reply")
            return {"dps": {"1": True}}

        def off(*args, **kwargs):
            ordering.append("independent off")
            stopped.set()

        self.writer.receive.side_effect = stalled_read
        self.writer.socket.shutdown.side_effect = lambda how: ordering.append("interrupt")
        emergency.set_status.side_effect = off
        marks: dict[str, tuple[int, int]] = {}
        with patch("unit_feeder.threading.Timer", REAL_TIMER):
            self.assertEqual(feeder.execute(self.device, HALF, 1, self.journal, marks), "unknown")
        self.assertEqual(ordering, ["reading", "interrupt", "independent off", "late reply"])
        self.writer.socket.shutdown.assert_called_once_with(socket.SHUT_RDWR)
        self.writer.set_status.assert_called_once_with(True, switch=1, nowait=True)
        emergency.set_status.assert_called_once_with(False, switch=1, nowait=True)
        emergency.set_sendRetryLimit.assert_called_once_with(0)
        emergency.close.assert_called_once()
        self.reader.status.assert_called_once()
        self.assertEqual(set(marks), {"off"})

    def test_timeout_during_start_cannot_claim_a_confirmed_feed(self):
        emergency = MagicMock()
        emergency.set_status.return_value = None
        self.sdk.Device.side_effect = [self.writer, emergency]

        def interrupted_start(*args, **kwargs):
            self.timer.call_args.args[1]()
            raise TimeoutError()

        self.writer.set_status.side_effect = interrupted_start
        self.assertEqual(self.execute(HALF), "unknown")
        self.writer.set_status.assert_called_once_with(True, switch=1, nowait=True)
        self.writer.receive.assert_not_called()
        emergency.set_status.assert_called_once_with(False, switch=1, nowait=True)

    def test_wrong_command_or_initial_hardware_state_never_arms(self):
        for invalid in ({"seconds": 2}, {"seconds": True}, {"seconds": 0}, {"seconds": "1"},
                        {"seconds": 0.4}, {"seconds": 0.500001}, {"seconds": "0.5"},
                        {"seconds": -0.5}, {"seconds": 1.5}, {"seconds": None},
                        {"kind": "stop", "seconds": 0.5}, {"kind": "stop", "seconds": False},
                        {"kind": "on"}, {"expires": 100000}, {"expires": 110001},
                        {"id": "bad"}, {"command": "feed"}, {"kind": "stop"}):
            self.assertEqual(self.execute(dict(FEED, **invalid)), "blocked")
        for pulse in (None, 0, 2, 30, 0.5, True):
            self.assertEqual(self.execute(pulse=pulse), "blocked")
            self.assertEqual(self.execute(HALF, pulse), "blocked")
        self.sdk.Device.assert_not_called()
        self.assertFalse(self.journal.exists())

    def test_pulse_changed_before_start(self):
        self.writer.status.side_effect = [{"dps": {**READY, "19": "AQAC"}}]
        self.assertEqual(self.execute(HALF), "blocked")
        self.writer.set_status.assert_not_called()

    def test_expiry_rechecked_after_live_read(self):
        self.clock.time.side_effect = [100, 108]
        self.assertEqual(self.execute(), "blocked")
        self.writer.status.assert_called_once()
        self.writer.set_status.assert_not_called()

    def test_no_start_with_unwritable_or_damaged_journal(self):
        self.journal.write_text("partial")
        self.journal.chmod(0o600)
        self.assertEqual(self.execute(), "unknown")
        self.journal.chmod(0o644)
        self.assertEqual(self.execute(), "unknown")
        self.journal.unlink()
        with patch("unit_feeder.os.fsync", side_effect=OSError("disk full")):
            self.assertEqual(self.execute(), "unknown")
        self.writer.set_status.assert_not_called()

    def test_stop_always_available_with_unsafe_configuration(self):
        self.reader.status.side_effect = [{"dps": {"1": False}}]
        self.assertEqual(self.execute(dict(FEED, kind="stop", seconds=0), None), "off")
        self.writer.set_status.assert_called_once_with(False, switch=1, nowait=True)
        self.writer.status.assert_not_called()
        self.assertFalse(self.journal.exists())

    def test_lost_start_never_retries_and_always_stops(self):
        self.writer.set_status.side_effect = [TimeoutError("secret"), None]
        self.reader.status.side_effect = [{"dps": {"1": False}}]
        self.assertEqual(self.execute(), "unknown")
        self.assertEqual(self.writer.set_status.call_args_list, [
            call(True, switch=1, nowait=True), call(False, switch=1, nowait=True)])
        self.timer.return_value.cancel.assert_called_once()
        self.reader.status.assert_called_once()

    def test_no_power_on_confirmation_forces_immediate_stop(self):
        self.writer.receive.return_value = {"dps": {"1": False}}
        self.assertEqual(self.execute(), "unknown")
        self.writer.set_status.assert_called_with(False, switch=1, nowait=True)
        self.timer.return_value.cancel.assert_called_once()

    def test_lost_stop_readback_is_unknown(self):
        self.reader.status.side_effect = TimeoutError("secret")
        self.assertEqual(self.execute(), "unknown")
        self.writer.set_status.assert_called_with(False, switch=1, nowait=True)

    def test_failed_shutdown_is_unknown_even_if_later_read_is_off(self):
        self.writer.set_status.side_effect = [None, {"Err": "902"}, None]
        self.assertEqual(self.execute(), "unknown")
        self.assertEqual(self.writer.set_status.call_args_list, [
            call(True, switch=1, nowait=True), call(False, switch=1, nowait=True),
            call(False, switch=1, nowait=True)])
        self.reader.status.assert_called_once()

    def test_readback_timing_requires_an_ordered_pair_and_rounds_half_up(self):
        start = 42_000_000_000
        for delay, wall, expected in [
            (991_499_999, 101100, 991), (992_500_000, 101100, 993),
            (0, 101100, None), (-1, 101100, None), (1_000_000_000, 99999, None),
        ]:
            with self.subTest(delay=delay, wall=wall):
                marks = {"on": (start, 100000), "off": (start + delay, wall)}
                self.assertEqual(feeder._timing(marks), dict(onAt=100000, offAt=wall, durationMs=expected))

    @patch("unit_feeder.reporter")
    def test_missing_readbacks_never_borrow_another_command_or_a_later_poll(self, reporter):
        second = dict(FEED, id="09d60db6-13cb-4b81-9f58-bbd197223103")
        blocked = dict(FEED, id="d9f57e45-22a5-4730-800e-1e1ca601eedd", seconds=2)
        stop = dict(FEED, id="c4fbff78-dc0f-4d0c-ba30-9c404d3b901b", kind="stop", seconds=0)
        send = reporter.return_value
        send.side_effect = [(cmd, False) for cmd in (FEED, second, blocked, stop, None)]
        sample = {"dps": READY}
        self.writer.receive.side_effect = [{"dps": {"1": True}}, TimeoutError("no on read")]
        self.reader.status.side_effect = [sample, TimeoutError("no off read"), sample, sample,
                                          sample, sample, sample, sample]
        self.clock.time_ns.side_effect = [100_091_999_999, 101_994_765_432]
        self.clock.monotonic_ns.side_effect = [1_000_000_000, 2_900_000_000]
        self.clock.sleep.side_effect = [None] * 4 + [KeyboardInterrupt]
        with redirect_stderr(io.StringIO()), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual([r.args[2] for r in send.call_args_list], [
            None,
            dict(id=FEED["id"], status="unknown", timing=dict(onAt=100091, offAt=None, durationMs=None)),
            dict(id=second["id"], status="unknown", timing=dict(onAt=None, offAt=101994, durationMs=None)),
            dict(id=blocked["id"], status="blocked", timing=dict(onAt=None, offAt=None, durationMs=None)),
            dict(id=stop["id"], status="off"),
        ])
        self.assertEqual(self.clock.time_ns.call_count, 2)
        self.assertEqual(self.clock.monotonic_ns.call_count, 2)

    @patch("unit_feeder.request.build_opener")
    def test_wake_causes_a_fresh_read_and_idle_wait_is_not_repeated(self, opener):
        client = opener.return_value
        response = client.open.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b'{"ok":true}'
        response.headers.get.side_effect = ["1", None, None, None]
        self.reader.status.side_effect = [
            {"dps": READY}, {"dps": {"1": True}}, {"dps": READY}, {"dps": READY}]
        self.clock.monotonic.side_effect = [0, 1, 6.25, 6.25, 6.75, 11.25, 11.25]
        self.clock.sleep.side_effect = [None, None, None, KeyboardInterrupt]
        with redirect_stderr(io.StringIO()), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual([c.args[0] for c in self.clock.sleep.call_args_list], [0, 0, 4.5, 5])
        self.assertEqual(self.reader.status.call_count, 4)
        self.sdk.Device.assert_not_called()
        self.assertFalse(self.journal.exists())
        self.assertEqual(response.headers.get.call_args_list, [call("X-GH-Edge-Wake")] * 4)
        for c in client.open.call_args_list:
            self.assertEqual(c.args[0].get_header("X-gh-edge-wait"), "1")
            self.assertGreater(c.kwargs["timeout"], 5)
        reports = [json.loads(c.args[0].data) for c in client.open.call_args_list]
        self.assertEqual([(r["on"], r["pulse"]) for r in reports], [
            (False, 1), (True, None), (False, 1), (False, 1)])

    @patch("unit_feeder.request.build_opener")
    def test_slow_uploads_skip_idle_wait_until_a_fresh_sample_is_acknowledged(self, opener):
        client = opener.return_value
        response = client.open.return_value.__enter__.return_value
        response.status = 200
        response.read.side_effect = [
            TimeoutError(str(CONTROL)), HTTPError(CFG["endpoint"], 409, str(CONTROL), HTTPMessage(), None),
            b'{"ok":true}', b'{"ok":true}']
        response.headers.get.return_value = None
        self.reader.status.side_effect = [{"dps": READY}, {"dps": {"1": True}}] * 2
        self.clock.time.side_effect = [100, 109, 114, 119]
        self.clock.monotonic.side_effect = [0, 9, 9, 14, 14, 14.5, 19, 24]
        self.clock.sleep.side_effect = [None, None, None, KeyboardInterrupt]
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual([c.args[0] for c in self.clock.sleep.call_args_list], [0, 0, 4.5, 0])
        self.assertEqual([c.kwargs["timeout"] for c in client.open.call_args_list], [10, 5, 5, 10])
        requests = [c.args[0] for c in client.open.call_args_list]
        self.assertEqual([r.get_header("X-gh-edge-wait") for r in requests], ["1", None, None, "1"])
        self.assertTrue(all(r.get_header("Authorization") == "Bearer " + CFG["key"] for r in requests))
        reports = [json.loads(r.data) for r in requests]
        self.assertEqual([(r["at"], r["on"], r["pulse"]) for r in reports],
                         [(100000, False, 1), (109000, True, None), (114000, False, 1), (119000, True, None)])
        self.assertIn("HTTP 409", log.getvalue())
        self.assertIn("已恢复", log.getvalue())
        for name in ("device_id", "local_key", "ip", "endpoint", "key", "asset"):
            self.assertNotIn(CFG[name], log.getvalue())
        self.sdk.Device.assert_not_called()
        self.assertFalse(self.journal.exists())

    @patch("unit_feeder.request.build_opener")
    def test_v2_receipt_retries_without_repeating_pulse(self, opener):
        client = opener.return_value
        response = client.open.return_value.__enter__.return_value
        response.status = 200
        response.read.side_effect = [
            json.dumps(dict(ok=True, command=HALF)).encode(), OSError(str(CONTROL)), b'{"ok":true}']
        self.reader.status.return_value = {"dps": READY}
        self.clock.sleep.side_effect = [None, None, KeyboardInterrupt]
        self.clock.time.side_effect = [100, 100, 100, 100, 102, 107]
        self.clock.time_ns.side_effect = [100_024_000_100, 100_509_999_999]
        self.clock.monotonic_ns.side_effect = [150_000_000_000, 150_485_601_000]
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual(self.writer.set_status.call_count, 2)
        self.assertEqual([c.args[0] for c in self.clock.sleep.call_args_list], [0.25, 5, 5])
        self.assertEqual([c.args[0].get_header("X-gh-edge-wait") for c in client.open.call_args_list],
                         ["1", "1", None])
        reports = [json.loads(c.args[0].data) for c in client.open.call_args_list]
        base = {"asset": CFG["asset"], "on": False, "v": 2, "pulse": 1, "halfSecond": True}
        receipt = {"id": FEED["id"], "status": "off",
                   "timing": {"onAt": 100024, "offAt": 100509, "durationMs": 486}}
        self.assertEqual(reports, [dict(base, at=100000), dict(base, at=102000, receipt=receipt),
                                   dict(base, at=107000, receipt=receipt)])
        self.assertNotIn(CFG["local_key"], log.getvalue())
        self.assertNotIn(CFG["key"], log.getvalue())

    @patch("unit_feeder.request.build_opener")
    def test_duplicate_or_unrecognized_response_fields_rejected(self, opener):
        response = opener.return_value.open.return_value.__enter__.return_value
        response.status = 200
        response.headers.get.return_value = "1"
        send = feeder.reporter(CONTROL)
        fractional = json.dumps(dict(ok=True, command=HALF)).encode()
        for payload in [b'{"ok":false,"ok":true}', b'{"ok":true,"command":null}',
                        fractional.replace(b"0.5", b"0.50000000000000001"),
                        fractional.replace(b"0.5", b"0.4"),
                        json.dumps(dict(ok=True, command=dict(FEED, seconds=True))).encode(),
                        json.dumps(dict(ok=True, command=FEED, other=2)).encode()]:
            response.read.return_value = payload
            with self.assertRaises(ValueError):
                send(False, None)
        self.sdk.Device.assert_not_called()

    @patch("unit_feeder.reporter")
    def test_restart_recovers_only_unsent_measurement(self, reporter):
        pending = Path(str(self.journal) + ".receipt")
        send = reporter.return_value
        send.side_effect = [(FEED, False), TimeoutError(), (None, False)]
        self.reader.status.return_value = {"dps": READY}
        self.clock.time_ns.side_effect = [100_035_000_000, 101_051_000_000]
        self.clock.monotonic_ns.side_effect = [10_000_000_000, 11_016_000_000]
        self.clock.sleep.side_effect = [None, KeyboardInterrupt, KeyboardInterrupt]
        with redirect_stderr(io.StringIO()), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual(stat.S_IMODE(pending.stat().st_mode), 0o600)
        self.assertNotIn(CONTROL["key"], pending.read_text())
        self.assertNotIn(CONTROL["local_key"], pending.read_text())
        with redirect_stderr(io.StringIO()), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertFalse(pending.exists())
        saved = send.call_args_list[1].args[2]
        self.assertEqual(send.call_args_list[2].args[2], saved)
        self.assertEqual(saved["timing"], dict(onAt=100035, offAt=101051, durationMs=1016))
        self.assertEqual(self.writer.set_status.call_count, 2)

    def test_invalid_or_mismatched_saved_receipt_is_not_forwarded(self):
        path = Path(str(self.journal) + ".receipt")
        with redirect_stderr(io.StringIO()):
            for payload in (FEED, {"asset": CFG["asset"], "receipt": FEED}, {"asset": "other"}):
                path.write_text(json.dumps(payload))
                path.chmod(0o600)
                self.assertIsNone(feeder._pending_receipt(path, CFG["asset"]))
            with patch("unit_feeder.os.replace", side_effect=OSError()):
                feeder._save_receipt(str(path), CFG["asset"], {"status": "unknown"})
            self.assertEqual(list(path.parent.iterdir()), [path])
        self.sdk.Device.assert_not_called()

    def test_feeder_close_precedes_stop_or_feed_even_after_an_invalid_poll(self):
        for command in (FEED, dict(FEED, kind="stop", seconds=0)):
            events = []

            def report(*args, **kwargs):
                events.append("report")
                return command, False

            def control(*args):
                events.append("execute")
                return "off"

            with (self.subTest(kind=command["kind"]), patch("unit_feeder.PollReader") as factory,
                  patch("unit_feeder.reporter") as reporter, patch("unit_feeder.execute") as execute,
                  redirect_stderr(io.StringIO()), self.assertRaises(KeyboardInterrupt)):
                reader = factory.return_value
                reader.reuses = 0
                reader.close.side_effect = lambda: events.append("close")
                reader.read.side_effect = [{"1": 0}, READY]
                reporter.return_value.side_effect = report
                execute.side_effect = control
                self.clock.sleep.side_effect = [None, KeyboardInterrupt]
                feeder.run(dict(CONTROL, persistent_reads=True))
            factory.assert_called_once_with(True)
            self.assertEqual(events, ["close", "report", "close", "execute", "close"])
            execute.assert_called_once()
            self.assertEqual(execute.call_args.args[0], self.device)
        self.sdk.Device.assert_not_called()


if __name__ == "__main__":
    unittest.main()
