"""App 管理的涂鸦映射保存在本机，手填 YAML 设备独立保留。"""
from __future__ import annotations

import ipaddress
import json
import math
import os
import re
import tempfile
import threading
from pathlib import Path

from .devices import LABELS, build_devices, tuya

ROLES = ("heater", "basking_lamp", "uvb_lamp", "filter", "fan", "feeder")
VERSIONS = ("3.1", "3.2", "3.3", "3.4", "3.5")
NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def connection(data):
    ip = str(data.get("ip", ""))
    ident = data.get("device_id")
    version = str(data.get("version", ""))
    try:
        address = ipaddress.IPv4Address(ip)
    except ValueError:
        raise ValueError("请填写排插或喂食器的 IPv4 地址") from None
    if not any(address in n for n in NETWORKS):
        raise ValueError("只允许连接家庭局域网的私有 IPv4 地址")
    if not isinstance(ident, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{4,64}", ident) or version not in VERSIONS:
        raise ValueError("请核对设备 ID 和协议版本")
    return {"device_id": ident, "ip": ip, "version": float(version)}


def scan():
    found = tuya.tinytuya.deviceScan(maxretry=6, poll=False, forcescan=False)
    result = []
    for ip, device in found.items():
        try:
            result.append(connection({"ip": ip, "device_id": device.get("gwId") or device.get("id"),
                                      "version": device.get("version")}))
        except ValueError:
            continue
    return result


def dp_number(value):
    if type(value) is not int or not 1 <= value <= 255:
        raise ValueError("数据点编号应为 1 至 255 的整数")
    return value


def mappings(conn, rows, dps):
    if not isinstance(rows, list) or not 1 <= len(rows) <= len(ROLES):
        raise ValueError("请选择至少一个设备用途")
    selected, used = {}, set()
    for row in rows:
        if not isinstance(row, dict) or row.get("role") not in ROLES:
            raise ValueError("用途无效")
        role = row["role"]
        dp = dp_number(row.get("dp"))
        if role in selected or dp in used:
            raise ValueError("用途或数据点编号重复")
        used.add(dp)
        cfg = {**conn, "dp": dp, "driver": "tuya"}
        if role == "feeder":
            mode = row.get("value_mode")
            if len(rows) != 1 or mode not in ("units", "trigger"):
                raise ValueError("喂食器需单独绑定，并选择投喂指令类型")
            if str(dp) in dps and type(dps[str(dp)]) is not (bool if mode == "trigger" else int):
                raise ValueError("投喂指令类型与设备返回值不符")
            cfg.update(driver="tuya_feeder", value_mode=mode)
        else:
            if type(dps.get(str(dp))) is not bool:
                raise ValueError(f"{LABELS[role]} 的 DP {dp} 未返回开关状态")
            for metric in ("power", "energy"):
                field = metric + "_dp"
                if row.get(field) is None:
                    continue
                meter = dp_number(row[field])
                scale = row.get(metric + "_scale", 1)
                if meter in used or type(dps.get(str(meter))) not in (int, float):
                    raise ValueError("计量 DP 须返回数字且不能重复。整排计量仅配置一次")
                if type(scale) not in (float, int) or not 0 < scale <= 10000:
                    raise ValueError("请填写有效的计量倍率")
                used.add(meter)
                cfg[field], cfg[metric + "_scale"] = meter, scale
                cfg["power_scope"] = "total" if row.get("power_scope") == "total" else "channel"
        selected[role] = cfg
    if sum(c.get("power_scope") == "total" for c in selected.values()) > 1:
        raise ValueError("整排总量只能配置一次")
    return selected


class TuyaSetup:
    def __init__(self, hub):
        self.hub = hub
        self.path = hub.data_dir / "tuya.local.json"
        self.base = dict(hub.cfg.get("devices") or {})
        self.saved = {}
        self.lock = threading.Lock()
        if not hub.sim and self.path.exists():
            self.saved = json.loads(self.path.read_text(encoding="utf-8"))
            if self.base.keys() & self.saved.keys():
                raise ValueError("涂鸦本机映射与 YAML 重复，请移除重复的 devices 项")
            hub.cfg["devices"] = {**self.base, **self.saved}

    def summary(self):
        groups = {}
        for role, cfg in self.saved.items():
            group = groups.setdefault(cfg["device_id"], {**connection(cfg), "channels": []})
            fields = ("dp", "value_mode", "power_dp", "power_scale", "energy_dp", "energy_scale", "power_scope")
            group["channels"].append({"role": role, **{k: cfg[k] for k in fields if k in cfg}})
        return {"devices": list(groups.values()), "reserved": list(self.base)}

    def _credentials(self, data):
        conn = connection(data)
        key = data.get("local_key") or next((c["local_key"] for c in self.saved.values()
                                              if c["device_id"] == conn["device_id"]), "")
        if not key:
            # 只按用户选择的 ID 读取向导文件，不把整份家庭设备清单交给浏览器。
            source = self.path.parent / "commissioning" / "devices.json"
            if source.is_file():
                try:
                    records = json.loads(source.read_text(encoding="utf-8"))
                    key = next((r.get("key") for r in records if isinstance(r, dict)
                                and r.get("id") == conn["device_id"]), "")
                except (ValueError, OSError, TypeError):
                    raise ValueError("无法读取本机向导文件，请手动输入 Local Key") from None
        if not isinstance(key, str) or len(key.encode()) != 16:
            raise ValueError("请输入此设备的 16 字节 Local Key")
        return {**conn, "local_key": key}

    def execute(self, action, data):
        if self.hub.sim is not None:
            raise ValueError("模拟模式不会连接真实设备。请先在 Hub 配置中关闭模拟")
        if not self.lock.acquire(blocking=False):
            raise ValueError("正在处理另一项接入操作，请稍后再试")
        try:
            if action == "scan":
                return {"devices": scan()}
            if action == "remove":
                ident = data.get("device_id")
                if not any(c["device_id"] == ident for c in self.saved.values()):
                    raise ValueError("找不到该设备")
                return self._replace(ident, {})
            conn = self._credentials(data)
            dps = tuya.probe(conn)
            if action == "probe":
                return {"dps": {k: v for k, v in dps.items() if k.isdecimal() and
                                type(v) in (int, float, bool) and math.isfinite(v)}}
            if action != "save":
                raise ValueError("未知操作")
            selected = mappings(conn, data.get("channels"), dps)
            return self._replace(conn["device_id"], selected)
        finally:
            self.lock.release()

    def _replace(self, ident, selected):
        hub = self.hub
        others = {role: c for role, c in self.saved.items() if c["device_id"] != ident}
        occupied = (self.base.keys() | others.keys()) & selected.keys()
        if occupied:
            raise ValueError("用途已被其他设备或 YAML 占用：" + "、".join(LABELS[r] for r in occupied))
        for cfg in self.base.values():
            if cfg.get("device_id") == ident:
                raise ValueError("此设备已写入 YAML，请先迁移原配置")
        if selected:
            ip = next(iter(selected.values()))["ip"]
            if any(c.get("ip") == ip for c in (*others.values(), *self.base.values())):
                raise ValueError("此地址已绑定其他设备，请检查 IP")
        saved = {**others, **selected}
        devices = {**self.base, **saved}
        switches, feeder = build_devices({"devices": devices}, bridge=hub.bridge, state=hub.state)
        affected = (self.saved.keys() - others.keys()) | selected.keys()
        with hub.controller.reconfigure(affected):
            with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False, mode="w", encoding="utf-8") as f:
                tmp = Path(f.name)
                try:
                    json.dump(saved, f, ensure_ascii=False)
                    f.flush()
                    os.fsync(f.fileno())
                    os.replace(tmp, self.path)
                finally:
                    tmp.unlink(missing_ok=True)
            self.saved = saved
            hub.cfg["devices"] = devices
            hub.switches, hub.feeder = switches, feeder
        return self.summary()
