"""设备注册：根据 config.yaml 的 devices 段创建驱动；模拟模式下全部用虚拟设备。"""
from __future__ import annotations

from .base import DeviceError, Feeder, Switch
from .http_plugs import ShellySwitch, TasmotaSwitch
from .mqtt_relay import MqttRelay
from .tuya import TuyaFeeder, TuyaSwitch, poll_switches, probe

STANDARD_SWITCHES = ("heater", "basking_lamp", "uvb_lamp", "filter", "fan", "pump_drain", "pump_fill")
LABELS = {
    "heater": "加热棒",
    "basking_lamp": "晒灯",
    "uvb_lamp": "UVB 灯",
    "filter": "过滤器",
    "fan": "排风扇",
    "pump_drain": "排水泵",
    "pump_fill": "补水泵",
    "feeder": "喂食器",
}


class SimSwitch(Switch):
    driver = "sim"

    def __init__(self, name: str, sim):
        super().__init__(name, {"label": LABELS.get(name, name)})
        self.sim = sim

    def set(self, on: bool) -> None:
        self.sim.set_device(self.name, on)

    def get(self) -> bool | None:
        return self.sim.devices.get(self.name)


class SimFeeder(Feeder):
    driver = "sim"

    def __init__(self, name: str, sim):
        super().__init__(name, {"label": LABELS.get(name, name)})
        self.sim = sim

    def feed(self, units: int) -> None:
        self.sim.feed(units)


def build_devices(cfg: dict, sim=None, bridge=None, state=None) -> tuple[dict[str, Switch], Feeder | None]:
    switches: dict[str, Switch] = {}
    feeder: Feeder | None = None
    if sim is not None:
        for name in STANDARD_SWITCHES:
            switches[name] = SimSwitch(name, sim)
        return switches, SimFeeder("feeder", sim)

    for name, dcfg in (cfg.get("devices") or {}).items():
        dcfg = dict(dcfg or {})
        dcfg.setdefault("label", LABELS.get(name, name))
        driver = dcfg.get("driver")
        if name == "feeder":
            if driver == "tuya_feeder":
                feeder = TuyaFeeder(name, dcfg)
            else:
                raise ValueError(f"喂食器暂不支持驱动 {driver!r}")
            continue
        if driver == "shelly":
            switches[name] = ShellySwitch(name, dcfg)
        elif driver == "tasmota":
            switches[name] = TasmotaSwitch(name, dcfg)
        elif driver == "tuya":
            switches[name] = TuyaSwitch(name, dcfg)
        elif driver == "mqtt_relay":
            switches[name] = MqttRelay(name, dcfg, bridge=bridge, state=state)
        else:
            raise ValueError(f"设备 {name}: 未知驱动 {driver!r}")
    return switches, feeder


__all__ = ["build_devices", "DeviceError", "Switch", "Feeder", "LABELS", "STANDARD_SWITCHES",
           "poll_switches", "probe"]
