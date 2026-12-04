"""局域网 HTTP 智能插座：Shelly（Gen2/3/4 RPC 与 Gen1）和 Tasmota。"""
from __future__ import annotations

from .base import DeviceError, Switch, http_get_json, q


class ShellySwitch(Switch):
    """Shelly Plug US Gen4 等。gen: 2 表示 Gen2 及以上（RPC 接口），1 表示 Gen1。

    建议在 Shelly App 里为加热棒、灯分别设置「上电恢复为：上次状态 / 关闭」，并给灯设兜底定时。
    """

    driver = "shelly"

    def __init__(self, name: str, cfg: dict):
        super().__init__(name, cfg)
        self.host = cfg["host"]
        self.channel = int(cfg.get("channel", 0))
        self.gen = int(cfg.get("gen", 2))
        self.timeout = float(cfg.get("timeout_s", 4))

    def set(self, on: bool) -> None:
        if self.gen >= 2:
            url = f"http://{self.host}/rpc/Switch.Set?id={self.channel}&on={'true' if on else 'false'}"
        else:
            url = f"http://{self.host}/relay/{self.channel}?turn={'on' if on else 'off'}"
        http_get_json(url, self.timeout)

    def get(self) -> bool | None:
        if self.gen >= 2:
            data = http_get_json(f"http://{self.host}/rpc/Switch.GetStatus?id={self.channel}", self.timeout)
            return bool(data.get("output"))
        data = http_get_json(f"http://{self.host}/relay/{self.channel}", self.timeout)
        return bool(data.get("ison"))

    def power_w(self) -> float | None:
        """Gen2+ 插座带功率计：可用来判断加热棒是否真的在耗电。"""
        if self.gen < 2:
            return None
        data = http_get_json(f"http://{self.host}/rpc/Switch.GetStatus?id={self.channel}", self.timeout)
        return data.get("apower")


class TasmotaSwitch(Switch):
    driver = "tasmota"

    def __init__(self, name: str, cfg: dict):
        super().__init__(name, cfg)
        self.host = cfg["host"]
        self.index = int(cfg.get("index", 1))
        self.user = cfg.get("user")
        self.password = cfg.get("password")
        self.timeout = float(cfg.get("timeout_s", 4))

    def _cmd(self, cmnd: str) -> dict:
        auth = f"user={q(self.user)}&password={q(self.password or '')}&" if self.user else ""
        return http_get_json(f"http://{self.host}/cm?{auth}cmnd={q(cmnd)}", self.timeout)

    def _parse(self, data: dict) -> bool:
        for key in (f"POWER{self.index}", "POWER"):
            if key in data:
                return str(data[key]).upper() == "ON"
        raise DeviceError(f"Tasmota 返回无法解析: {data}")

    def set(self, on: bool) -> None:
        self._parse(self._cmd(f"Power{self.index} {'On' if on else 'Off'}"))

    def get(self) -> bool | None:
        return self._parse(self._cmd(f"Power{self.index}"))
