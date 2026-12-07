"""使用真实 Hub、控制循环和 SQLite，开关只记录指令，MQTT 不连接网络。"""
import json
from datetime import datetime, timezone
from unittest.mock import Mock

from paho.mqtt.client import MQTTMessage

from growinghome.app import Hub
from growinghome.clock import ManualClock
from growinghome.config import load_config
from growinghome.devices import Switch


def make_hub(tmp_path, simulation=False):
    cfg = load_config(None)
    cfg.update(data_dir=str(tmp_path), simulation=simulation, timezone="UTC")
    cfg["camera"]["enabled"] = False
    cfg["mqtt"]["node_id"] = "tank"
    clock = ManualClock(timezone.utc, datetime(2026, 12, 4, 12, tzinfo=timezone.utc).timestamp())
    hub = Hub(cfg, clock=clock)
    if not simulation:
        hub.switches = {name: Mock(spec=Switch, cfg={}) for name in ("heater", "filter", "pump_drain", "pump_fill")}
    return hub


def receive(hub, kind, payload, *, node="tank", retain=False):
    msg = MQTTMessage(topic=f"gh/{hub.cfg['home_id']}/node/{node}/{kind}".encode())
    msg.payload = json.dumps(payload).encode()
    msg.retain = retain
    hub.bridge._on_message(hub.bridge.client, None, msg)


def test_low_water_overrides_manual_on_after_disconnect_and_restart(tmp_path):
    hub = make_hub(tmp_path)
    receive(hub, "telemetry", {"level_low": False, "water_temp_1": 19})
    hub.controller.tick()
    hub.switches["heater"].set.assert_called_with(True)
    hub.switches["filter"].set.assert_called_with(True)

    hub.clock.advance(1)  # 尚未到下一次遥测存档时间
    receive(hub, "telemetry", {"level_low": True})
    receive(hub, "status", {"state": "offline"})
    hub.controller.tick()
    for name in ("heater", "filter", "pump_drain"):
        hub.switches[name].set.assert_called_with(False)
    hub.clock.advance(301)
    hub.set_species("red_eared_slider")
    hub.controller.tick()
    assert {"S4_level_low", "S9_node_offline"} <= hub.state.alerts.keys()
    assert not hub.controller.last_result.force_on

    restarted = make_hub(tmp_path)
    for name in ("heater", "filter", "pump_drain"):
        restarted.controller.set_manual(name, True, 10)
    restarted.controller.tick()
    for switch in restarted.switches.values():
        switch.set.assert_called_once_with(False)
    assert "S4_level_low" in restarted.state.alerts

    receive(restarted, "telemetry", {"level_low": False, "water_temp_1": 19})
    restarted.controller.tick()
    assert "S4_level_low" not in restarted.state.alerts
    restarted.switches["heater"].set.assert_called_with(True)
    restarted.switches["filter"].set.assert_called_with(True)


def test_alarm_event_does_not_mark_online_or_clear_on_replayed_telemetry(tmp_path):
    hub = make_hub(tmp_path)
    receive(hub, "event", {"type": "level_low", "value": True}, node="spare")
    receive(hub, "event", {"type": "leak", "value": True})
    receive(hub, "event", {"type": "level_high", "value": True})
    receive(hub, "event", {"type": "leak", "value": False})
    normal = {"leak": False, "level_high": False}
    receive(hub, "telemetry", normal, retain=True)
    receive(hub, "telemetry", normal, node="spare")
    assert hub.state.node["last_seen"] == 0
    assert hub.state.readings == {"leak": True, "level_high": True}
    hub.controller.set_manual("pump_fill", True, 10)
    hub.controller.tick()
    assert hub.state.alerts.keys() == {"S5_leak", "S4_level_high", "S9_node_offline"}
    for name in ("filter", "pump_fill", "pump_drain"):
        hub.switches[name].set.assert_called_with(False)

    receive(hub, "telemetry", {"leak": False, "level_high": None, "water_temp_1": 26})
    hub.controller.tick()
    hub.switches["filter"].set.assert_called_with(True)
    hub.switches["pump_fill"].set.assert_called_with(False)
    assert hub.state.alerts.keys() == {"S4_level_high"}
    receive(hub, "telemetry", normal)
    hub.controller.tick()
    hub.switches["pump_fill"].set.assert_called_with(True)


def test_simulation_cannot_read_or_replace_real_water_alarms(tmp_path):
    real = make_hub(tmp_path)
    receive(real, "event", {"type": "level_low", "value": True})
    sim = make_hub(tmp_path, simulation=True)
    assert "level_low" not in sim.state.readings
    sim.sim.set_fault("leak", True)
    sim.controller.tick()
    assert "S5_leak" in sim.state.alerts

    restarted = make_hub(tmp_path)
    restarted.controller.tick()
    assert restarted.state.readings == {"level_low": True}
    restarted.switches["heater"].set.assert_called_once_with(False)
