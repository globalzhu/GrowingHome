"""Hub：把存储、状态、设备、模拟器、AI、相机、通知组装起来，并运行后台循环。"""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import date as ddate, timedelta
from pathlib import Path

from .agent import build_provider
from .agent import keeper
from .clock import Clock
from .config import get_tz, load_config
from .controller import Controller
from .devices import build_devices
from .tuya_setup import TuyaSetup
from .notify import Notifier
from .policy import default_plan
from .scheduler import minutes
from .species import load_all, stage_for
from .state import LiveState
from .store import Store
from .vision import ActivityMeter, Camera, SnapshotStore

log = logging.getLogger("gh.hub")

NUMERIC_KEYS = ("water_temp_1", "water_temp_2", "air_temp", "air_humidity", "bask_temp", "uv_index",
                "tds", "turbidity_v", "ph", "weight_g")


class Hub:
    def __init__(self, cfg: dict | None = None, config_path: str | None = None, clock: Clock | None = None):
        self.cfg = cfg or load_config(config_path)
        c = self.cfg
        self.data_dir = Path(c["data_dir"])
        self.data_dir.mkdir(parents=True, exist_ok=True)
        tz = get_tz(c)
        self.clock = clock or Clock(tz, c.get("sim_speed", 1.0) if c["simulation"] else 1.0)
        self.store = Store(self.data_dir / "growinghome.db")
        self.species_all = load_all()
        self.state = LiveState(c["control"]["node_offline_s"], store=self.store if not c["simulation"] else None)
        self.notifier = Notifier(c.get("notify", {}))
        self.provider = build_provider(c["ai"])

        from .simulator import TankSim

        self.sim = TankSim(c, self.clock) if c["simulation"] else None
        self.bridge = None
        if self.sim is None and c["mqtt"].get("enabled"):
            from .mqtt_bridge import MqttBridge

            self.bridge = MqttBridge(c["mqtt"], c["home_id"], self.on_telemetry, self.on_status, self.on_event)
        self.tuya = TuyaSetup(self)
        self.switches, self.feeder = build_devices(c, sim=self.sim, bridge=self.bridge, state=self.state)

        cam = c.get("camera", {})
        self.camera = None
        if cam.get("enabled", True):
            self.camera = Camera("sim" if self.sim else cam.get("source", 0), sim=self.sim)
        self.snapshots = SnapshotStore(self.data_dir / "snapshots", cam.get("keep_days", 7))
        self.activity = ActivityMeter()
        self._last_store_ts = 0.0
        self._pending_reviews: list[tuple[float, int, int, bytes | None]] = []
        self._explain_queue: list[dict] = []
        self._seed_turtles()
        self.controller = Controller(self)
        self._tasks: list[asyncio.Task] = []

    # ---------------------------------------------------------------- 基本属性
    @property
    def species_id(self) -> str:
        sid = self.store.setting_get("species", self.cfg.get("species", "generic"))
        return sid if sid in self.species_all else "generic"

    @property
    def profile(self) -> dict:
        return self.species_all[self.species_id]

    def set_species(self, sid: str) -> None:
        if sid not in self.species_all:
            raise ValueError(f"未知物种 {sid}")
        self.store.setting_set("species", sid)
        self.controller.reload_profile()

    def approval_mode(self) -> str:
        return self.store.setting_get("approval", self.cfg["ai"].get("approval", "confirm_big"))

    def turtles(self) -> list[dict]:
        return self.store.turtles()

    def stage(self) -> str:
        return stage_for(self.profile, self.turtles())

    def notify(self, level: str, code: str, message: str) -> None:
        self.notifier.send(level, code, message)

    def _seed_turtles(self) -> None:
        if self.store.turtles():
            return
        seeds = self.cfg.get("turtles") or ([{"name": "小绿", "shell_mm": 48, "weight_g": 62}] if self.sim else [])
        for t in seeds:
            tid = self.store.add_turtle(t.get("name", "龟龟"), t.get("species"), t.get("sex"), t.get("acquired"))
            if t.get("shell_mm") or t.get("weight_g"):
                self.store.add_measurement(tid, t.get("weight_g"), t.get("shell_mm"), "config", ts=self.clock.ts())

    # ---------------------------------------------------------------- 输入
    def on_telemetry(self, node: str, payload: dict) -> None:
        now = self.clock.ts()
        self.state.update_readings(payload, node, now)
        if now - self._last_store_ts >= self.cfg["control"]["telemetry_store_interval_s"]:
            self._last_store_ts = now
            vals = {k: payload.get(k) for k in NUMERIC_KEYS}
            for k in ("level_low", "level_high", "leak"):
                if isinstance(payload.get(k), bool):
                    vals[k] = payload[k]
            self.store.add_telemetry(now, vals)

    def on_status(self, node: str, payload: dict) -> None:
        online = payload.get("state", payload.get("value")) == "online"
        self.state.set_node_status(online, payload)
        self.store.add_event("info" if online else "warning", "node_" + ("online" if online else "offline"),
                             f"传感器节点 {node} {'上线' if online else '离线'}", payload, ts=self.clock.ts())

    def on_event(self, node: str, payload: dict) -> None:
        if payload.get("value") is True:
            self.state.latch_water_alarm(payload.get("type"))
        self.store.add_event("info", f"node_event_{payload.get('type', 'unknown')}",
                             f"节点事件：{payload}", payload, ts=self.clock.ts())

    # ---------------------------------------------------------------- 计划
    def active_plan(self, date_str: str) -> dict:
        row = self.store.get_plan(date_str)
        if row and row["status"] == "active":
            return row["plan"]
        prev = self.store.latest_active_plan(date_str)
        if prev:
            return dict(prev["plan"], date=date_str, feedings=[])  # 待批准期间不按旧计划喂食
        return default_plan(self.profile, self.stage(), date_str, self.cfg)

    def ensure_plan(self, date_str: str, reason: str = "startup") -> dict:
        row = self.store.get_plan(date_str)
        if row:
            return row
        return keeper.generate_plan(self, date_str, reason)

    def approve_plan(self, date_str: str) -> None:
        self.store.set_plan_status(date_str, "active")
        self.store.add_event("info", "plan_approved", f"{date_str} 计划已批准", ts=self.clock.ts())

    # ---------------------------------------------------------------- 异步任务队列
    def schedule_feeding_review(self, feeding_id: int, units: int, before: bytes | None) -> None:
        delay = float(self.cfg["ai"].get("feeding_review_delay_min", 20)) * 60
        self._pending_reviews.append((self.clock.ts() + delay, feeding_id, units, before))

    def explain_later(self, alert: dict) -> None:
        self._explain_queue.append(alert)

    # ---------------------------------------------------------------- 状态汇总
    def status(self) -> dict:
        snap = self.state.snapshot()
        today = self.clock.today()
        row = self.store.get_plan(today)
        r = snap["readings"]
        temps = [v for v in (r.get("water_temp_1"), r.get("water_temp_2")) if isinstance(v, (int, float)) and v < 50]
        return {
            "now": self.clock.now().isoformat(timespec="seconds"),
            "simulation": self.sim is not None,
            "sim_faults": self.sim.truth()["faults"] if self.sim else [],
            "species": {"id": self.species_id, "name": self.profile["name"], "stage": self.stage()},
            "mode": snap["mode"],
            "node": snap["node"],
            "readings": r,
            "fresh_readings": self.state.fresh_readings(self.state.node_offline_s),
            "water_temp": round(sum(temps) / len(temps), 2) if temps else None,
            "devices": {name: dict(snap["devices"].get(name, {}), label=sw.cfg.get("label", name),
                                   driver=sw.driver, dp=sw.cfg.get("dp"), power_scope=sw.cfg.get("power_scope"))
                        for name, sw in self.switches.items()},
            "feeder": self.feeder.describe() if self.feeder else None,
            "alerts": snap["alerts"],
            "turtle_position": snap["turtle_position"],
            "activity": snap["activity"],
            "plan": {"date": today, "status": row["status"] if row else None,
                     "source": row["source"] if row else None, "active": self.active_plan(today)},
            "basking_minutes_today": keeper.basking_minutes_by_day(self, 1).get(today, 0),
            "uvb_lamp_hours": round(self.store.counter_get("uvb_lamp_hours"), 1),
            "camera": {"enabled": self.camera is not None, "live_url": self.cfg.get("camera", {}).get("live_url", "")},
            "ai_provider": self.provider.name,
            "approval": self.approval_mode(),
        }

    # ---------------------------------------------------------------- 后台循环
    async def start(self) -> None:
        if self.bridge:
            self.bridge.start()
        await asyncio.to_thread(self.ensure_plan, self.clock.today(), "startup")
        self._tasks = [asyncio.create_task(self._control_loop()),
                       asyncio.create_task(self._schedule_loop()),
                       asyncio.create_task(self._camera_loop())]

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        if self.bridge:
            self.bridge.stop()

    async def _control_loop(self) -> None:
        interval = float(self.cfg["control"]["interval_s"])
        while True:
            try:
                await asyncio.to_thread(self.controller.tick)
            except Exception:  # noqa: BLE001
                log.exception("control tick failed")
            await asyncio.sleep(interval)

    async def _schedule_loop(self) -> None:
        done: set[str] = set()
        while True:
            try:
                await asyncio.to_thread(self._schedule_tick, done)
            except Exception:  # noqa: BLE001
                log.exception("schedule tick failed")
            await asyncio.sleep(max(1.0, 20.0 / max(1.0, self.clock.speed)))

    def _schedule_tick(self, done: set[str]) -> None:
        now_dt = self.clock.now()
        today = now_dt.date().isoformat()
        n = now_dt.hour * 60 + now_dt.minute
        ai = self.cfg["ai"]
        if n >= minutes(ai.get("plan_time", "05:30")) and f"plan@{today}" not in done:
            done.add(f"plan@{today}")
            self.ensure_plan(today, "scheduled")
        if not self.store.get_plan(today):
            self.ensure_plan(today, "catch-up")
        for t in ai.get("health_check_times", []):
            key = f"health@{today}@{t}"
            if n >= minutes(t) and key not in done and n < minutes(t) + 60:
                done.add(key)
                keeper.health_check(self, "scheduled")
        if n >= 3 * 60 and f"prune@{today}" not in done:
            done.add(f"prune@{today}")
            self.store.prune(int(self.cfg.get("retention_days", 180)))
            self.snapshots.prune(time.time())
        now = self.clock.ts()
        due = [r for r in self._pending_reviews if r[0] <= now]
        self._pending_reviews = [r for r in self._pending_reviews if r[0] > now]
        for _, fid, units, before in due:
            keeper.review_feeding(self, fid, units, before)
        while self._explain_queue:
            keeper.explain_alert(self, self._explain_queue.pop(0))
        if len(done) > 200:
            yesterday = (ddate.fromisoformat(today) - timedelta(days=1)).isoformat()
            for k in [k for k in done if today not in k and yesterday not in k]:
                done.discard(k)

    def camera_tick(self) -> None:
        """每分钟（模拟时间）取一帧：算活动度；每 snapshot_interval_min 存一张；每 location_check_min 识别一次位置。"""
        if not self.camera:
            return
        cam = self.cfg.get("camera", {})
        snap_s = float(cam.get("snapshot_interval_min", 5)) * 60
        loc_min = float(self.cfg["ai"].get("location_check_min", 15))
        last = self.__dict__.setdefault("_cam_last", {"act": 0.0, "snap": 0.0, "loc": 0.0})
        now = self.clock.ts()
        if now - last["act"] < 60:
            return
        last["act"] = now
        jpeg = self.camera.grab_jpeg()
        if not jpeg:
            return
        score = self.activity.update(jpeg)
        if score is not None:
            self.state.activity = {"score": score, "ts": now}
            self.store.add_observation("activity", {"score": score}, ts=now)
        if now - last["snap"] >= snap_s:
            last["snap"] = now
            self.snapshots.save(jpeg, now, "snap")
        use_vision = self.sim is not None or self.provider.name != "mock"
        if loc_min > 0 and use_vision and now - last["loc"] >= loc_min * 60:
            last["loc"] = now
            keeper.locate_turtle(self, jpeg, loc_min)

    async def _camera_loop(self) -> None:
        if not self.camera:
            return
        while True:
            try:
                await asyncio.to_thread(self.camera_tick)
            except Exception:  # noqa: BLE001
                log.exception("camera loop failed")
            await asyncio.sleep(max(0.5, 30.0 / max(1.0, self.clock.speed)))
