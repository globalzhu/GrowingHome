import io
import json
import sys
import time
from contextlib import redirect_stderr
from http.client import HTTPMessage
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError, URLError
from urllib.response import addinfourl

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hub"))
from unit_power import TuyaReadError, api, execute, heat_ready, main, run, states
from growinghome.devices.base import DeviceError


class DirectStripControl(unittest.TestCase):
    def setUp(self):
        self.cfg: dict = dict(dps={"switch_1": 1, "switch_2": 2, "switch_3": 3, "switch_4": 104},
                              device_id="fixture", ip="192.168.1.77", local_key="private-localkey",
                              version=3.5, persistent_reads=True)
        self.cmd = dict(outlet=3, on=False, expires=112000)
        self.clock = self.enterContext(patch("unit_power.time.time", return_value=100))
        sdk = self.enterContext(patch("growinghome.devices.tuya.tinytuya"))
        self.before = {"1": True, "2": True, "3": True, "104": False}
        self.after = {**self.before, "3": False}
        self.strip = Mock(cmd_retcode=0)
        self.strip.status.return_value = {"dps": self.before}
        self.strip.set_status.return_value = {"dps": self.after}
        self.read = Mock()
        self.read.status.return_value = {"dps": self.after}
        self.retry = Mock()
        self.retry.status.return_value = {"dps": self.after}
        self.devices = sdk.OutletDevice
        self.devices.side_effect = [self.strip, self.read, self.retry]

    def test_preflight_and_write_share_socket_but_readback_is_independent(self):
        def independent_read():
            self.strip.close.assert_called_once()
            return {"dps": self.after}

        self.read.status.side_effect = independent_read
        self.assertEqual(execute(self.cfg, self.cmd), ("confirmed", [True, True, False, False]))
        self.assertEqual(self.devices.call_count, 2)
        self.assertEqual([c for c in self.strip.method_calls if c[0] not in ("set_version", "set_socketTimeout")], [
            call.set_socketRetryLimit(1), call.set_sendRetryLimit(0), call.set_socketPersistent(False),
            call.set_socketPersistent(True), call.status(), call.set_socketRetryLimit(0),
            call.set_sendRetryLimit(0), call.set_status(False, switch=3), call.close()])
        self.read.set_socketPersistent.assert_called_once_with(False)
        self.read.status.assert_called_once()
        self.read.set_status.assert_not_called()

    def test_read_timeout_retries_only_the_read(self):
        self.read.status.return_value = {"Err": "902"}
        self.assertEqual(execute(self.cfg, self.cmd), ("confirmed", [True, True, False, False]))
        self.assertEqual(self.devices.call_count, 3)
        self.strip.set_status.assert_called_once_with(False, switch=3)
        for reader in (self.read, self.retry):
            reader.status.assert_called_once()
            reader.set_status.assert_not_called()
            reader.close.assert_called_once()

    def test_ack_cannot_override_mismatched_readback(self):
        self.read.status.return_value = {"dps": self.before}
        self.assertEqual(execute(self.cfg, self.cmd), ("unknown", None))
        self.assertEqual(self.devices.call_count, 2)

    def test_device_rejection_is_never_retried_or_confirmed(self):
        self.strip.cmd_retcode = 1
        self.assertEqual(execute(self.cfg, self.cmd), ("unknown", None))
        self.strip.set_status.assert_called_once_with(False, switch=3)
        self.assertEqual(self.devices.call_count, 1)

    def test_duplicate_dp_cannot_route_a_light_command_to_the_heater(self):
        self.cfg["dps"]["switch_3"] = 1
        self.assertEqual(execute(self.cfg, self.cmd), ("blocked", None))
        self.devices.assert_not_called()

    def test_no_new_query_after_expiry(self):
        self.clock.side_effect = [100, 101, 112]
        self.read.status.return_value = {"Err": "914"}
        self.assertEqual(execute(self.cfg, self.cmd), ("unknown", None))
        self.assertEqual(self.devices.call_count, 2)

    def test_lost_write_reply_cannot_trigger_another_write(self):
        self.strip.set_status.side_effect = TimeoutError("private")
        with self.assertRaises(DeviceError):
            execute(self.cfg, self.cmd)
        self.strip.set_status.assert_called_once_with(False, switch=3)
        self.strip.close.assert_called_once()
        self.assertEqual(self.devices.call_count, 1)

    def test_preflight_expiry_blocks_write(self):
        self.clock.side_effect = [100, 112]
        self.assertEqual(execute(self.cfg, self.cmd), ("blocked", None))
        self.strip.set_status.assert_not_called()

    def test_missing_s4_blocks_write(self):
        self.strip.status.return_value = {"dps": {"1": True, "2": True, "3": False}}
        self.assertEqual(execute(self.cfg, dict(self.cmd, outlet=4, on=True)), ("blocked", None))
        self.strip.set_status.assert_not_called()

    def test_disconnected_preflight_cannot_create_a_new_session_to_write(self):
        self.strip.socket = None
        self.assertEqual(execute(self.cfg, self.cmd), ("blocked", None))
        self.assertEqual(self.devices.call_count, 1)
        self.strip.set_status.assert_not_called()

    def test_direct_session_cannot_bypass_heater_or_hub_binding(self):
        with patch("unit_power._switch_35") as direct, patch("unit_power.states", return_value=[False] * 4):
            for config in (dict(self.cfg, hub_token="fixture"), dict(self.cfg, version=3.3),
                           dict(self.cfg, persistent_reads=1)):
                self.assertEqual(execute(config, self.cmd), ("blocked", None))
            self.assertEqual(execute(self.cfg, dict(self.cmd, outlet=1, on=True)), ("blocked", None))
            direct.assert_not_called()


class OutletControl(unittest.TestCase):
    def setUp(self):
        self.cfg: dict = {"dps": {"switch_1": 1, "switch_2": 2, "switch_3": 3}}
        self.cmd = {"outlet": 3, "on": True, "expires": int(time.time() * 1000) + 12000}

    @patch("growinghome.devices.tuya.tinytuya")
    def test_light_feedback(self, sdk):
        cfg = dict(self.cfg, device_id="fixture", ip="192.168.1.77", local_key="private-localkey", version=3.5)
        strip = sdk.OutletDevice.return_value
        strip.set_status.return_value = {"dps": {"1": False, "2": False, "3": True}}
        strip.status.side_effect = [
            {"dps": {"1": False, "2": False, "3": False}},
            {"dps": {"1": False, "2": True, "3": True}},
        ]
        self.assertEqual(execute(cfg, self.cmd), ("confirmed", [False, True, True]))
        strip.set_status.assert_called_once_with(True, switch=3)
        self.assertEqual(strip.status.call_count, 2)  # precondition and independent readback

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.probe")
    def test_partial_readback_queries_again_without_repeating_write(self, probe, driver):
        self.cfg["dps"]["switch_4"] = 104
        before = {"1": False, "2": False, "3": False, "104": False}
        after = {"1": True, "2": False, "3": True, "104": True}
        for partial in ({"3": True}, {"1": False, "2": True, "3": True}, {**after, "2": 1}):
            with self.subTest(partial=partial):
                probe.reset_mock()
                probe.side_effect = [before, after]
                driver.reset_mock()
                driver.return_value.set_and_read.return_value = partial
                self.assertEqual(execute(self.cfg, self.cmd), ("confirmed", [True, False, True, True]))
                self.assertEqual(probe.call_count, 2)
                driver.return_value.set_and_read.assert_called_once_with(True)

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.probe")
    @patch("unit_power.api", return_value={"ok": True})
    @patch("unit_power.heater_bound", return_value=True)
    @patch("unit_power.heat_ready", return_value=True)
    def test_heater_hub_still_requires_independent_readback(self, ready, bound, api, probe, driver):
        probe.side_effect = [{"1": False, "2": True, "3": False}, {"1": False, "2": True, "3": True}]
        self.assertEqual(execute(dict(self.cfg, hub_token="fixture"), dict(self.cmd, outlet=1)), ("unknown", None))
        ready.assert_called_once()
        bound.assert_called_once()
        api.assert_called_once()
        self.assertEqual(probe.call_count, 2)
        driver.assert_not_called()

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.probe")
    def test_basking_lamp_requires_explicit_unique_dp(self, probe, driver):
        probe.return_value = {"1": False, "2": True, "3": False, "4": False, "0": False, "256": False}
        lamp = dict(self.cmd, outlet=4)
        self.assertEqual(states(self.cfg), [False, True, False])
        self.assertEqual(execute(self.cfg, lamp), ("blocked", None))
        for dp in (None, True, "4", 4.0, 0, 256, 1, 2, 3):
            with self.subTest(dp=dp):
                cfg = {"dps": dict(self.cfg["dps"], switch_4=dp)}
                self.assertEqual(states(cfg), [False, True, False])
                self.assertEqual(execute(cfg, lamp), ("blocked", None))
        driver.assert_not_called()

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.probe")
    def test_basking_lamp_switches_only_the_configured_dp(self, probe, driver):
        self.cfg["dps"]["switch_4"] = 104
        off = {"1": False, "2": True, "3": False, "4": True, "104": False}
        on = {**off, "104": True}
        for target, before, after in ((True, off, on), (False, on, off)):
            with self.subTest(target=target):
                probe.reset_mock()
                probe.return_value = before
                driver.reset_mock()
                driver.return_value.set_and_read.return_value = after
                self.assertEqual(execute(self.cfg, dict(self.cmd, outlet=4, on=target)),
                                 ("confirmed", [False, True, False, target]))
                probe.assert_called_once_with(self.cfg)
                driver.assert_called_once_with("outlet", dict(self.cfg, dp=104))
                driver.return_value.set_and_read.assert_called_once_with(target)

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.probe")
    def test_missing_basking_reading_blocks_only_s4_and_cannot_confirm(self, probe, driver):
        self.cfg["dps"]["switch_4"] = 4
        base = {"1": False, "2": True, "3": False}
        lamp = dict(self.cmd, outlet=4)
        for reading in (base, {**base, "4": 0}, {**base, "4": True}):
            probe.return_value = reading
            self.assertEqual(execute(self.cfg, lamp), ("blocked", None))
        driver.assert_not_called()
        probe.side_effect = [{**base, "4": False}, base]
        driver.return_value.set_and_read.return_value = {"4": True}
        self.assertEqual(execute(self.cfg, lamp), ("unknown", None))
        driver.return_value.set_and_read.assert_called_once_with(True)
        probe.side_effect = [base, {**base, "3": True}]
        driver.return_value.set_and_read.return_value = {"3": True}
        self.assertEqual(execute(self.cfg, self.cmd), ("confirmed", [False, True, True]))
        self.assertEqual(driver.call_args.args[1]["dp"], 3)

    def test_basking_reports_do_not_reuse_previous_sample(self):
        self.cfg["dps"]["switch_4"] = 104
        base = {"1": False, "2": True, "3": False}
        readings = [{**base, "104": True}, base, {**base, "104": 1}, {**base, "104": False}]
        cmd = dict(self.cmd, outlet=4, id="lamp")
        delays, reports, _ = self.collect(readings, [(c, False) for c in (None, None, cmd, None)])
        self.assertEqual(delays, [5, 5, 2, 5])
        self.assertEqual(reports[-1]["receipt"], {"id": "lamp", "status": "blocked"})
        self.assertEqual([r["states"] for r in reports], [
            [False, True, False, True], [False, True, False], [False, True, False], [False, True, False, False]])

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.states", return_value=[False] * 3)
    def test_heat_guard_and_expiry(self, states, driver):
        self.assertFalse(heat_ready(self.cfg))
        self.assertEqual(execute(self.cfg, dict(self.cmd, outlet=1)), ("blocked", None))
        self.assertEqual(execute(self.cfg, dict(self.cmd, expires=1)), ("blocked", None))
        states.assert_called_once()
        driver.assert_not_called()

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.states", return_value=[False] * 3)
    def test_expiry_while_reading_blocks_write(self, states, driver):
        with patch("unit_power.time.time", side_effect=[1, 2]):
            self.assertEqual(execute(self.cfg, dict(self.cmd, expires=2000)), ("blocked", None))
        states.assert_called_once()
        driver.assert_not_called()

    def test_only_one_collector_per_pairing_until_exit(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "pairing.json"
            path.write_text('{"fixture":1}')

            def try_duplicate(cfg):
                with self.assertRaisesRegex(SystemExit, "已有插排采集"):
                    main(path)

            with patch("unit_power.run", side_effect=try_duplicate) as start:
                main(path)
                start.assert_called_once_with({"fixture": 1})
            with patch("unit_power.run") as restart:
                main(path)
                restart.assert_called_once()
            self.assertEqual(path.read_text(), '{"fixture":1}')

    def collect(self, readings, replies, ticks=None):
        cfg = dict(self.cfg, endpoint="https://fixture.invalid/power", key="private-token", device_id="test-id")
        log = io.StringIO()
        with (redirect_stderr(log), patch("unit_power.probe", side_effect=readings),
              patch("unit_power.api", side_effect=replies) as api,
              patch("unit_power.time.monotonic", side_effect=ticks, return_value=1),
              patch("unit_power.time.sleep", side_effect=[None] * (len(readings) - 1) + [KeyboardInterrupt]) as sleep,
              patch("unit_power.TuyaSwitch") as driver, self.assertRaises(KeyboardInterrupt)):
            run(cfg)
        driver.assert_not_called()
        self.assertNotIn("private", log.getvalue())
        self.assertNotIn("test-id", log.getvalue())
        return ([c.args[0] for c in sleep.call_args_list],
                [c.args[-1] for c in api.call_args_list], log.getvalue())

    def test_offline_backoff_then_only_report_fresh_complete_states(self):
        offline = TuyaReadError("private-key", "connect")
        good = {"1": False, "2": True, "3": False}
        delays, reports, log = self.collect(
            [offline] * 9 + [good, offline, good], [(None, False)] * 2)
        self.assertEqual(delays, [2, 5, 10, 20, 30, 30, 30, 30, 30, 5, 2, 5])
        self.assertEqual([r["states"] for r in reports], [[False, True, False]] * 2)
        self.assertEqual(log.count("局域网连接失败"), 2)
        self.assertEqual(log.count("上报已恢复"), 2)
        self.assertIn("连续失败 9 次", log)
        self.assertRegex(log, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00 ")

    def test_short_poll_timeout_is_limited_to_direct_35_reads(self):
        self.cfg.update(ip="192.168.99.2", version=3.5, local_key="private-localkey", timeout_s=3)
        cfg = dict(self.cfg, endpoint="https://fixture.invalid/power", device_id="test-id", key="fixture")
        failure = TuyaReadError("private", "session")
        good = {"1": True, "2": True, "3": False}
        with (redirect_stderr(io.StringIO()), patch("unit_power.probe") as read,
              patch("unit_power.api") as report, patch("unit_power.time") as clock,
              patch("unit_power.TuyaSwitch") as driver, self.assertRaises(KeyboardInterrupt)):
            read.side_effect = [failure, failure, good, good, failure, good]
            report.side_effect = [(dict(self.cmd, id="once", on=False), False), (None, False)]
            clock.time.return_value = clock.monotonic.return_value = 1
            clock.sleep.side_effect = [None] * 4 + [KeyboardInterrupt]
            run(cfg)
        self.assertEqual([c.args[0]["timeout_s"] for c in read.call_args_list], [2, 2, 2, 3, 2, 2])
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [0.4, 2, 2, 0.4, 5])
        self.assertEqual(report.call_count, 2)
        self.assertEqual(report.call_args.args[-1]["receipt"]["status"], "blocked")
        driver.assert_not_called()
        self.assertEqual(cfg["timeout_s"], 3)

    def test_recent_strip_counts_discovery_time_then_backs_off_after_one_minute(self):
        from unit_reconnect import TuyaReconnect
        cfg = dict(ip="192.168.99.2", version=3.5, local_key="private-localkey", device_id="fixture")
        retry = TuyaReconnect(cfg)
        offline = TuyaReadError("private", "session")
        lan = Mock()
        lan.rediscover_tuya.return_value = cfg["ip"]
        with patch("unit_reconnect.monotonic") as clock, patch.dict(sys.modules, {"unit_lan": lan}):
            clock.return_value = 100
            retry.read_ok()
            for start, elapsed, expected in [(105, 4, 0.4), (109.4, 4, 2), (115.4, 8, 0.4),
                                             (123.8, 2, 3), (159, 1, 30)]:
                clock.return_value = start
                retry.poll_config(cfg)
                clock.return_value = start + elapsed
                retry.read_failed(cfg, offline, start, lambda _: self.fail("no address change"))
                self.assertEqual(retry.read_delay(offline, 30), expected)
            lan.rediscover_tuya.assert_called_once()

    def test_repeated_35_outage_still_backs_off_and_other_errors_keep_normal_delay(self):
        self.cfg.update(ip="192.168.99.2", version=3.5, local_key="private-localkey")
        offline = TuyaReadError("private", "offline")
        with patch.dict(sys.modules, {"unit_lan": Mock(rediscover_tuya=Mock(return_value=None))}):
            delays, reports, _ = self.collect([offline] * 6, [])
        self.assertEqual(delays, [0.4, 2, 10, 20, 30, 30])
        self.assertEqual(reports, [])
        for settings, error in (({}, TuyaReadError("private", "decode")),
                                ({"hub_token": "fixture"}, offline), ({"version": 3.3}, offline)):
            self.cfg.update(version=3.5, hub_token=None)
            self.cfg.update(settings)
            delays, _, _ = self.collect([error] * 2, [])
            self.assertEqual(delays, [2, 5])

    def test_readdress_verifies_all_sockets_then_reports_a_fresh_read_and_old_receipt(self):
        old, new = "192.168.99.2", "192.168.99.17"
        self.cfg.update(ip=old, version=3.5, local_key="private-localkey")
        self.cfg["dps"]["switch_4"] = 104
        cfg = dict(self.cfg, endpoint="https://fixture.invalid", device_id="test-id", key="private-token")
        lan = Mock()
        lan.rediscover_tuya.return_value = new
        before = {"1": False, "2": True, "3": False, "104": False}
        after = {**before, "104": True}
        log = io.StringIO()
        with (redirect_stderr(log), patch.dict(sys.modules, {"unit_lan": lan}),
              patch("growinghome.devices.tuya.tinytuya") as sdk, patch("unit_power.api") as api,
              patch("unit_power.time") as clock, patch("unit_power.execute", side_effect=OSError()) as command,
              self.assertRaises(KeyboardInterrupt)):
            strip = sdk.OutletDevice.return_value
            strip.status.side_effect = [{"dps": before}, {"Err": "905"}, {"Err": "901"}, {"Err": "902"},
                                        {"dps": before}, {"dps": after}, {"dps": before}]
            api.side_effect = [(dict(self.cmd, id="once"), False), (None, False), (None, False)]
            clock.monotonic.return_value = 100
            clock.sleep.side_effect = [None] * 5 + [KeyboardInterrupt]
            run(cfg)
        lan.rediscover_tuya.assert_called_once_with(dict(device_id="test-id", ip=old, version=3.5))
        self.assertEqual(cfg["ip"], old)
        self.assertEqual([c.args for c in sdk.OutletDevice.call_args_list],
                         [("test-id", ip, "private-localkey") for ip in [old] * 4 + [new] * 3])
        strip.set_status.assert_not_called()
        command.assert_called_once()
        reports = [c.args[-1] for c in api.call_args_list]
        self.assertEqual([r["states"][-1] for r in reports], [False, True, False])
        self.assertEqual([r.get("receipt") for r in reports], [None, {"id": "once", "status": "unknown"}, None])
        for secret in (old, new, "private", "test-id"):
            self.assertNotIn(secret, log.getvalue())

    def test_failed_address_validation_keeps_original_pairing_and_throttles_discovery(self):
        old, new = "192.168.99.2", "192.168.99.17"
        self.cfg.update(ip=old, version=3.5, local_key="private-localkey")
        self.cfg["dps"]["switch_4"] = 104
        cfg = dict(self.cfg, endpoint="https://fixture.invalid", device_id="test-id", key="private-token")
        missing = {"1": False, "2": True, "3": False}
        offline = TuyaReadError("private", "offline")
        lan = Mock()
        lan.rediscover_tuya.side_effect = [new, new, OSError("private")]
        log = io.StringIO()
        with (redirect_stderr(log), patch.dict(sys.modules, {"unit_lan": lan}),
              patch("unit_power.probe") as probe, patch("unit_power.api", return_value=(None, False)) as api,
              patch("unit_power.time") as clock, self.assertRaises(KeyboardInterrupt)):
            probe.side_effect = [offline] * 3 + [missing, offline, offline, TuyaReadError("private", "session"),
                                                 offline, {**missing, "104": False}]
            clock.monotonic.side_effect = [0, 2, 7, 66, 67, 127, 130, 131]
            clock.sleep.side_effect = [None] * 6 + [KeyboardInterrupt]
            run(cfg)
        self.assertEqual(lan.rediscover_tuya.call_count, 3)
        self.assertEqual([c.args[0]["ip"] for c in probe.call_args_list],
                         [old, old, old, new, old, old, new, old, old])
        api.assert_called_once()
        self.assertEqual(api.call_args.args[-1]["states"], [False, True, False, False])
        self.assertNotIn("private", log.getvalue())

    def test_no_rediscovery_for_hub_pins_legacy_protocol_or_cloud_failure(self):
        self.cfg.update(ip="192.168.99.2", version=3.5, local_key="private-localkey")
        good = {"1": False, "2": True, "3": False}
        offline = TuyaReadError("private", "connect")
        lan = Mock()
        with patch.dict(sys.modules, {"unit_lan": lan}):
            self.collect([offline, offline, good] * 3, [TimeoutError()] * 3)
            self.collect([good] * 3, [TimeoutError()] * 3)
            self.cfg["version"] = 3.3
            self.collect([offline] * 5, [])
            self.cfg.update(version=3.5, hub_token="private-hub")
            self.collect([offline] * 5, [])
        lan.rediscover_tuya.assert_not_called()

    def test_rejected_request_closes_response_stream(self):
        stream = io.BytesIO(b"private-content")
        opener = Mock()
        opener.open.side_effect = HTTPError("private-url", 403, "private-reason", HTTPMessage(), stream)
        with self.assertRaises(HTTPError):
            api(opener, "https://fixture.invalid", "fixture", {})
        self.assertTrue(stream.closed)

    def test_log_throttling_and_backoff_after_access_denied(self):
        good = {"1": True, "2": True, "3": False}
        refused = HTTPError("private-url", 403, "private-reason", HTTPMessage(), None)
        self.addCleanup(refused.close)
        delays, reports, log = self.collect(
            [{"1": False}] * 3 + [good] * 6,
            [refused] * 5 + [(None, False)], [1, 20, 301] + [t for t in range(302, 308) for _ in range(2)])
        self.assertEqual(delays, [2, 5, 10, 5, 10, 20, 30, 30, 5])
        self.assertEqual(len(reports), 6)
        self.assertEqual(log.count("三路开关状态不完整"), 2)
        self.assertEqual(log.count("云端拒绝上报"), 1)
        self.assertIn("HTTP 403", log)
        self.assertEqual(log.count("上报已恢复"), 1)
        self.assertIn("距首次失败 306.0 秒", log)

    def test_persistent_cloud_outage_backs_off_then_resets(self):
        good = {"1": True, "2": True, "3": False}
        down = ConnectionError("private-host")
        delays, _, log = self.collect([good] * 9, [down] * 7 + [(None, False), down])
        self.assertEqual(delays, [5, 5, 5, 10, 20, 30, 30, 5, 5])
        self.assertEqual(log.count("云端上报失败"), 2)

    def test_slow_reports_count_heater_checks_and_keep_interlock_during_recovery(self):
        endpoint = "https://fixture.invalid/power"
        cfg = dict(self.cfg, endpoint=endpoint, key="private-key", device_id="test-id")
        cmd = dict(self.cmd, id="heater", outlet=1)
        now = 100
        durations = iter([6, 6, 1, 5])
        replies = iter([URLError(TimeoutError("private-host")),
                        HTTPError(endpoint, 409, "private-body", HTTPMessage(), None),
                        {"command": cmd}, {"command": None}])

        def heater_check(_):
            nonlocal now
            now += 3
            return False

        def post(req, timeout):
            nonlocal now
            now += next(durations)
            reply = next(replies)
            if isinstance(reply, Exception):
                raise reply
            return addinfourl(io.BytesIO(json.dumps(reply).encode()), HTTPMessage(), endpoint, 200)

        delays = []

        def sleep(delay):
            nonlocal now
            delays.append(delay)
            now += delay
            if len(delays) == 4:
                raise KeyboardInterrupt

        log = io.StringIO()
        with (redirect_stderr(log), patch("unit_power.time") as clock,
              patch("unit_power.heat_ready", side_effect=heater_check) as checks,
              patch("urllib.request.OpenerDirector.open", side_effect=post) as uploads,
              patch("unit_power.states", return_value=[False] * 3) as reads,
              patch("unit_power.TuyaSwitch") as driver, self.assertRaises(KeyboardInterrupt)):
            clock.monotonic = clock.time = lambda: now
            clock.sleep = sleep
            run(cfg)
        self.assertEqual(delays, [0, 0, 2, 0])
        self.assertEqual([c.args[0].get_header("X-gh-edge-wait") for c in uploads.call_args_list],
                         ["1", None, None, "1"])
        reports = [json.loads(c.args[0].data) for c in uploads.call_args_list]
        self.assertEqual([r["at"] for r in reports], [100000, 109000, 118000, 127000])
        self.assertEqual(reports[-1]["receipt"], {"id": "heater", "status": "blocked"})
        self.assertEqual(reads.call_count, 5)
        self.assertEqual(checks.call_count, 5)
        driver.assert_not_called()
        self.assertIn("超时", log.getvalue())
        self.assertIn("HTTP 409", log.getvalue())
        self.assertNotIn("private", log.getvalue())

    def test_wake_refreshes_before_claim_and_readback_is_reported_immediately(self):
        endpoint = "https://fixture.invalid/power"

        def reply(command=None, wake=False):
            headers = HTTPMessage()
            if wake:
                headers["X-GH-Edge-Wake"] = "1"
            return addinfourl(io.BytesIO(json.dumps({"command": command}).encode()), headers, endpoint, 200)

        cfg = dict(self.cfg, endpoint=endpoint, key="token", device_id="test-id")
        cmd = dict(self.cmd, id="once")
        idle = {"1": False, "2": False, "3": False}
        next_read = {**idle, "2": True}
        after = {**next_read, "3": True}
        # The upload of the immediate readback fails. The retry must include
        # the receipt with a *new* sample, without repeating the write.
        with (redirect_stderr(io.StringIO()), patch("urllib.request.OpenerDirector.open") as post,
              patch("unit_power.probe", side_effect=[idle, next_read, next_read, idle, idle]) as probe,
              patch("unit_power.TuyaSwitch") as driver, patch("unit_power.time") as clock,
              self.assertRaises(KeyboardInterrupt)):
            post.side_effect = [reply(wake=True), reply(cmd), TimeoutError(), reply(), reply()]
            driver.return_value.set_and_read.return_value = after
            clock.monotonic.side_effect = [0, 1, 1, 1, 1, 11, 11, 11.5, 16, 16.5]
            clock.time.return_value = 100
            clock.sleep.side_effect = [None, None, None, KeyboardInterrupt]
            run(cfg)
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [0, 0, 4.5, 4.5])
        self.assertEqual(probe.call_count, 5)
        driver.return_value.set_and_read.assert_called_once_with(True)
        self.assertEqual([c.args[0].get_header("X-gh-edge-wait") for c in post.call_args_list],
                         ["1", "1", "1", None, "1"])
        self.assertEqual([c.kwargs["timeout"] for c in post.call_args_list], [10, 10, 10, 5, 10])
        reports = [json.loads(c.args[0].data) for c in post.call_args_list]
        self.assertEqual([r["states"][1:] for r in reports], [
            [False, False], [True, False], [True, True], [False, False], [False, False]])
        receipt = {"id": "once", "status": "confirmed"}
        self.assertEqual([r.get("receipt") for r in reports], [None, None, receipt, receipt, None])

    @patch("unit_power.execute", side_effect=OSError("private-command"))
    def test_pending_receipt_survives_outage_without_replaying_command(self, execute_mock):
        good = {"1": True, "2": False, "3": False}
        cmd = dict(self.cmd, id="once")
        delays, reports, log = self.collect(
            [good] + [TuyaReadError("private-key", "timeout")] * 8 + [good] * 3,
            [(cmd, False), TimeoutError("private-url"), (None, False), (None, False)])
        execute_mock.assert_called_once()
        self.assertEqual(delays, [2, 2, 5, 10, 20, 30, 30, 30, 30, 5, 5, 5])
        receipt = {"id": "once", "status": "unknown"}
        self.assertEqual([r.get("receipt") for r in reports], [None, receipt, receipt, None])
        self.assertIn("开关操作结果不确定", log)
        self.assertIn("设备响应超时", log)
        self.assertIn("云端上报失败", log)
        self.assertEqual(log.count("上报已恢复"), 1)

    def test_simulated_day_with_five_hour_outage(self):
        # Advance a virtual clock. No real network, database, device or sleeps.
        hour = 3600
        down, back = 18 * hour, 23 * hour
        now = 0
        attempts = []
        reports = []

        def sleep(delay):
            nonlocal now
            now += delay
            if now >= 24 * hour:
                raise KeyboardInterrupt

        def read(cfg):
            attempts.append(now)
            if down <= now < back:
                raise TuyaReadError("fixture", "connect")
            return {"1": False, "2": True, "3": now >= back}

        def report(opener, endpoint, token, payload, *, wait):
            reports.append((payload["at"], payload["states"][2]))
            return None, False

        cfg = dict(self.cfg, endpoint="https://fixture.invalid", key="fixture", device_id="test-id")
        log = io.StringIO()
        with (redirect_stderr(log), patch("unit_power.time") as clock,
              patch("unit_power.probe", read), patch("unit_power.api", report),
              patch("unit_power.execute") as execute_mock, self.assertRaises(KeyboardInterrupt)):
            clock.sleep = sleep
            clock.time = clock.monotonic = lambda: now
            run(cfg)
        execute_mock.assert_not_called()
        self.assertEqual([t for t in attempts if t < down], list(range(0, down, 5)))
        self.assertLessEqual(sum(down <= t < back for t in attempts), 605)
        self.assertEqual(reports, [(t * 1000, t >= back) for t in attempts if not down <= t < back])
        self.assertLess(next(t for t in attempts if t >= back) - back, 30)
        self.assertEqual(log.getvalue().count("上报已恢复"), 1)

    def test_poll_reader_releases_before_control_and_reports_only_verified_write_result(self):
        cfg = dict(self.cfg, endpoint="https://fixture.invalid", key="private", device_id="test-id",
                   local_key="private-localkey", version=3.5, persistent_reads=True)
        snapshot = {"1": True, "2": False, "3": True}
        cmd = dict(self.cmd, id="light-off", on=False)
        events = []

        def read(*_):
            events.append("read")
            return snapshot

        def switch(*_):
            events.append("execute")
            return "confirmed", [True, False, False]

        with (redirect_stderr(io.StringIO()), patch("unit_power.PollReader") as factory,
              patch("unit_power.time") as clock, patch("unit_power.execute") as execute_mock,
              patch("unit_power.api") as post, self.assertRaises(KeyboardInterrupt)):
            reader = factory.return_value
            reader.read.side_effect = read
            reader.reuses = 0
            reader.close.side_effect = lambda: events.append("close")
            execute_mock.side_effect = switch
            post.side_effect = [(None, True), (cmd, False), (None, False)]
            clock.monotonic.return_value = 1
            clock.sleep.side_effect = [None, KeyboardInterrupt]
            run(cfg)
        factory.assert_called_once_with(True)
        self.assertEqual(events, ["read", "read", "close", "execute", "close"])
        self.assertEqual(post.call_args.args[-1]["states"], [True, False, False])
        self.assertEqual(post.call_args.args[-1]["receipt"], {"id": "light-off", "status": "confirmed"})

    def test_reader_is_released_before_address_verification_and_on_incomplete_data(self):
        cfg = dict(self.cfg, endpoint="https://fixture.invalid", key="private", device_id="test-id",
                   local_key="private-localkey", version=3.5, persistent_reads=True, ip="192.168.99.2")
        lan = Mock()
        lan.rediscover_tuya.return_value = "192.168.99.17"
        with (redirect_stderr(io.StringIO()), patch.dict(sys.modules, {"unit_lan": lan}),
              patch("unit_power.PollReader") as factory, patch("unit_power.time") as clock,
              patch("unit_power.probe") as verify, patch("unit_power.api") as post,
              self.assertRaises(KeyboardInterrupt)):
            reader = factory.return_value
            reader.reuses = 0
            reader.read.side_effect = [{"1": False}] + [TuyaReadError("fixture", "offline")] * 3
            closed: list[int] = []

            def validate(_):
                closed.append(reader.close.call_count)
                return {"1": True, "2": True, "3": True}

            verify.side_effect = validate
            clock.monotonic.return_value = 100
            clock.sleep.side_effect = [None] * 3 + [KeyboardInterrupt]
            run(cfg)
        self.assertEqual(closed, [4])
        self.assertEqual(reader.close.call_count, 5)
        post.assert_not_called()
