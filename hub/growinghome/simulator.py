"""虚拟龟缸：没有硬件时用来跑通全部流程。

包含一个简化的热力学模型（加热棒、晒灯、室温昼夜变化）、水质漂移、一只会晒背/觅食的虚拟龟，
并能画出俯视画面供「直播」和视觉流程使用。还能注入故障（漏水、低水位、探头失效）来演练安全规则。
"""
from __future__ import annotations

import math
import random
import threading

import numpy as np

try:
    import cv2  # type: ignore
except Exception:  # noqa: BLE001
    cv2 = None

from .devices import STANDARD_SWITCHES


class TankSim:
    def __init__(self, cfg: dict, clock, seed: int = 7):
        self.clock = clock
        self.rng = random.Random(seed)
        tank = cfg.get("tank", {})
        self.liters = tank.get("length_cm", 40) * tank.get("width_cm", 40) * tank.get("water_depth_cm", 12) / 1000
        self.heater_w = 50.0
        self._lock = threading.RLock()
        self.devices = {n: False for n in STANDARD_SWITCHES}
        self.water = 22.5
        self.air = 22.0
        self.bask = 22.0
        self.humidity = 65.0
        self.tds_base = 180.0
        self.tds = 185.0
        self.food = 0.0  # 水里未吃的食物（份）
        self.eaten_total = 0.0
        self.turtle = {"where": "water", "x": 0.35, "y": 0.5, "weight_g": 62.0, "shell_mm": 48.0, "hunger": 0.6}
        self.faults: set[str] = set()
        self.last = clock.ts()

    # ---------- 设备 ----------
    def set_device(self, name: str, on: bool) -> None:
        with self._lock:
            self.devices[name] = bool(on)

    def feed(self, units: int) -> None:
        with self._lock:
            self.food += units

    def set_fault(self, fault: str, on: bool) -> None:
        with self._lock:
            (self.faults.add if on else self.faults.discard)(fault)

    # ---------- 物理 ----------
    def step(self) -> None:
        with self._lock:
            now = self.clock.ts()
            dt_total = max(0.0, now - self.last)
            self.last = now
            while dt_total > 0:
                dt = min(30.0, dt_total)
                self._substep(dt, now - dt_total + dt)
                dt_total -= dt

    def _substep(self, dt: float, ts: float) -> None:
        hour = (ts / 3600 + self.clock.now().utcoffset().total_seconds() / 3600) % 24
        room = 21.0 + 1.5 * math.sin(2 * math.pi * (hour - 9) / 24)
        lamp = self.devices["basking_lamp"]
        heater = self.devices["heater"] and "level_low" not in self.faults
        # 加热棒自带温控：模拟设在 28 ℃
        heater_power = self.heater_w if heater and self.water < 28.0 else 0.0
        c = self.liters * 4186.0
        loss = 3.5 * (self.water - room) + (1.5 if self.devices["filter"] else 0.0)
        lamp_gain = 6.0 if lamp else 0.0
        self.water += (heater_power + lamp_gain - loss) / c * dt
        air_target = room + (3.0 if lamp else 0.0) + 0.3 * (self.water - room)
        self.air += (air_target - self.air) * min(1.0, dt / 600)
        bask_target = self.air + (7.5 if lamp else 0.0)
        self.bask += (bask_target - self.bask) * min(1.0, dt / 300)
        hum_target = 62 + 1.5 * (self.water - self.air) + (-6 if self.devices["fan"] else 0)
        self.humidity += (hum_target - self.humidity) * min(1.0, dt / 900)
        # 水质：每天自然上升，剩饵加速
        self.tds += dt / 86400 * 12 + self.food * dt * 0.002
        if self.devices["filter"]:
            self.food = max(0.0, self.food - dt * 0.0002)
        # 换水泵（简化：排水 + 补水 = 换水）
        if self.devices["pump_drain"] and self.devices["pump_fill"]:
            self.tds += (self.tds_base - self.tds) * min(1.0, dt / 1200)
        self._turtle(dt, room)

    def _turtle(self, dt: float, room: float) -> None:
        t = self.turtle
        appetite = max(0.0, min(1.0, (self.water - 20) / 6))
        if self.food > 0 and t["where"] == "water":
            eat = min(self.food, dt / 90 * appetite * (0.4 + t["hunger"]))
            self.food -= eat
            self.eaten_total += eat
            t["hunger"] = max(0.0, t["hunger"] - eat * 0.3)
            t["weight_g"] += eat * 0.05
            t["shell_mm"] += eat * 0.004
        t["hunger"] = min(1.0, t["hunger"] + dt / 86400 * 0.8)
        minutes_ = dt / 60
        lamp = self.devices["basking_lamp"]
        if t["where"] == "water":
            p = (0.035 if lamp else 0.002) * (1.3 if self.water < 25 else 1.0)
            if self.food > 0.2:
                p *= 0.2
            if self.rng.random() < 1 - (1 - p) ** minutes_:
                t["where"] = "basking"
            else:
                t["x"] = min(0.6, max(0.08, t["x"] + self.rng.uniform(-0.04, 0.04) * minutes_ ** 0.5))
                t["y"] = min(0.85, max(0.15, t["y"] + self.rng.uniform(-0.04, 0.04) * minutes_ ** 0.5))
        else:
            p = 0.03 if lamp else 0.2
            if self.bask > 36:
                p = 0.3
            if self.rng.random() < 1 - (1 - p) ** minutes_:
                t["where"] = "water"
                t["x"], t["y"] = 0.55, 0.5
            else:
                t["x"], t["y"] = 0.82, 0.45

    # ---------- 输出 ----------
    def telemetry(self) -> dict:
        self.step()
        with self._lock:
            n = self.rng.gauss
            w1 = round(self.water + n(0, 0.04), 2)
            w2 = round(self.water + n(0, 0.04) + 0.05, 2)
            if "probe_fault" in self.faults:
                w2 = 85.0
            return {
                "node": "sim",
                "fw": "sim",
                "rssi": -50,
                "water_temp_1": w1,
                "water_temp_2": w2,
                "air_temp": round(self.air + n(0, 0.1), 2),
                "air_humidity": round(max(30, min(99, self.humidity + n(0, 0.6))), 1),
                "bask_temp": round(self.bask + n(0, 0.2), 2),
                "uv_index": round((2.6 + n(0, 0.05)) if self.devices["uvb_lamp"] else 0.0, 2),
                "tds": round(self.tds + n(0, 2)),
                "turbidity_v": round(max(0.5, 4.15 - 0.002 * (self.tds - self.tds_base) - 0.25 * self.food), 3),
                "level_low": "level_low" in self.faults,
                "level_high": "level_high" in self.faults,
                "leak": "leak" in self.faults,
                "weight_g": None,
                "relay": {"fan": self.devices["fan"], "aux": False},
            }

    def truth(self) -> dict:
        with self._lock:
            return {"turtle": dict(self.turtle), "food_in_water": round(self.food, 2), "faults": sorted(self.faults)}

    def render_jpeg(self, width: int = 640, height: int = 480) -> bytes | None:
        """画一张俯视画面：左边水区、右边晒台、龟的位置、剩余食物、灯光光晕。"""
        if cv2 is None:
            return None
        self.step()
        with self._lock:
            img = np.zeros((height, width, 3), dtype=np.uint8)
            img[:] = (140, 120, 40)  # BGR 湖水青偏暗
            bx = int(width * 0.7)
            cv2.rectangle(img, (bx, int(height * 0.15)), (width - 20, int(height * 0.8)), (150, 190, 215), -1)
            if self.devices["basking_lamp"]:
                overlay = img.copy()
                cv2.circle(overlay, (int(width * 0.84), int(height * 0.45)), 140, (60, 170, 240), -1)
                img = cv2.addWeighted(overlay, 0.25, img, 0.75, 0)
            for i in range(int(round(self.food * 4))):
                px = int(width * (0.3 + 0.05 * math.sin(i * 1.7)))
                py = int(height * (0.45 + 0.08 * math.cos(i * 2.3)))
                cv2.circle(img, (px, py), 4, (40, 80, 120), -1)
            t = self.turtle
            cx, cy = int(t["x"] * width), int(t["y"] * height)
            r = int(28 + (t["shell_mm"] - 48) * 0.4)
            cv2.ellipse(img, (cx, cy), (r, int(r * 0.8)), 0, 0, 360, (60, 110, 70), -1)
            cv2.ellipse(img, (cx, cy), (r, int(r * 0.8)), 0, 0, 360, (40, 70, 45), 2)
            cv2.circle(img, (cx - r - 8, cy), 9, (80, 140, 90), -1)
            stamp = self.clock.now().strftime("%Y-%m-%d %H:%M")
            cv2.putText(img, f"SIM {stamp}  water {self.water:.1f}C  bask {self.bask:.1f}C", (12, height - 14),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.5, (240, 240, 240), 1, cv2.LINE_AA)
            ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
            return buf.tobytes() if ok else None
