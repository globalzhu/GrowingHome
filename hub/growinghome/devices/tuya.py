"""涂鸦（Tuya / Smart Life）设备的局域网直连，依赖 tinytuya。

local_key 的获取：在 https://iot.tuya.com 免费注册开发者账号，关联 Smart Life App 账号后，
运行 `python -m tinytuya wizard` 即可导出每个设备的 id、ip、local_key 和 version。
喂食器的「手动喂食」数据点（DP）各厂家不同，常见是 3 或 101；
用 `python -m tinytuya scan` + 设备 status() 对照 App 里的操作确认。
"""
from __future__ import annotations

import math
import threading
from collections import Counter
from collections.abc import Mapping
from contextlib import contextmanager
from weakref import WeakValueDictionary

from .base import DeviceError, Feeder, Switch

try:  # 可选依赖
    import tinytuya  # type: ignore
except Exception:  # noqa: BLE001
    tinytuya = None


_locks: WeakValueDictionary[str, threading.Lock] = WeakValueDictionary()
_registry_lock = threading.Lock()
_READ_REASONS = {
    "900": "decode", "901": "connect", "902": "timeout", "904": "decode",
    "905": "offline", "914": "session",
}


class TuyaReadError(DeviceError):
    """状态读取失败。reason 仅用于脱敏诊断，保留原来的界面提示。"""

    def __init__(self, message: str, reason: str):
        super().__init__(message)
        self.reason = reason


@contextmanager
def _connection(cfg: dict, *, feeder: bool = False):
    """同一排插的各路、只读探测和写后回读共用一把锁，配置热更新也不例外。"""
    if tinytuya is None:
        raise DeviceError("未安装 tinytuya：pip install tinytuya")
    try:
        timeout = float(cfg.get("timeout_s", 5))
        if not math.isfinite(timeout) or timeout <= 0:
            raise DeviceError("涂鸦连接超时须为正数")
        if not cfg.get("device_id") or not cfg.get("local_key") or cfg.get("ip") in (None, "", "Auto", "0.0.0.0"):
            raise DeviceError("请填写涂鸦设备 ID、固定 IP 和本地密钥")
        with _registry_lock:
            lock = _locks.setdefault(cfg["device_id"], threading.Lock())
        if not lock.acquire(timeout=timeout):
            raise DeviceError("涂鸦设备正忙，请稍后再试")
        d = None
        try:
            cls = tinytuya.Device if feeder else tinytuya.OutletDevice
            d = cls(cfg["device_id"], cfg["ip"], cfg["local_key"])
            d.set_socketTimeout(timeout)
            # 连接次数为 1，重发次数为 0。直接把连接次数设为 0 会导致无法建连。
            d.set_socketRetryLimit(1)
            if hasattr(d, "set_sendRetryLimit"):
                d.set_sendRetryLimit(0)
            elif feeder:
                raise DeviceError("请升级 tinytuya 至 1.21.2 或更新版本，以避免重复投喂")
            d.set_socketPersistent(False)
            version = float(cfg.get("version", 3.3))
            if version == 3.2:
                # 3.2 未指定 DP 时，SDK 每次初始化都会分九批探测，离线时会阻塞控制循环。
                requested = cfg.get("requested_dps") or [cfg.get("dp", 3 if feeder else 1)]
                d.set_dpsUsed({"1": None, **{str(dp): None for dp in requested}})
            d.set_version(version)
            yield d
        finally:
            # SDK 正常情况下会关闭短连接。发生异常时也要先释放会话，再允许下一次访问。
            try:
                if d is not None:
                    d.close()
            finally:
                lock.release()
    except DeviceError:
        raise
    except Exception:
        # TinyTuya 异常及错误回包可能带明文密钥、请求数据，不能透传给 API 或日志。
        raise DeviceError("涂鸦通信失败，请核对网络、协议版本和本地密钥") from None


def _check(res, *, reading: bool = False) -> dict:
    if not isinstance(res, dict) or "Error" in res or "Err" in res:
        message = "涂鸦设备未确认请求，请检查连接和配网信息"
        if reading:
            # 只识别 TinyTuya 的数字错误码，不记录原始错误或请求内容。
            code = res.get("Err") if isinstance(res, dict) else None
            if type(code) is int and 900 <= code < 1000:
                code = str(code)
            reason = _READ_REASONS.get(code, "reply") if type(code) is str else "reply"
            raise TuyaReadError(message, "no_data" if res is None else reason)
        raise DeviceError(message)
    return res


def _read_dps(device) -> dict:
    dps = _check(device.status(), reading=True).get("dps")
    if not isinstance(dps, dict) or not dps:
        raise TuyaReadError("涂鸦设备未返回数据点", "no_data")
    return {str(k): v for k, v in dps.items()}


def probe(cfg: dict) -> dict:
    """只读取一次状态，返回原始数据点，不发送任何控制指令。"""
    if "dp" not in cfg and "requested_dps" not in cfg:
        cfg = dict(cfg, requested_dps=[*range(1, 7), 17, 18, 19, 20, *range(101, 107)])
    with _connection(cfg) as device:
        return _read_dps(device)


class TuyaSwitch(Switch):
    driver = "tuya"

    def __init__(self, name: str, cfg: dict):
        super().__init__(name, cfg)
        self.dp = int(cfg.get("dp", 1))
        self.power_dp = str(cfg.get("power_dp") or "")
        self.energy_dp = str(cfg.get("energy_dp") or "")
        self.total = cfg.get("power_scope") == "total"

    def set(self, on: bool) -> None:
        self.set_and_read(on)

    def set_and_read(self, on: bool) -> dict:
        """写入一次，仅返回随后独立查询并确认目标开关的读数。"""
        if not isinstance(on, bool):
            raise DeviceError("涂鸦开关目标必须为布尔值")
        with _connection(self.cfg) as device:
            ack = device.set_status(on, switch=self.dp)
            if ack is not None:
                _check(ack)
            raw = _read_dps(device)
            if raw.get(str(self.dp)) is not on:
                raise DeviceError(f"涂鸦开关 DP {self.dp} 回读与目标不符")
            return raw

    def get(self) -> bool | None:
        value = probe(self.cfg).get(str(self.dp))
        return value if isinstance(value, bool) else None


def _meter(raw, scale) -> float | None:
    if type(raw) not in (float, int):
        return None
    try:
        scale = float(scale)
        value = raw * scale
    except (TypeError, ValueError, OverflowError):
        return None
    return value if scale > 0 and math.isfinite(value) and value >= 0 else None


def poll_switches(switches: Mapping[str, Switch]) -> dict[str, dict]:
    """每台设备读一次。共用的计量 DP 只在明确标为整排总量的那一路展示。"""
    groups: dict[str, dict[str, TuyaSwitch]] = {}
    for name, switch in switches.items():
        if isinstance(switch, TuyaSwitch):
            groups.setdefault(switch.cfg.get("device_id", ""), {})[name] = switch
    result: dict[str, dict] = {}
    for group in groups.values():
        cfg = next(iter(group.values())).cfg
        try:
            if any(s.cfg.get("ip") != cfg.get("ip") or s.cfg.get("local_key") != cfg.get("local_key")
                   or str(s.cfg.get("version", 3.3)) != str(cfg.get("version", 3.3)) for s in group.values()):
                raise DeviceError("同一涂鸦设备的连接配置不一致")
            requested = {dp for s in group.values() for dp in (str(s.dp), s.power_dp, s.energy_dp) if dp}
            dps = probe(dict(cfg, requested_dps=sorted(requested)))
        except DeviceError as exc:
            for name in group:
                result[name] = {"state": None, "power_w": None, "energy_kwh": None, "error": str(exc)}
            continue
        counts = Counter(dp for s in group.values() for dp in (s.power_dp, s.energy_dp) if dp)
        total_count = sum(s.total for s in group.values())
        for name, switch in group.items():
            value = dps.get(str(switch.dp))
            state = value if isinstance(value, bool) else None
            power = energy = None
            if (total_count == 1 if switch.total else counts[switch.power_dp] == 1):
                power = _meter(dps.get(switch.power_dp), switch.cfg.get("power_scale", 1))
            if (total_count == 1 if switch.total else counts[switch.energy_dp] == 1):
                energy = _meter(dps.get(switch.energy_dp), switch.cfg.get("energy_scale", 1))
            result[name] = {
                "state": state, "power_w": power, "energy_kwh": energy,
                "error": None if state is not None else f"开关 DP {switch.dp} 缺失或不是布尔值",
            }
    return result


class TuyaFeeder(Feeder):
    driver = "tuya_feeder"

    def __init__(self, name: str, cfg: dict):
        super().__init__(name, cfg)
        self.dp = int(cfg.get("dp", 3))
        self.value_mode = cfg.get("value_mode", "units")  # units: 写入份数；trigger: 写 True 一次喂一份

    def feed(self, units: int) -> None:
        if type(units) is not int or units < 1 or self.value_mode not in ("trigger", "units"):
            raise DeviceError("投喂份数或投喂模式无效")
        with _connection(self.cfg, feeder=True) as device:
            trigger = self.value_mode == "trigger"
            for _ in range(units if trigger else 1):
                try:
                    _check(device.set_value(self.dp, True if trigger else units))
                except Exception:
                    raise DeviceError("投喂结果不确定，已停止发送。请查看现场，勿直接补喂") from None
