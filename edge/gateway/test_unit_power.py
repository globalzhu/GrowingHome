import sys
import time
from pathlib import Path
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hub"))
from unit_power import execute, heat_ready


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
