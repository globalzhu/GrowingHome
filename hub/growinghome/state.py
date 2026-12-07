"""内存中的实时状态：最新读数、节点在线情况、设备状态、当前告警。"""
from __future__ import annotations

import threading
import time
from typing import Any

from .store import Store

WATER_ALARMS = frozenset({"level_low", "level_high", "leak"})


class LiveState:
    def __init__(self, node_offline_s: float = 120, *, store: Store | None = None):
        self._lock = threading.RLock()
        self.node_offline_s = node_offline_s
        self._store = store
        self._saved_alarms = WATER_ALARMS.intersection(store.setting_get("water_alarms", [])) if store else set()
        self.readings: dict[str, Any] = dict.fromkeys(self._saved_alarms, True)
        self.reading_ts: dict[str, float] = {}
        self.node: dict[str, Any] = {"id": None, "online": False, "last_seen": 0.0, "fw": None, "ip": None}
        self.devices: dict[str, dict] = {}  # name -> {state, reason, ts, error}
        self.alerts: dict[str, dict] = {}  # code -> alert dict
        self.mode: str = "normal"
        self.turtle_position: dict = {"where": "unknown", "ts": 0.0, "source": None}
        self.activity: dict = {"score": None, "ts": 0.0}

    def _save_water_alarms(self) -> None:
        # 遥测历史按分钟采样，可能漏掉断线前最后一条告警。状态变化时单独存储。
        if self._store is not None:
            active = {k for k in WATER_ALARMS if self.readings.get(k) is True}
            if active != self._saved_alarms:
                self._store.setting_set("water_alarms", sorted(active))
                self._saved_alarms = active

    def latch_water_alarm(self, name: str) -> None:
        """告警事件只触发保护，不替代在线心跳。恢复由下一次有效遥测确认。"""
        if not isinstance(name, str) or name not in WATER_ALARMS:
            return
        with self._lock:
            self.readings[name] = True
            self.reading_ts[name] = time.time()
            self._save_water_alarms()

    def update_readings(self, values: dict, node_id: str | None = None, ts: float | None = None) -> None:
        ts = ts or time.time()
        with self._lock:
            for k, v in values.items():
                if k in ("node", "uptime", "rssi", "fw"):
                    continue
                if k in WATER_ALARMS and not isinstance(v, bool):
                    continue
                self.readings[k] = v
                self.reading_ts[k] = ts
            self._save_water_alarms()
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
            return {k: v for k, v in self.readings.items()
                    if (k in WATER_ALARMS and v is True) or now - self.reading_ts.get(k, 0) <= max_age_s}

    def forget_devices(self, names) -> None:
        with self._lock:
            for name in names:
                self.devices.pop(name, None)

    def observe_device(self, name: str, reading: dict, now: float) -> None:
        with self._lock:
            d = self.devices.setdefault(name, {})
            if d.get("state") != reading["state"]:
                d["changed_at"] = now
            d.update(reading, ts=now)

    def set_device(self, name: str, state: bool | None, reason: str = "", error: str | None = None) -> None:
        with self._lock:
            d = self.devices.setdefault(name, {})
            if d.get("state") != state:
                d["changed_at"] = time.time()
                d.pop("power_w", None)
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
