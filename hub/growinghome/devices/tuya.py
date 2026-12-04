"""涂鸦（Tuya / Smart Life）设备的局域网直连，依赖 tinytuya。

local_key 的获取：在 https://iot.tuya.com 免费注册开发者账号，关联 Smart Life App 账号后，
运行 `python -m tinytuya wizard` 即可导出每个设备的 id、ip、local_key 和 version。
喂食器的「手动喂食」数据点（DP）各厂家不同，常见是 3 或 101；
用 `python -m tinytuya scan` + 设备 status() 对照 App 里的操作确认。
"""
from __future__ import annotations

import threading

from .base import DeviceError, Feeder, Switch

try:  # 可选依赖
    import tinytuya  # type: ignore
except Exception:  # noqa: BLE001
    tinytuya = None


def _device(cfg: dict, cls_name: str = "OutletDevice"):
    if tinytuya is None:
        raise DeviceError("未安装 tinytuya：pip install tinytuya")
    cls = getattr(tinytuya, cls_name)
    d = cls(cfg["device_id"], cfg["ip"], cfg["local_key"])
    d.set_version(float(cfg.get("version", 3.3)))
    d.set_socketTimeout(float(cfg.get("timeout_s", 5)))
    d.set_socketPersistent(False)
    return d


def _check(res) -> dict:
    if isinstance(res, dict) and res.get("Error"):
        raise DeviceError(f"Tuya 错误: {res.get('Error')} ({res.get('Err')})")
    return res if isinstance(res, dict) else {}


class TuyaSwitch(Switch):
    driver = "tuya"

    def __init__(self, name: str, cfg: dict):
        super().__init__(name, cfg)
        self.dp = int(cfg.get("dp", 1))
        self._lock = threading.Lock()

    def set(self, on: bool) -> None:
        with self._lock:
            _check(_device(self.cfg).set_status(on, switch=self.dp))

    def get(self) -> bool | None:
        with self._lock:
            data = _check(_device(self.cfg).status())
        dps = data.get("dps", {})
        v = dps.get(str(self.dp))
        return bool(v) if v is not None else None


class TuyaFeeder(Feeder):
    driver = "tuya_feeder"

    def __init__(self, name: str, cfg: dict):
        super().__init__(name, cfg)
        self.dp = int(cfg.get("dp", 3))
        self.value_mode = cfg.get("value_mode", "units")  # units: 写入份数；trigger: 写 True 一次喂一份
        self._lock = threading.Lock()

    def feed(self, units: int) -> None:
        with self._lock:
            d = _device(self.cfg, "Device")
            if self.value_mode == "trigger":
                for _ in range(units):
                    _check(d.set_value(self.dp, True))
            else:
                _check(d.set_value(self.dp, int(units)))
