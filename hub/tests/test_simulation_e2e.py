"""端到端：用虚拟龟缸 + 离线 Mock 大模型跑一整天，检查温控、光照、喂食、告警是否按设计工作。"""
from datetime import datetime
from zoneinfo import ZoneInfo

from growinghome.app import Hub
from growinghome.clock import ManualClock
from growinghome.config import load_config
from growinghome.scheduler import minutes

TZ = ZoneInfo("America/Chicago")


def make_hub(tmp_path, species="red_eared_slider"):
    cfg = load_config(None)
    cfg.update(simulation=True, data_dir=str(tmp_path), species=species, timezone="America/Chicago")
    start = datetime(2026, 12, 4, 5, 0, tzinfo=TZ).timestamp()
    hub = Hub(cfg, clock=ManualClock(TZ, start))
    return hub


def run(hub, hours, step_s=30):
    done = set()
    for i in range(int(hours * 3600 / step_s)):
        hub.clock.advance(step_s)
        hub.controller.tick()
        hub.camera_tick()
        if i % 10 == 0:
            hub._schedule_tick(done)


def test_full_day(tmp_path):
    hub = make_hub(tmp_path)
    hub.ensure_plan(hub.clock.today())
    run(hub, 19)  # 05:00 → 24:00

    plan = hub.active_plan("2026-12-04")
    # 白天水温稳定在目标附近
    day = hub.store.series("water_temp_1", datetime(2026, 12, 4, 12, tzinfo=TZ).timestamp(),
                           datetime(2026, 12, 4, 19, tzinfo=TZ).timestamp(), 600)
    assert day, "没有存下水温数据"
    for p in day:
        assert abs(p["v"] - plan["water_temp_day"]) < 1.0, p
    # 灯按计划开关
    log = hub.store.device_log(500)
    lamp_on = [d for d in log if d["device"] == "basking_lamp" and d["state"] == 1]
    assert lamp_on, "晒灯没有打开过"
    first_on = datetime.fromtimestamp(min(d["ts"] for d in lamp_on), TZ)
    assert first_on.hour * 60 + first_on.minute == minutes(plan["lights"]["basking_on"])
    # 喂食按计划发生，并且被复核
    feeds = hub.store.feedings(0)
    assert len(feeds) == len(plan["feedings"])
    assert all(f["eaten_ratio"] is not None for f in feeds)
    # 健康巡检、位置识别都跑了
    assert hub.store.health_checks()
    assert hub.store.observations("position", 0)
    # 正常运行不应有警告以上的告警
    assert not [e for e in hub.store.events(200) if e["level"] in ("warning", "critical")]


def test_leak_and_low_level_interlocks(tmp_path):
    hub = make_hub(tmp_path)
    hub.ensure_plan(hub.clock.today())
    run(hub, 6)  # 到 11:00，过滤器和加热都在工作
    hub.sim.set_fault("leak", True)
    run(hub, 0.05)
    assert hub.state.devices["filter"]["state"] is False
    assert "S5_leak" in hub.state.alerts
    hub.sim.set_fault("leak", False)
    hub.sim.set_fault("level_low", True)
    run(hub, 0.05)
    assert hub.state.devices["heater"]["state"] is False
    assert "S4_level_low" in hub.state.alerts and "S5_leak" not in hub.state.alerts
    crit = [e for e in hub.store.events(100) if e["level"] == "critical"]
    assert {e["code"] for e in crit} >= {"S5_leak", "S4_level_low"}


def test_manual_feed_respects_limits(tmp_path):
    hub = make_hub(tmp_path)
    hub.ensure_plan(hub.clock.today())
    run(hub, 5)  # 10:00
    ok, _ = hub.controller.manual_feed(1)
    assert ok
    ok, why = hub.controller.manual_feed(1)
    assert not ok and "间隔" in why
    ok, why = hub.controller.manual_feed(50)
    assert not ok


def test_probe_fault_switches_to_thermostat(tmp_path):
    hub = make_hub(tmp_path)
    hub.ensure_plan(hub.clock.today())
    run(hub, 1)
    hub.sim.set_fault("probe_fault", True)
    run(hub, 0.05)
    assert "S3_probe_fault" in hub.state.alerts
    assert hub.state.mode == "normal"  # 一个探头坏了，另一个还能用
