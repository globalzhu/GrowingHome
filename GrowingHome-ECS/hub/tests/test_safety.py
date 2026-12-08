from datetime import datetime, timezone

from growinghome.safety import SafetyEngine, Snapshot, check_feeding, valid_temp
from growinghome.species import load_all
from growinghome.state import LiveState
from growinghome.store import Store

P = load_all()["red_eared_slider"]
CFG = {"probe_max_diff_c": 1.5}
NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)


def ev(readings, online=True, engine=None):
    engine = engine or SafetyEngine(P, CFG)
    return engine.evaluate(Snapshot(readings, online, NOW))


def codes(res):
    return {a.code for a in res.alerts}


def test_normal_no_alerts():
    r = ev({"water_temp_1": 26.0, "water_temp_2": 26.1, "bask_temp": 33, "air_temp": 27, "air_humidity": 70})
    assert r.alerts == [] and r.heater_mode == "normal" and abs(r.water_temp - 26.05) < 1e-6


def test_ds18b20_error_values_invalid():
    assert not valid_temp(85.0) and not valid_temp(-127) and not valid_temp(None) and valid_temp(25.0)


def test_overheat_forces_heater_off():
    r = ev({"water_temp_1": 30.5, "water_temp_2": 30.4})
    assert "heater" in r.force_off and r.heater_mode == "off" and "S1_water_too_hot" in codes(r)


def test_cold_forces_heater_on():
    r = ev({"water_temp_1": 19.0, "water_temp_2": 19.2})
    assert "heater" in r.force_on and "S2_water_too_cold" in codes(r)


def test_probe_mismatch_thermostat_mode():
    r = ev({"water_temp_1": 24.0, "water_temp_2": 27.0})
    assert r.heater_mode == "thermostat" and "S3_probe_mismatch" in codes(r)
    assert r.water_temp == 27.0  # 取较高值做过热判断


def test_one_probe_fault_still_controls():
    r = ev({"water_temp_1": 25.0, "water_temp_2": 85.0})
    assert r.heater_mode == "normal" and r.water_temp == 25.0 and "S3_probe_fault" in codes(r)


def test_low_level_beats_cold_heater_on():
    r = ev({"water_temp_1": 19.0, "water_temp_2": 19.0, "level_low": True})
    assert "heater" in r.force_off and "heater" not in r.force_on and "filter" in r.force_off


def test_leak_stops_pumps_and_filter():
    r = ev({"water_temp_1": 25, "water_temp_2": 25, "leak": True})
    assert {"filter", "pump_drain", "pump_fill"} <= r.force_off and "S5_leak" in codes(r)


def test_bask_overheat_cooldown_persists():
    eng = SafetyEngine(P, CFG)
    r1 = ev({"water_temp_1": 25, "water_temp_2": 25, "bask_temp": 40}, engine=eng)
    assert "basking_lamp" in r1.force_off
    r2 = ev({"water_temp_1": 25, "water_temp_2": 25, "bask_temp": 30}, engine=eng)
    assert "basking_lamp" in r2.force_off  # 20 分钟冷却还没结束


def test_offline_safe_mode():
    r = ev({}, online=False)
    assert r.safe_mode and r.heater_mode == "thermostat" and r.feeding_blocked
    assert not r.force_off


def test_water_interlocks_survive_offline_and_missing_readings():
    state = LiveState(node_offline_s=120)
    state.update_readings({"level_low": True, "level_high": True, "leak": True}, ts=1000)
    state.set_node_status(False)
    for now in (1001, 1150):
        r = ev(state.fresh_readings(120, now), online=state.node_online(now))
        assert r.heater_mode == "off"
        assert r.force_off == {"heater", "filter", "pump_drain", "pump_fill"}
        assert codes(r) == {"S9_node_offline", "S4_level_low", "S4_level_high", "S5_leak"}

    state.set_node_status(True)
    state.update_readings({"water_temp_1": 19, "level_low": None, "level_high": 0, "leak": "false"}, ts=1160)
    r = ev(state.fresh_readings(120, 1160))
    assert r.heater_mode == "off" and "heater" not in r.force_on and r.feeding_blocked
    assert {"S4_level_low", "S4_level_high", "S5_leak"} <= codes(r)

    state.update_readings({"level_low": False}, ts=1170)
    r = ev(state.fresh_readings(120, 1170))
    assert "heater" in r.force_on and r.force_off == {"filter", "pump_drain", "pump_fill"}
    state.update_readings({"leak": False}, ts=1180)
    assert ev(state.fresh_readings(120, 1180)).force_off == {"pump_fill"}
    state.update_readings({"level_high": False}, ts=1190)
    assert not ev(state.fresh_readings(120, 1190)).force_off


def test_water_alarms_persist_between_telemetry_samples_and_restarts(tmp_path):
    db = tmp_path / "hub.db"
    state = LiveState(store=Store(db))
    state.update_readings({"level_low": True, "leak": False})
    state.set_node_status(False)
    state.latch_water_alarm("leak")
    state.latch_water_alarm("level_high")
    state.latch_water_alarm("unknown")
    assert not state.node_online()

    restarted = LiveState(store=Store(db))
    assert not restarted.node_online()
    assert restarted.fresh_readings(120) == {"level_low": True, "level_high": True, "leak": True}
    restarted.update_readings({"level_low": False, "leak": None})
    again = LiveState(store=Store(db))
    assert again.fresh_readings(120) == {"level_high": True, "leak": True}
    again.update_readings({"leak": False, "level_high": False})
    assert LiveState(store=Store(db)).fresh_readings(120) == {}


def test_feeding_gate():
    ok, _ = check_feeding(2, 10_000, [], P, "juvenile")
    assert ok
    ok, why = check_feeding(9, 10_000, [], P, "juvenile")
    assert not ok and "上限" in why
    ok, why = check_feeding(1, 10_000, [{"ts": 10_000 - 3600, "units": 1}], P, "juvenile")
    assert not ok and "间隔" in why
    ok, why = check_feeding(1, 100_000, [{"ts": 1, "units": 1}, {"ts": 20_000, "units": 1}], P, "juvenile")
    assert not ok and "上限" in why
