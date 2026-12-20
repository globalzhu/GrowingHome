"""The feeder, time and ECS transport are all isolated fixtures."""
import io
import json
import stat
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import call, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hub"))
import unit_feeder as feeder


CFG = dict(device_id="fixture-feeder", local_key="fixture-localkey", ip="192.168.80.9",
           version=3.5, dp=7, asset="GH-040-0001",
           endpoint="https://cloud.invalid/app/v1/feeder-edge", key="X" * 43)
CONTROL = dict(CFG, control=True, dp=1)
READY = {"1": False, "7": 0, "14": "off", "17": "", "18": "", "19": "AQAB"}
FEED = {"id": "04d99d3c-e29e-4a6e-bbb1-522415d89414", "kind": "feed", "seconds": 1, "expires": 108000}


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
        opener.assert_called_once_with(feeder.NoRedirect)
        self.assertEqual(client.open.call_count, 2)
        for index, on in enumerate((True, False)):
            req = client.open.call_args_list[index].args[0]
            self.assertEqual(req.get_method(), "POST")
            self.assertEqual(req.full_url, CFG["endpoint"])
            self.assertEqual(req.get_header("Authorization"), "Bearer " + CFG["key"])
            self.assertEqual(req.get_header("Origin"), "https://cloud.invalid")
            self.assertEqual(req.get_header("Content-type"), "application/json")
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
        client.open.side_effect = HTTPError("private", 403, "private", {}, stream)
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
        self.assertEqual(set(read.call_args.args[0]), {"device_id", "local_key", "ip", "version", "dp"})
        self.assertEqual(reporter.return_value.call_args_list, [call(True), call(False), call(False)])
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [5, 10, 20, 30, 30, 30, 5, 5, 5])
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
        for invalid in [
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
        ]:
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
        self.writer.status.return_value = {"dps": READY}
        self.reader = self.sdk.OutletDevice.return_value
        self.reader.status.side_effect = [{"dps": {"1": True}}, {"dps": {"1": False}}]
        self.clock = self.enterContext(patch("unit_feeder.time"))
        self.clock.time.return_value = 100
        self.clock.monotonic.return_value = 1
        self.timer = self.enterContext(patch("unit_feeder.threading.Timer"))
        self.timer.return_value.join.side_effect = lambda: self.timer.call_args.args[1]()

    def execute(self, cmd=FEED, pulse=1):
        return feeder.execute(self.device, cmd, pulse, self.journal)

    def test_only_known_inching_format_and_fully_safe_state(self):
        self.assertEqual(feeder.pulse_seconds(READY), 1)
        self.assertEqual(feeder.pulse_seconds({**READY, "19": "AQAe"}), 30)
        for key in READY:
            self.assertIsNone(feeder.pulse_seconds({k: v for k, v in READY.items() if k != key}))
        for key, values in {
            "1": [True, 0, "false"], "7": [False, 1, "0", 0.0], "14": ["memory", "on", 0],
            "17": ["timer", None], "18": ["timer", False],
            "19": ["", "AAAB", "AwAB", "AQAA", "AQAf", "AQAB\n", "010001", "AQABAQAB", [], 1],
        }.items():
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
        self.assertEqual(self.writer.set_sendRetryLimit.call_args_list, [call(0), call(0)])
        self.writer.set_value.assert_not_called()
        self.assertEqual(self.reader.status.call_count, 2)

    def test_wrong_command_or_initial_hardware_state_never_arms(self):
        for invalid in ({"seconds": 2}, {"seconds": True}, {"seconds": 0}, {"seconds": "1"},
                        {"kind": "on"}, {"expires": 100000}, {"expires": 110001},
                        {"id": "bad"}, {"command": "feed"}, {"kind": "stop"}):
            self.assertEqual(self.execute(dict(FEED, **invalid)), "blocked")
        for pulse in (None, 0, 2, 30):
            self.assertEqual(self.execute(pulse=pulse), "blocked")
        self.sdk.Device.assert_not_called()
        self.assertFalse(self.journal.exists())

    def test_pulse_changed_before_start(self):
        self.writer.status.return_value = {"dps": {**READY, "19": "AQAC"}}
        self.assertEqual(self.execute(), "blocked")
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
        self.timer.return_value.join.assert_not_called()
        self.reader.status.assert_called_once()

    def test_no_power_on_confirmation_forces_immediate_stop(self):
        self.reader.status.side_effect = [{"dps": {"1": False}}, {"dps": {"1": False}}]
        self.assertEqual(self.execute(), "unknown")
        self.writer.set_status.assert_called_with(False, switch=1, nowait=True)
        self.timer.return_value.join.assert_not_called()

    def test_lost_stop_readback_is_unknown(self):
        self.reader.status.side_effect = [{"dps": {"1": True}}, TimeoutError("secret")]
        self.assertEqual(self.execute(), "unknown")
        self.writer.set_status.assert_called_with(False, switch=1, nowait=True)

    def test_failed_shutdown_is_unknown_even_if_later_read_is_off(self):
        self.writer.set_status.side_effect = [None, {"Err": "902"}]
        self.assertEqual(self.execute(), "unknown")
        self.assertEqual(self.reader.status.call_count, 2)

    @patch("unit_feeder.request.build_opener")
    def test_v2_receipt_retries_without_repeating_pulse(self, opener):
        client = opener.return_value
        response = client.open.return_value.__enter__.return_value
        response.status = 200
        response.read.side_effect = [
            json.dumps(dict(ok=True, command=FEED)).encode(), OSError(str(CONTROL)), b'{"ok":true}']
        self.reader.status.side_effect = [{"dps": d} for d in (READY, {"1": True}, READY, READY, READY)]
        self.clock.sleep.side_effect = [None, None, KeyboardInterrupt]
        self.clock.time.side_effect = [100, 100, 100, 102, 107]
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(KeyboardInterrupt):
            feeder.run(CONTROL, self.journal)
        self.assertEqual(self.writer.set_status.call_count, 2)
        reports = [json.loads(c.args[0].data) for c in client.open.call_args_list]
        base = {"asset": CFG["asset"], "on": False, "v": 2, "pulse": 1}
        receipt = {"id": FEED["id"], "status": "off"}
        self.assertEqual(reports, [dict(base, at=100000), dict(base, at=102000, receipt=receipt),
                                   dict(base, at=107000, receipt=receipt)])
        self.assertNotIn(CFG["local_key"], log.getvalue())
        self.assertNotIn(CFG["key"], log.getvalue())

    @patch("unit_feeder.request.build_opener")
    def test_duplicate_or_unrecognized_response_fields_rejected(self, opener):
        response = opener.return_value.open.return_value.__enter__.return_value
        response.status = 200
        send = feeder.reporter(CONTROL)
        for payload in [b'{"ok":false,"ok":true}', b'{"ok":true,"command":null}',
                        json.dumps(dict(ok=True, command=dict(FEED, seconds=True))).encode(),
                        json.dumps(dict(ok=True, command=FEED, other=2)).encode()]:
            response.read.return_value = payload
            with self.assertRaises(ValueError):
                send(False, None)
        self.sdk.Device.assert_not_called()


if __name__ == "__main__":
    unittest.main()
