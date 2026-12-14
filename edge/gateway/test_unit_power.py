import io
import sys
import time
from contextlib import redirect_stderr
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hub"))
from unit_power import TuyaReadError, execute, heat_ready, run


class OutletControl(unittest.TestCase):
    def setUp(self):
        self.cfg = {"dps": {"switch_1": 1, "switch_2": 2, "switch_3": 3}}
        self.cmd = {"outlet": 3, "on": True, "expires": int(time.time() * 1000) + 12000}

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.states")
    def test_light_feedback(self, states, driver):
        states.side_effect = [[False] * 3, [False, False, True]]
        self.assertEqual(execute(self.cfg, self.cmd), "confirmed")
        driver.return_value.set.assert_called_once_with(True)
        self.assertEqual(driver.call_args.args[1]["dp"], 3)

    @patch("unit_power.TuyaSwitch")
    @patch("unit_power.states", return_value=[False] * 3)
    def test_heat_guard_and_expiry(self, states, driver):
        self.assertFalse(heat_ready(self.cfg))
        self.assertEqual(execute(self.cfg, dict(self.cmd, outlet=1)), "blocked")
        self.assertEqual(execute(self.cfg, dict(self.cmd, expires=1)), "blocked")
        driver.assert_not_called()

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
            [offline] * 9 + [good, offline, good], [{"command": None}] * 2)
        self.assertEqual(delays, [2, 2, 2, 2, 4, 8, 16, 30, 30, 2, 2, 2])
        self.assertEqual([r["states"] for r in reports], [[False, True, False]] * 2)
        self.assertEqual(log.count("局域网连接失败"), 2)
        self.assertEqual(log.count("上报已恢复"), 2)

    def test_log_throttling_and_report_failures_do_not_slow_device_reads(self):
        good = {"1": True, "2": True, "3": False}
        refused = HTTPError("private-url", 403, "private-reason", {}, None)
        delays, reports, log = self.collect(
            [{"1": False}] * 3 + [good] * 6,
            [refused] * 5 + [{"command": None}], [1, 20, 301, 302, 303, 304, 305, 306])
        self.assertEqual(delays, [2] * 9)
        self.assertEqual(len(reports), 6)
        self.assertEqual(log.count("三路开关状态不完整"), 2)
        self.assertEqual(log.count("云端拒绝上报"), 1)
        self.assertEqual(log.count("上报已恢复"), 1)

    @patch("unit_power.execute", side_effect=OSError("private-command"))
    def test_pending_receipt_survives_outage_without_replaying_command(self, execute_mock):
        good = {"1": True, "2": False, "3": False}
        cmd = dict(self.cmd, id="once")
        delays, reports, log = self.collect(
            [good] + [TuyaReadError("private-key", "timeout")] * 8 + [good] * 3,
            [{"command": cmd}, TimeoutError("private-url"), {"command": None}, {"command": None}])
        execute_mock.assert_called_once()
        self.assertEqual(delays, [2, 2, 2, 2, 2, 4, 8, 16, 30, 2, 2, 2])
        receipt = {"id": "once", "status": "unknown"}
        self.assertEqual([r.get("receipt") for r in reports], [None, receipt, receipt, None])
        self.assertIn("开关操作结果不确定", log)
        self.assertIn("设备响应超时", log)
        self.assertIn("云端上报失败", log)
        self.assertEqual(log.count("上报已恢复"), 1)
