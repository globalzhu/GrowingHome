"""通过 ESP32 上的继电器控制的低压设备（风扇、12 V 小水泵等）。"""
from __future__ import annotations

from .base import DeviceError, Switch


class MqttRelay(Switch):
    driver = "mqtt_relay"

    def __init__(self, name: str, cfg: dict, bridge=None, state=None):
        super().__init__(name, cfg)
        self.bridge = bridge
        self.state = state
        self.channel = cfg.get("channel", name)
        self.node = cfg.get("node")
        self.max_on_s = int(cfg.get("max_on_s", 0))  # >0 时由 ESP32 本地到时自动关

    def set(self, on: bool) -> None:
        if self.bridge is None:
            raise DeviceError("MQTT 未启用")
        cmd = {"action": "relay", "target": self.channel, "state": bool(on)}
        if on and self.max_on_s:
            cmd["duration_s"] = self.max_on_s
        self.bridge.send_cmd(cmd, node=self.node)

    def get(self) -> bool | None:
        if not self.state:
            return None
        relay = self.state.readings.get("relay") or {}
        v = relay.get(self.channel)
        return bool(v) if v is not None else None
