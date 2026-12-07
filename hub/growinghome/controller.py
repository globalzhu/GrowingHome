"""控制循环：计划 → 期望状态 → 安全规则覆盖 → 下发到设备。每 interval_s 秒运行一次。"""
from __future__ import annotations

import logging
import threading
from contextlib import contextmanager

from .devices import poll_switches
from .safety import Alert, SafetyEngine, Snapshot, check_feeding
from .scheduler import due_feedings, heater_decision, plan_targets, slot_key

log = logging.getLogger("gh.control")

REFRESH_S = 300  # 即使状态没变，也每 5 分钟重发一次，纠正被人手动改过的插座


class Controller:
    def __init__(self, hub):
        self.hub = hub
        c = hub.cfg["control"]
        self.c = c
        self.safety = SafetyEngine(hub.profile, c)
        self.manual: dict[str, tuple[bool, float]] = {}  # name -> (state, until_ts)
        self.filter_pause_until = 0.0
        self.last_switch: dict[str, float] = {}
        self.last_sent: dict[str, float] = {}
        self.failures: dict[str, int] = {}
        self.last_tick = None
        self.last_result = None
        self._lock = threading.RLock()

    def reload_profile(self) -> None:
        self.safety = SafetyEngine(self.hub.profile, self.c)

    @contextmanager
    def reconfigure(self, affected):
        with self._lock:
            yield
            self.hub.state.forget_devices(affected)
            for name in affected:
                for cache in (self.manual, self.last_sent, self.last_switch, self.failures):
                    cache.pop(name, None)

    # ---------------------------------------------------------------- tick
    def tick(self) -> dict:
        with self._lock:
            return self._tick()

    def _tick(self) -> dict:
        hub = self.hub
        now = hub.clock.ts()
        now_dt = hub.clock.now()
        dt = 0.0 if self.last_tick is None else max(0.0, now - self.last_tick)
        self.last_tick = now

        if hub.sim is not None:
            hub.on_telemetry("sim", hub.sim.telemetry())

        observed = poll_switches(hub.switches)
        for name, reading in observed.items():
            hub.state.observe_device(name, reading, now)
        if observed:
            now, now_dt = hub.clock.ts(), hub.clock.now()
        readings = hub.state.fresh_readings(self.c["node_offline_s"], now)
        snap = Snapshot(readings=readings, node_online=hub.state.node_online(now), now=now_dt)
        res = self.safety.evaluate(snap)
        if "level_low" not in hub.state.readings:
            waiting = {"heater", "filter"}.intersection(hub.tuya.saved)
            if waiting:
                res.force_off.update(waiting)
                res.force_on.difference_update(waiting)
                if "heater" in waiting:
                    res.heater_mode = "off"
                res.alerts.append(Alert("S4_wait_level", "warning", "等待首次有效水位读数，已绑定的加热或过滤插孔暂停供电"))
        self.last_result = res
        self._sync_alerts(res.alerts)

        plan = hub.active_plan(now_dt.date().isoformat())
        targets = plan_targets(plan, now_dt)
        desired: dict[str, bool] = {
            "basking_lamp": targets["basking_lamp"],
            "uvb_lamp": targets["uvb_lamp"],
            "filter": now >= self.filter_pause_until,
            "fan": False,
            "pump_drain": False,
            "pump_fill": False,
        }
        reasons = {k: "计划" for k in desired}

        cur_heater = hub.state.devices.get("heater", {}).get("state")
        if res.heater_mode == "thermostat":
            desired["heater"], reasons["heater"] = True, "恒温器模式（由加热棒自带温控）"
        elif res.heater_mode == "off":
            desired["heater"], reasons["heater"] = False, "安全规则"
        else:
            desired["heater"] = heater_decision(
                cur_heater, res.water_temp, targets["water_target"], self.c["heater_on_below"],
                self.c["heater_off_above"], self.last_switch.get("heater", 0.0), now, self.c["min_switch_interval_s"])
            reasons["heater"] = f"目标 {targets['water_target']:.1f} ℃"
        if now < self.filter_pause_until:
            reasons["filter"] = "喂食后暂停"

        for name, (state, until) in list(self.manual.items()):
            if now < until:
                desired[name], reasons[name] = state, "手动"
            else:
                self.manual.pop(name, None)
        for name in res.force_on:
            desired[name], reasons[name] = True, "安全规则"
        for name in res.force_off:
            desired[name], reasons[name] = False, "安全规则"

        for name in sorted(desired, key=lambda n: n not in res.force_off):
            want = desired[name]
            if name in hub.switches:
                if name in observed and observed[name]["error"] and name not in res.force_off:
                    self._failure(name, reasons[name], observed[name]["error"], now)
                    continue
                self._apply(name, want, reasons.get(name, ""), now)

        self._feeding(plan, now_dt, now, res)

        if hub.state.devices.get("uvb_lamp", {}).get("state") and dt:
            hub.store.counter_add("uvb_lamp_hours", dt / 3600)
        hub.state.mode = "safe" if res.safe_mode else ("thermostat" if res.heater_mode == "thermostat" else "normal")
        return {"desired": desired, "heater_mode": res.heater_mode, "water_temp": res.water_temp}

    # ---------------------------------------------------------------- devices
    def _failure(self, name, reason, error, now):
        hub = self.hub
        n = self.failures.get(name, 0) + 1
        self.failures[name] = n
        hub.state.set_device(name, None, reason, error=error[:200])
        if n == 3:
            msg = f"{hub.switches[name].cfg.get('label', name)} 连续 3 次通信失败：{error[:120]}"
            hub.store.add_event("warning", "S11_device_fail", msg, {"device": name}, ts=now)
            hub.notify("warning", f"S11_{name}", msg)

    def _apply(self, name: str, want: bool, reason: str, now: float) -> None:
        hub = self.hub
        cur = hub.state.devices.get(name, {}).get("state")
        if cur == want and (hub.switches[name].driver == "tuya" or now - self.last_sent.get(name, 0) < REFRESH_S):
            self.failures[name] = 0
            hub.state.devices[name]["reason"] = reason
            return
        try:
            hub.switches[name].set(want)
        except Exception as e:  # noqa: BLE001
            self._failure(name, reason, str(e), now)
            return
        self.failures[name] = 0
        self.last_sent[name] = now
        if cur != want:
            self.last_switch[name] = now
            hub.store.log_device(name, want, reason, ts=now)
        hub.state.set_device(name, want, reason)

    def set_manual(self, name: str, state: bool, minutes: float) -> None:
        with self._lock:
            self.manual[name] = (state, self.hub.clock.ts() + minutes * 60)
            self.last_sent.pop(name, None)

    def manual_switch(self, name, state, minutes):
        """把控制、回读与失败后的撤销放在同一轮，避免与热更新交错。"""
        with self._lock:
            if name not in self.hub.switches:
                raise KeyError(name)
            if state == "auto":
                self.clear_manual(name)
            else:
                self.set_manual(name, state, minutes)
            try:
                self._tick()
                device = dict(self.hub.state.devices.get(name, {}))
                if device.get("error") or (state != "auto" and device.get("state") != state):
                    self.clear_manual(name)
                return device
            except Exception:
                self.clear_manual(name)
                raise

    def clear_manual(self, name: str) -> None:
        with self._lock:
            self.manual.pop(name, None)
            self.last_sent.pop(name, None)

    # ---------------------------------------------------------------- alerts
    def _sync_alerts(self, alerts) -> None:
        hub = self.hub
        now = hub.clock.ts()
        current = {a.code: a for a in alerts}
        for code, a in current.items():
            if code not in hub.state.alerts:
                hub.state.alerts[code] = dict(a.to_dict(), since=now)
                hub.store.add_event(a.level, code, a.message, ts=now)
                hub.notify(a.level, code, a.message)
                if a.level == "critical":
                    hub.explain_later(a.to_dict())
            else:
                hub.state.alerts[code].update(message=a.message)
        for code in list(hub.state.alerts):
            if code not in current:
                old = hub.state.alerts.pop(code)
                hub.store.add_event("info", code + "_cleared", "已恢复：" + old["message"], ts=now)

    # ---------------------------------------------------------------- feeding
    def done_slots(self) -> set[str]:
        return set(self.hub.store.setting_get("feeding_done", []))

    def _mark_done(self, key: str) -> None:
        done = self.hub.store.setting_get("feeding_done", [])
        if key in done:
            return
        done = (done + [key])[-30:]
        self.hub.store.setting_set("feeding_done", done)

    def _feeding(self, plan: dict, now_dt, now: float, res) -> None:
        hub = self.hub
        if hub.feeder is None:
            return
        due, missed = due_feedings(plan, now_dt, self.done_slots())
        for f in missed:
            self._mark_done(slot_key(plan["date"], f))
            hub.store.add_event("info", "feeding_missed", f"{f['time']} 的喂食已错过（系统当时不在线或被阻止），不再补喂", ts=now)
        for f in due:
            if res.feeding_blocked or hub.state.readings.get("leak"):
                continue  # 宽限期内继续等，过了宽限期会记为错过
            self.feed(f["units"], f.get("food", "pellet"), "plan", slot=slot_key(plan["date"], f),
                      pause_min=plan.get("filter_pause_min", 15))

    def manual_feed(self, units: int, food: str = "pellet") -> tuple[bool, str]:
        with self._lock:
            if self.hub.feeder is None:
                return False, "没有配置喂食器"
            plan = self.hub.active_plan(self.hub.clock.today())
            return self.feed(units, food, "manual", pause_min=plan.get("filter_pause_min", 15))

    def feed(self, units: int, food: str, source: str, slot: str | None = None, pause_min: int = 15) -> tuple[bool, str]:
        hub = self.hub
        now = hub.clock.ts()
        day_start = hub.clock.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        ok, why = check_feeding(units, now, hub.store.feedings(day_start, now + 1), hub.profile, hub.stage())
        if not ok:
            if slot:
                self._mark_done(slot)
            hub.store.add_event("warning", "S10_feeding_blocked", f"喂食被拒绝：{why}", ts=now)
            return False, why
        before = hub.camera.grab_jpeg() if hub.camera else None
        if slot and hub.feeder.driver == "tuya_feeder":
            # 发出后即使 Hub 异常退出，也不能在重启后补发同一顿。
            self._mark_done(slot)
        try:
            hub.feeder.feed(int(units))
        except Exception as e:  # noqa: BLE001
            hub.store.add_event("warning", "feeder_error", f"喂食器出错：{e}", ts=now)
            hub.notify("warning", "feeder_error", f"喂食器出错：{e}")
            if slot:
                self._mark_done(slot)
            return False, str(e)
        if slot:
            self._mark_done(slot)
        fid = hub.store.add_feeding(now, int(units), food, source, slot)
        self.filter_pause_until = now + pause_min * 60
        if "filter" in hub.switches:
            self._apply("filter", False, "喂食后暂停", now)
        hub.schedule_feeding_review(fid, int(units), before)
        hub.store.add_event("info", "fed", f"已喂 {units} 份（{food}，{source}）", ts=now)
        return True, "ok"
