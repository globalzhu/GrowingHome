"""内存中的实时状态：最新读数、节点在线情况、设备状态、当前告警。"""
from __future__ import annotations

import threading
import time
from typing import Any


class LiveState:
    def __init__(self, node_offline_s: float = 120):
        self._lock = threading.RLock()
        self.node_offline_s = node_offline_s
        self.readings: dict[str, Any] = {}
        self.reading_ts: dict[str, float] = {}
        self.node: dict[str, Any] = {"id": None, "online": False, "last_seen": 0.0, "fw": None, "ip": None}
        self.devices: dict[str, dict] = {}  # name -> {state, reason, ts, error}
        self.alerts: dict[str, dict] = {}  # code -> alert dict
        self.mode: str = "normal"
        self.turtle_position: dict = {"where": "unknown", "ts": 0.0, "source": None}
        self.activity: dict = {"score": None, "ts": 0.0}

    def update_readings(self, values: dict, node_id: str | None = None, ts: float | None = None) -> None:
        ts = ts or time.time()
        with self._lock:
            for k, v in values.items():
                if k in ("node", "uptime", "rssi", "fw"):
                    continue
                self.readings[k] = v
                self.reading_ts[k] = ts
            if node_id:
                self.node["id"] = node_id
            self.node["last_seen"] = ts
            self.node["online"] = True
            if "fw" in values:
                self.node["fw"] = values["fw"]
            if "rssi" in values:
                self.node["rssi"] = values["rssi"]

    def set_node_status(self, online: bool, info: dict | None = None) -> None:
        with self._lock:
            self.node["online"] = online
            if info:
                self.node.update({k: v for k, v in info.items() if k in ("fw", "ip")})

    def node_online(self, now: float | None = None) -> bool:
        now = now or time.time()
        with self._lock:
            return bool(self.node["online"]) and (now - self.node["last_seen"]) < self.node_offline_s

    def fresh_readings(self, max_age_s: float, now: float | None = None) -> dict:
        now = now or time.time()
        with self._lock:
            return {k: v for k, v in self.readings.items() if now - self.reading_ts.get(k, 0) <= max_age_s}

    def set_device(self, name: str, state: bool | None, reason: str = "", error: str | None = None) -> None:
        with self._lock:
            d = self.devices.setdefault(name, {})
            if state is not None:
                if d.get("state") != state:
                    d["changed_at"] = time.time()
                d["state"] = state
            d["reason"] = reason
            d["error"] = error
            d["ts"] = time.time()

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "readings": dict(self.readings),
                "reading_ts": dict(self.reading_ts),
                "node": dict(self.node, online=self.node_online()),
                "devices": {k: dict(v) for k, v in self.devices.items()},
                "alerts": list(self.alerts.values()),
                "mode": self.mode,
                "turtle_position": dict(self.turtle_position),
                "activity": dict(self.activity),
            }
