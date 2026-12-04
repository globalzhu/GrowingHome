"""把当天计划翻译成「此刻每个设备应该处于什么状态」。纯逻辑、无 IO。"""
from __future__ import annotations

from datetime import datetime, time as dtime


def parse_hm(s: str) -> dtime:
    h, m = str(s).strip().split(":")[:2]
    h, m = int(h), int(m)
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise ValueError(f"无效时间: {s}")
    return dtime(h, m)


def minutes(s: str) -> int:
    t = parse_hm(s)
    return t.hour * 60 + t.minute


def fmt_hm(total_min: int) -> str:
    total_min = max(0, min(23 * 60 + 59, int(total_min)))
    return f"{total_min // 60:02d}:{total_min % 60:02d}"


def in_window(now: datetime, start: str, end: str) -> bool:
    n = now.hour * 60 + now.minute
    a, b = minutes(start), minutes(end)
    if a <= b:
        return a <= n < b
    return n >= a or n < b  # 跨午夜


def plan_targets(plan: dict, now: datetime) -> dict:
    lights = plan["lights"]
    day = in_window(now, lights["basking_on"], lights["basking_off"])
    return {
        "is_day": day,
        "basking_lamp": day,
        "uvb_lamp": in_window(now, lights["uvb_on"], lights["uvb_off"]),
        "water_target": float(plan["water_temp_day"] if day else plan["water_temp_night"]),
    }


def heater_decision(current_on: bool | None, temp: float | None, target: float, on_below: float,
                    off_above: float, last_switch_ts: float, now_ts: float, min_interval_s: float) -> bool:
    """滞回控制：低于 target-on_below 开，高于 target+off_above 关，中间保持；两次切换有最短间隔。"""
    if temp is None:
        return bool(current_on)
    want = bool(current_on)
    if temp < target - on_below:
        want = True
    elif temp > target + off_above:
        want = False
    if current_on is None:
        return want
    if want != current_on and (now_ts - last_switch_ts) < min_interval_s:
        return current_on
    return want


def slot_key(date_str: str, feeding: dict) -> str:
    return f"{date_str}@{feeding['time']}"


def due_feedings(plan: dict, now: datetime, done: set[str], grace_min: int = 60) -> tuple[list[dict], list[dict]]:
    """返回 (到点该喂的, 已错过的)。超过 grace_min 还没喂的算错过，不补喂。"""
    due, missed = [], []
    n = now.hour * 60 + now.minute
    for f in plan.get("feedings", []):
        key = slot_key(plan["date"], f)
        if key in done:
            continue
        t = minutes(f["time"])
        if t <= n < t + grace_min:
            due.append(f)
        elif n >= t + grace_min:
            missed.append(f)
    return due, missed
