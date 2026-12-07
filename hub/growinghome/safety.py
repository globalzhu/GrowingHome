"""安全规则引擎（S1–S9）。

纯逻辑、无 IO：输入最新读数，输出「强制开 / 强制关」和告警。
控制循环每次都先跑这里，安全规则的结果永远覆盖 AI 计划。
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta

LEVEL_ORDER = {"info": 0, "warning": 1, "critical": 2}


@dataclass
class Alert:
    code: str
    level: str
    message: str

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class Snapshot:
    readings: dict
    node_online: bool
    now: datetime


@dataclass
class SafetyResult:
    force_off: set = field(default_factory=set)
    force_on: set = field(default_factory=set)
    heater_mode: str = "normal"  # normal | thermostat | off
    safe_mode: bool = False
    feeding_blocked: bool = False
    water_temp: float | None = None
    alerts: list[Alert] = field(default_factory=list)


def valid_temp(v) -> bool:
    """DS18B20 出错时常见 85.0（上电默认值）和 -127（断线）。"""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and -5.0 < v < 50.0 and abs(v - 85.0) > 1e-6


class SafetyEngine:
    def __init__(self, profile: dict, control_cfg: dict):
        self.profile = profile
        self.cfg = control_cfg
        self.bask_cooldown_until: datetime | None = None

    def evaluate(self, snap: Snapshot) -> SafetyResult:
        r = snap.readings
        p = self.profile
        res = SafetyResult()
        add = res.alerts.append

        # S4、S5 由 LiveState 保留，离线时仍须覆盖恒温器模式和手动开关。
        if r.get("level_low") is True:
            res.force_off.update({"heater", "filter", "pump_drain"})
            add(Alert("S4_level_low", "critical", "水位过低，已要求关闭加热和过滤。请确认实际断电并检查水位"))
        if r.get("level_high") is True:
            res.force_off.add("pump_fill")
            add(Alert("S4_level_high", "warning", "水位过高：已停止补水"))
        if r.get("leak") is True:
            res.force_off.update({"filter", "pump_drain", "pump_fill"})
            res.feeding_blocked = True
            add(Alert("S5_leak", "critical", "检测到漏水，已要求关闭过滤器和所有水泵。请立刻检查供电、缸体和管路"))

        # S9 节点离线 → 安全模式
        if not snap.node_online:
            res.safe_mode = True
            res.heater_mode = "thermostat"
            res.feeding_blocked = True
            heat = "低水位保护仍生效，加热保持关闭" if "heater" in res.force_off else "加热交给加热棒自带温控"
            add(Alert("S9_node_offline", "warning", f"传感器节点离线，已进入安全模式，{heat}，暂停自动喂食"))
            return self._finish(res)

        # S3 水温探头校验
        raw = [r.get("water_temp_1"), r.get("water_temp_2")]
        temps = [t for t in raw if valid_temp(t)]
        present_invalid = [t for t in raw if t is not None and not valid_temp(t)]
        max_diff = float(self.cfg.get("probe_max_diff_c", 1.5))
        if not temps:
            res.heater_mode = "thermostat"
            add(Alert("S3_probe_invalid", "warning", "没有有效的水温读数，加热已切到恒温器模式（由加热棒自带温控决定）"))
        else:
            if present_invalid:
                add(Alert("S3_probe_fault", "warning", f"有一个水温探头读数异常（{present_invalid[0]}），请检查接线"))
            if len(temps) == 2 and abs(temps[0] - temps[1]) > max_diff:
                res.heater_mode = "thermostat"
                add(Alert("S3_probe_mismatch", "warning",
                          f"两个水温探头相差 {abs(temps[0] - temps[1]):.1f} ℃，加热已切到恒温器模式"))
                res.water_temp = max(temps)
            else:
                res.water_temp = sum(temps) / len(temps)

        wt = p["water_temp"]
        if temps:
            # S1 水温过高
            if max(temps) >= wt["hard_max"]:
                res.force_off.add("heater")
                add(Alert("S1_water_too_hot", "critical",
                          f"水温 {max(temps):.1f} ℃ 已达到上限 {wt['hard_max']} ℃，已关闭加热"))
            # S2 水温过低
            elif min(temps) <= wt["hard_min"]:
                res.force_on.add("heater")
                add(Alert("S2_water_too_cold", "critical",
                          f"水温 {min(temps):.1f} ℃ 低于下限 {wt['hard_min']} ℃，加热棒可能故障，请检查"))

        # S6 晒点过热（冷却 20 分钟）
        bask = r.get("bask_temp")
        bmax = p["bask_temp"]["max"]
        if isinstance(bask, (int, float)) and bask > bmax + 3:
            self.bask_cooldown_until = snap.now + timedelta(minutes=20)
            add(Alert("S6_bask_overheat", "warning", f"晒点 {bask:.1f} ℃ 超过上限 {bmax} ℃ 3 度以上，晒灯冷却 20 分钟"))
        elif self.bask_cooldown_until and snap.now < self.bask_cooldown_until:
            add(Alert("S6_bask_overheat", "warning",
                      f"晒灯冷却中（到 {self.bask_cooldown_until.strftime('%H:%M')}）。经常出现说明灯太近或功率太大"))
        if self.bask_cooldown_until and snap.now < self.bask_cooldown_until:
            res.force_off.add("basking_lamp")

        # S7 气温过高
        air = r.get("air_temp")
        amax = p.get("air_temp", {}).get("max", 30)
        if isinstance(air, (int, float)) and air > amax + 3:
            res.force_off.add("basking_lamp")
            res.force_on.add("fan")
            add(Alert("S7_air_too_hot", "warning", f"缸内气温 {air:.1f} ℃ 过高，已关晒灯、开风扇"))

        # S8 湿度过高
        hum = r.get("air_humidity")
        if isinstance(hum, (int, float)) and hum > 90:
            res.force_on.add("fan")
            add(Alert("S8_humidity_high", "info", f"湿度 {hum:.0f}% 偏高，已开风扇"))

        return self._finish(res)

    @staticmethod
    def _finish(res: SafetyResult) -> SafetyResult:
        res.force_on -= res.force_off  # 关闭永远优先
        if "heater" in res.force_off:
            res.heater_mode = "off"
        return res


def check_feeding(units: int, now_ts: float, today_feedings: list[dict], profile: dict, stage: str) -> tuple[bool, str]:
    """S10：喂食闸门。today_feedings = 当天已喂记录（含 ts、units）。"""
    f = profile["feeding"]
    max_units = f.get(stage, f["adult"])["max_units"]
    if units < 1:
        return False, "份量必须至少 1 份"
    if units > max_units:
        return False, f"单次 {units} 份超过上限 {max_units} 份"
    if len(today_feedings) >= f["max_feeds_per_day"]:
        return False, f"今天已经喂了 {len(today_feedings)} 次，达到上限"
    if today_feedings:
        last = max(x["ts"] for x in today_feedings)
        gap_h = (now_ts - last) / 3600
        if gap_h < f["min_interval_h"]:
            return False, f"距上次喂食只有 {gap_h:.1f} 小时，至少间隔 {f['min_interval_h']} 小时"
    return True, "ok"
