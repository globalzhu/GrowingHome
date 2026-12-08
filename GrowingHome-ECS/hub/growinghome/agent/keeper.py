"""AI 饲养管家的各项任务：每日计划、健康巡检、位置识别、喂食复核、对话、告警解释。

这些函数只「建议」：计划要过 policy.validate_plan 才会保存，动作要主人确认才会执行。
"""
from __future__ import annotations

import json
import logging
from datetime import date as ddate, datetime, timedelta

from ..policy import default_plan, needs_approval, validate_plan
from ..species import water_band
from . import prompts
from .llm import LLMError

log = logging.getLogger("gh.keeper")

RISKS = ("normal", "watch", "concern", "urgent")


def _fmt(ts: float, tz) -> str:
    return datetime.fromtimestamp(ts, tz).strftime("%m-%d %H:%M")


def _round(d: dict | None) -> dict | None:
    if not d:
        return None
    return {k: (round(v, 2) if isinstance(v, float) else v) for k, v in d.items()}


def basking_minutes_by_day(hub, days: int = 7) -> dict[str, float]:
    since = hub.clock.ts() - days * 86400
    out: dict[str, float] = {}
    for o in hub.store.observations("position", since):
        v = o["value"]
        if v.get("where") == "basking":
            day = datetime.fromtimestamp(o["ts"], hub.clock.tz).date().isoformat()
            out[day] = out.get(day, 0.0) + float(v.get("interval_min", 15))
    return out


def build_context(hub, date_str: str) -> dict:
    now = hub.clock.ts()
    week = now - 7 * 86400
    store, tz = hub.store, hub.clock.tz
    profile, stage = hub.profile, hub.stage()
    env = {k: _round(store.stats(k, week)) for k in
           ("water_temp_1", "water_temp_2", "air_temp", "air_humidity", "bask_temp", "uv_index", "tds", "turbidity_v")}
    day_env = {k: _round(store.stats(k, now - 86400)) for k in ("water_temp_1", "bask_temp", "air_temp")}
    feedings = [
        {"time": _fmt(f["ts"], tz), "units": f["units"], "food": f["food"], "source": f["source"],
         "eaten_ratio": f["eaten_ratio"], "result": f["result"]}
        for f in store.feedings(week)
    ]
    activity = store.observations("activity", now - 86400)
    act_avg = round(sum(o["value"]["score"] for o in activity) / len(activity), 1) if activity else None
    tds_now = hub.state.readings.get("tds")
    tds_base = store.counter_get("tds_after_water_change") or None
    yesterday = (ddate.fromisoformat(date_str) - timedelta(days=1)).isoformat()
    prev = store.get_plan(yesterday)
    health = store.health_checks(limit=3)
    return {
        "date": date_str,
        "now": hub.clock.now().strftime("%Y-%m-%d %H:%M"),
        "species": {"id": profile["id"], "name": profile["name"], "stage": stage,
                    "water_band": water_band(profile, stage), "bask_temp": profile["bask_temp"],
                    "photoperiod_h": profile["photoperiod_h"], "feeding": profile["feeding"],
                    "notes": profile.get("notes", "")},
        "tank": hub.cfg.get("tank"),
        "turtles": [{k: t.get(k) for k in ("name", "sex", "weight_g", "shell_mm")} for t in hub.turtles()],
        "weights_30d": _weight_trend(hub),
        "environment_7d": env,
        "environment_24h": day_env,
        "basking_minutes_by_day": basking_minutes_by_day(hub),
        "activity_24h_avg": act_avg,
        "feeding_7d": feedings,
        "water_quality": {"tds_now": tds_now, "tds_after_last_change": tds_base,
                          "tds_rise": (tds_now - tds_base) if (tds_now and tds_base) else None,
                          "tds_rise_alert": profile.get("water_change", {}).get("tds_rise_alert", 150)},
        "uvb_lamp_hours": round(store.counter_get("uvb_lamp_hours"), 1),
        "recent_alerts": [{"time": _fmt(e["ts"], tz), "level": e["level"], "message": e["message"]}
                          for e in store.events(limit=15, since=now - 3 * 86400, min_level="warning")],
        "recent_health": [{"time": _fmt(h["ts"], tz), "risk": h["risk"], "summary": h["summary"]} for h in health],
        "yesterday_plan": prev["plan"] if prev else None,
        "owner_notes": store.setting_get("owner_notes", ""),
    }


def _weight_trend(hub) -> list[dict]:
    out = []
    for t in hub.turtles():
        ms = hub.store.measurements(t["id"], limit=10)
        out.append({"name": t["name"], "points": [
            {"time": _fmt(m["ts"], hub.clock.tz), "weight_g": m["weight_g"], "shell_mm": m["shell_mm"]} for m in ms]})
    return out


# ------------------------------------------------------------------ 每日计划
def generate_plan(hub, date_str: str, reason: str = "scheduled") -> dict:
    store, profile, stage = hub.store, hub.profile, hub.stage()
    ctx = build_context(hub, date_str)
    ctx["default_plan"] = default_plan(profile, stage, date_str, hub.cfg)
    existing = store.get_plan(date_str)
    prev_row = (existing if existing and existing["status"] == "active" else None) \
        or store.get_plan((ddate.fromisoformat(date_str) - timedelta(days=1)).isoformat()) \
        or store.latest_active_plan(date_str)
    prev = prev_row["plan"] if prev_row else None

    raw, source, err = None, "ai", None
    try:
        raw = hub.provider.complete_json(
            "plan", "smart", prompts.PLAN_SYSTEM,
            "以下是输入数据（JSON）：\n" + json.dumps(ctx, ensure_ascii=False, default=str),
            context=ctx, max_tokens=1800)
        store.counter_set("plan_fail_streak", 0)
    except (LLMError, Exception) as e:  # noqa: BLE001
        err = str(e)
        streak = store.counter_add("plan_fail_streak", 1)
        if prev and streak < 3:
            raw, source = dict(prev, date=date_str), "fallback_yesterday"
        else:
            raw, source = ctx["default_plan"], "default"
        log.warning("plan generation failed (%s), using %s", err, source)

    plan, adj, big = validate_plan(raw, profile, stage, date_str, hub.cfg, prev)
    plan["date"] = date_str
    if source != "ai":
        plan["summary"] = f"大模型暂不可用（{(err or '')[:80]}），已使用{'昨日计划' if source == 'fallback_yesterday' else '物种默认计划'}。"
    status = "pending" if (source == "ai" and needs_approval(hub.approval_mode(), big)) else "active"
    store.save_plan(date_str, plan, status, source, raw=raw, adjustments=adj)
    if status == "pending":
        hub.notify("warning", "plan_pending", f"{date_str} 的饲养计划变化较大，等你在 App 里确认", )
    store.add_event("info", "plan_created", f"{date_str} 计划已生成（{source}，{status}，裁剪 {len(adj)} 处）",
                    {"reason": reason, "adjustments": adj}, ts=hub.clock.ts())
    return store.get_plan(date_str)


# ------------------------------------------------------------------ 视觉任务
def _sim_ctx(hub) -> dict:
    return {"sim_truth": hub.sim.truth()} if hub.sim else {}


def locate_turtle(hub, jpeg: bytes, interval_min: float) -> str:
    res = hub.provider.complete_json("locate", "vision", prompts.LOCATE_SYSTEM, "判断龟的位置。",
                                     images=[jpeg], context=_sim_ctx(hub), max_tokens=100)
    where = res.get("where") if res.get("where") in ("basking", "water", "unknown") else "unknown"
    ts = hub.clock.ts()
    hub.state.turtle_position = {"where": where, "ts": ts, "source": "vision"}
    hub.store.add_observation("position", {"where": where, "interval_min": interval_min,
                                           "confidence": res.get("confidence")}, ts=ts)
    return where


def health_check(hub, reason: str = "scheduled") -> dict | None:
    jpeg = hub.camera.grab_jpeg() if hub.camera else None
    if not jpeg:
        hub.store.add_event("warning", "health_no_image", "健康巡检取不到画面，请检查摄像头", ts=hub.clock.ts())
        return None
    today = hub.clock.today()
    ctx = {"species": hub.profile["name"], "stage": hub.stage(), "reason": reason,
           "basking_minutes_today": basking_minutes_by_day(hub, 1).get(today, 0),
           "recent_feedings": [{"eaten_ratio": f["eaten_ratio"], "result": f["result"]}
                               for f in hub.store.feedings(hub.clock.ts() - 3 * 86400)][:5]}
    ctx.update(_sim_ctx(hub))
    res = hub.provider.complete_json("health", "vision", prompts.HEALTH_SYSTEM,
                                     "行为数据：" + json.dumps(ctx, ensure_ascii=False, default=str),
                                     images=[jpeg], context=ctx, max_tokens=900)
    risk = res.get("risk_level") if res.get("risk_level") in RISKS else "watch"
    vet = bool(res.get("vet_recommended"))
    if vet and RISKS.index(risk) < RISKS.index("concern"):
        risk = "concern"
    ts = hub.clock.ts()
    path = hub.snapshots.save(jpeg, ts, "health")
    summary = str(res.get("summary", ""))[:300]
    hub.store.add_health_check(ts, risk, summary, res, path)
    if risk in ("concern", "urgent"):
        msg = summary + ("。建议尽快带去看爬宠兽医。" if vet else "")
        hub.notify("critical" if risk == "urgent" else "warning", "health_" + risk, "健康巡检：" + msg)
    return {"risk": risk, "summary": summary, "result": res}


def review_feeding(hub, feeding_id: int, units: int, before: bytes | None) -> dict | None:
    after = hub.camera.grab_jpeg() if hub.camera else None
    if not after:
        return None
    images = [before, after] if before else [after]
    ctx = {"units": units, **_sim_ctx(hub)}
    res = hub.provider.complete_json("feeding_review", "vision", prompts.FEEDING_SYSTEM,
                                     f"投喂了 {units} 份。", images=images, context=ctx, max_tokens=200)
    try:
        ratio = max(0.0, min(1.0, float(res.get("eaten_ratio"))))
    except (TypeError, ValueError):
        ratio = None
    hub.store.update_feeding_result(feeding_id, str(res.get("summary", ""))[:200], ratio)
    if ratio is not None and ratio < 0.5:
        hub.notify("info", "feeding_leftover", f"这顿大约只吃了 {ratio:.0%}，记得捞出残饵")
    return res


# ------------------------------------------------------------------ 对话与解释
ALLOWED_ACTION_DEVICES = ("heater", "basking_lamp", "uvb_lamp", "filter", "fan")


def chat(hub, message: str) -> dict:
    ctx = {"status": hub.status(), "plan": hub.active_plan(hub.clock.today()), "question": message,
           "species": hub.profile["name"], "turtles": hub.turtles()}
    try:
        res = hub.provider.complete_json("chat", "fast", prompts.CHAT_SYSTEM,
                                         json.dumps(ctx, ensure_ascii=False, default=str),
                                         context=ctx, max_tokens=900)
    except Exception as e:  # noqa: BLE001
        return {"reply": f"龟管家暂时连不上大模型：{e}", "actions": []}
    actions = []
    for a in res.get("actions") or []:
        if not isinstance(a, dict):
            continue
        if (a.get("type") == "set_device" and a.get("device") in ALLOWED_ACTION_DEVICES
                and isinstance(a.get("state"), bool)):
            actions.append({"type": "set_device", "device": a["device"], "state": a["state"],
                            "minutes": int(min(240, max(5, int(a.get("minutes") or 30)))),
                            "reason": str(a.get("reason", ""))[:120]})
        elif a.get("type") == "feed":
            actions.append({"type": "feed", "units": int(max(1, int(a.get("units") or 1))),
                            "reason": str(a.get("reason", ""))[:120]})
        elif a.get("type") == "regenerate_plan":
            actions.append({"type": "regenerate_plan", "reason": str(a.get("reason", ""))[:120]})
    return {"reply": str(res.get("reply", ""))[:2000], "actions": actions[:3]}


def explain_alert(hub, alert: dict) -> dict | None:
    now = hub.clock.ts()
    ctx = {"alert": alert,
           "series_1h": {k: [round(p["v"], 2) for p in hub.store.series(k, now - 3600, now, 300)]
                         for k in ("water_temp_1", "bask_temp", "air_temp")},
           "devices": hub.state.snapshot()["devices"]}
    try:
        res = hub.provider.complete_json("explain", "fast", prompts.EXPLAIN_SYSTEM,
                                         json.dumps(ctx, ensure_ascii=False, default=str),
                                         context=ctx, max_tokens=500)
    except Exception:  # noqa: BLE001
        return None
    hub.store.add_event("info", "explain_" + alert["code"], str(res.get("summary", ""))[:300],
                        {"steps": res.get("steps", [])}, ts=now)
    return res
