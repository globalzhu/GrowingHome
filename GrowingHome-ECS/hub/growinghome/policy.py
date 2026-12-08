"""AI 计划的边界校验：任何来源的计划（大模型、手动、默认）都要过这里。

validate_plan 从物种默认计划出发，逐字段接受大模型的值；超出物种边界的字段会被裁剪，
并在 adjustments 里留下「原值 → 新值（原因）」，App 里能看到。
"""
from __future__ import annotations

from datetime import date as ddate
from typing import Any

from .scheduler import fmt_hm, minutes
from .species import water_band

PRIORITIES = ("low", "medium", "high")


def default_plan(profile: dict, stage: str, date_str: str, cfg: dict | None = None) -> dict:
    cfg = cfg or {}
    band = water_band(profile, stage)
    setback = float(cfg.get("control", {}).get("night_setback_c", 1.0))
    hours = profile["photoperiod_h"].get("default", 12)
    on = 8 * 60
    off = on + int(hours * 60)
    fcfg = profile["feeding"].get(stage, profile["feeding"]["adult"])
    day_idx = ddate.fromisoformat(date_str).toordinal()
    feed_today = day_idx % max(1, int(fcfg["every_n_days"])) == 0
    feedings = []
    if feed_today:
        units = max(1, int(fcfg["max_units"]) - 1)
        feedings.append({"time": fmt_hm(on + 150), "food": "pellet", "units": units, "note": "晒背 2.5 小时后喂"})
    weekly = profile.get("water_change", {}).get("weekly_percent", 30)
    is_sunday = ddate.fromisoformat(date_str).weekday() == 6
    return {
        "date": date_str,
        "lights": {
            "basking_on": fmt_hm(on),
            "basking_off": fmt_hm(off),
            "uvb_on": fmt_hm(on + 30),
            "uvb_off": fmt_hm(off - 30),
        },
        "water_temp_day": band["target"],
        "water_temp_night": max(profile["water_temp"]["night_min"], round(band["target"] - setback, 1)),
        "feedings": feedings,
        "filter_pause_min": 15,
        "water_change": {
            "recommended": is_sunday,
            "percent": weekly if is_sunday else 0,
            "reason": "每周例行换水" if is_sunday else "",
        },
        "human_tasks": [],
        "summary": "物种模板默认计划",
    }


def _num(v: Any) -> float | None:
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _time_ok(s: Any) -> bool:
    try:
        minutes(str(s))
        return True
    except Exception:
        return False


def validate_plan(raw: dict | None, profile: dict, stage: str, date_str: str, cfg: dict | None = None,
                  prev_plan: dict | None = None) -> tuple[dict, list[str], bool]:
    """返回 (校验后的计划, 调整说明列表, 是否属于「大变化」)。"""
    cfg = cfg or {}
    plan = default_plan(profile, stage, date_str, cfg)
    adj: list[str] = []
    raw = raw if isinstance(raw, dict) else {}

    # ---- 光照 ----
    pp = profile["photoperiod_h"]
    rl = raw.get("lights") if isinstance(raw.get("lights"), dict) else {}
    lights = dict(plan["lights"])
    for k in ("basking_on", "basking_off", "uvb_on", "uvb_off"):
        if k in rl:
            if _time_ok(rl[k]):
                lights[k] = fmt_hm(minutes(rl[k]))
            else:
                adj.append(f"光照时间 {k}={rl[k]!r} 格式无效，已用默认值")
    on, off = minutes(lights["basking_on"]), minutes(lights["basking_off"])
    on2 = int(_clamp(on, 5 * 60, 11 * 60))
    if on2 != on:
        adj.append(f"开灯时间 {fmt_hm(on)} → {fmt_hm(on2)}（限定在 05:00–11:00）")
        on = on2
    dur = off - on
    lo_d, hi_d = int(pp["min"] * 60), int(pp["max"] * 60)
    if dur < lo_d or dur > hi_d:
        new_dur = int(_clamp(dur, lo_d, hi_d))
        adj.append(f"光照时长 {dur / 60:.1f} h → {new_dur / 60:.1f} h（物种范围 {pp['min']}–{pp['max']} h）")
        off = on + new_dur
    if off > 23 * 60:
        adj.append(f"关灯时间 {fmt_hm(off)} → 23:00")
        off = 23 * 60
    lights["basking_on"], lights["basking_off"] = fmt_hm(on), fmt_hm(off)

    u_on, u_off = minutes(lights["uvb_on"]), minutes(lights["uvb_off"])
    u_on2, u_off2 = int(_clamp(u_on, on, off)), int(_clamp(u_off, on, off))
    if u_off2 <= u_on2:
        u_on2, u_off2 = on, off
    max_uvb = int(profile.get("uvb_hours_max", 12) * 60)
    if u_off2 - u_on2 > max_uvb:
        u_off2 = u_on2 + max_uvb
    if (u_on2, u_off2) != (u_on, u_off):
        adj.append(f"UVB {fmt_hm(u_on)}–{fmt_hm(u_off)} → {fmt_hm(u_on2)}–{fmt_hm(u_off2)}（必须在晒灯开启时段内）")
    lights["uvb_on"], lights["uvb_off"] = fmt_hm(u_on2), fmt_hm(u_off2)
    plan["lights"] = lights

    # ---- 水温 ----
    band = water_band(profile, stage)
    day = _num(raw.get("water_temp_day"))
    if day is not None:
        d2 = round(_clamp(day, band["min"], band["max"]), 1)
        if d2 != round(day, 1):
            adj.append(f"白天水温 {day} ℃ → {d2} ℃（{stage} 范围 {band['min']}–{band['max']} ℃）")
        plan["water_temp_day"] = d2
    night = _num(raw.get("water_temp_night"))
    if night is not None:
        lo_n = max(profile["water_temp"]["night_min"], plan["water_temp_day"] - 3)
        n2 = round(_clamp(night, lo_n, plan["water_temp_day"]), 1)
        if n2 != round(night, 1):
            adj.append(f"夜间水温 {night} ℃ → {n2} ℃（不低于 {lo_n:.1f} ℃、不高于白天）")
        plan["water_temp_night"] = n2
    else:
        plan["water_temp_night"] = min(plan["water_temp_night"], plan["water_temp_day"])

    # ---- 喂食 ----
    f = profile["feeding"]
    fstage = f.get(stage, f["adult"])
    max_units, max_feeds = int(fstage["max_units"]), int(f["max_feeds_per_day"])
    min_gap = int(f["min_interval_h"] * 60)
    foods = f.get("foods", ["pellet"])
    if "feedings" in raw and isinstance(raw["feedings"], list):
        fe_lo, fe_hi = on + 60, off - 120
        cleaned = []
        for item in raw["feedings"]:
            if not isinstance(item, dict) or not _time_ok(item.get("time")):
                adj.append(f"喂食项 {item!r} 无效，已丢弃")
                continue
            t = minutes(item["time"])
            t2 = int(_clamp(t, fe_lo, fe_hi))
            if t2 != t:
                adj.append(f"喂食时间 {fmt_hm(t)} → {fmt_hm(t2)}（开灯 1 小时后、关灯 2 小时前）")
            u = _num(item.get("units"))
            u = int(round(u)) if u is not None else 1
            u2 = int(_clamp(u, 1, max_units))
            if u2 != u:
                adj.append(f"喂食份量 {u} → {u2}（单次上限 {max_units} 份）")
            food = item.get("food") if item.get("food") in foods else "pellet"
            if item.get("food") not in (None, food):
                adj.append(f"食物 {item.get('food')!r} 不在允许列表 {foods}，改为 pellet")
            cleaned.append({"time": fmt_hm(t2), "food": food, "units": u2, "note": str(item.get("note", ""))[:80]})
        cleaned.sort(key=lambda x: minutes(x["time"]))
        kept: list[dict] = []
        for c in cleaned:
            if kept and minutes(c["time"]) - minutes(kept[-1]["time"]) < min_gap:
                adj.append(f"喂食 {c['time']} 距上一次不足 {f['min_interval_h']} 小时，已删除")
                continue
            kept.append(c)
        if len(kept) > max_feeds:
            adj.append(f"喂食 {len(kept)} 次 → {max_feeds} 次（每日上限）")
            kept = kept[:max_feeds]
        budget = max_units * max(1, int(fstage.get("feeds_per_day", 1)))
        total = sum(k["units"] for k in kept)
        if total > budget:
            adj.append(f"当天总份量 {total} → {budget}（物种日上限）")
            for k in reversed(kept):
                cut = min(k["units"] - 1, total - budget)
                k["units"] -= cut
                total -= cut
            kept = [k for k in kept if k["units"] >= 1]
        plan["feedings"] = kept

    # ---- 其他 ----
    fp = _num(raw.get("filter_pause_min"))
    if fp is not None:
        plan["filter_pause_min"] = int(_clamp(fp, 0, 30))
    wc = raw.get("water_change")
    if isinstance(wc, dict):
        pct = _num(wc.get("percent")) or 0
        rec = bool(wc.get("recommended"))
        plan["water_change"] = {
            "recommended": rec,
            "percent": int(_clamp(pct, 10, 50)) if rec else 0,
            "reason": str(wc.get("reason", ""))[:200],
        }
    tasks = raw.get("human_tasks")
    if isinstance(tasks, list):
        out = []
        for t in tasks[:8]:
            if isinstance(t, dict) and t.get("title"):
                pr = t.get("priority") if t.get("priority") in PRIORITIES else "medium"
                out.append({"title": str(t["title"])[:60], "priority": pr})
            elif isinstance(t, str):
                out.append({"title": t[:60], "priority": "medium"})
        plan["human_tasks"] = out
    if raw.get("summary"):
        plan["summary"] = str(raw["summary"])[:600]
    if isinstance(raw.get("observations"), str):
        plan["observations"] = raw["observations"][:600]

    return plan, adj, is_big_change(plan, prev_plan)


def is_big_change(plan: dict, prev: dict | None) -> bool:
    if not prev:
        return False
    if abs(plan["water_temp_day"] - prev.get("water_temp_day", plan["water_temp_day"])) > 1.0:
        return True

    def dur(p: dict) -> int:
        return minutes(p["lights"]["basking_off"]) - minutes(p["lights"]["basking_on"])

    try:
        if abs(dur(plan) - dur(prev)) > 60:
            return True
    except Exception:
        return True
    units = sum(f["units"] for f in plan.get("feedings", []))
    prev_units = sum(f.get("units", 0) for f in prev.get("feedings", []))
    if prev_units and units and abs(units - prev_units) / prev_units > 0.5:  # 隔天喂的「停喂日」不算大变化
        return True
    return False


def needs_approval(mode: str, big_change: bool) -> bool:
    if mode == "auto":
        return False
    if mode == "manual":
        return True
    return big_change
