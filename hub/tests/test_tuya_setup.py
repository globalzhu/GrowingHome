"""在临时数据目录运行真实 Hub 和 HTTP 路由，仅模拟 TinyTuya 网络边界。"""
import asyncio
import json
import stat
from unittest.mock import Mock

import httpx
import pytest

from growinghome.api import build_app
from growinghome.app import Hub
from growinghome.config import load_config
from growinghome.devices import tuya


KEY = "private-test-key"
CONN = dict(device_id="strip-01", ip="192.168.1.80", version=3.3, local_key=KEY)
FILTER = {"role": "filter", "dp": 1}
FAN = {"role": "fan", "dp": 2}
ADMIN = {"Authorization": "Bearer admin-secret"}
VIEWER = {"Authorization": "Bearer viewer-secret"}


class HubClient:
    """仅向内存中的 ASGI 应用发请求，后台控制循环由测试手动推进。"""

    def __init__(self, hub):
        self.transport = httpx.ASGITransport(app=build_app(hub))

    async def request(self, method, path, **kwargs):
        async with httpx.AsyncClient(transport=self.transport, base_url="http://test", headers=ADMIN) as client:
            return await client.request(method, path, **kwargs)

    def get(self, path, **kwargs):
        return asyncio.run(self.request("GET", path, **kwargs))

    def post(self, path, **kwargs):
        return asyncio.run(self.request("POST", path, **kwargs))


@pytest.fixture
def sdk(monkeypatch):
    sdk = Mock()
    sdk.OutletDevice.return_value.status.return_value = {
        "dps": {"1": True, "2": False, "17": 1200, "19": 256, "101": KEY},
    }
    monkeypatch.setattr(tuya, "tinytuya", sdk)
    return sdk


@pytest.fixture
def start(tmp_path, sdk):
    hubs = []

    def create(*, simulation=False, admin="admin-secret", devices=None):
        cfg = load_config(None)
        cfg.update(simulation=simulation, data_dir=str(tmp_path), devices=devices or {},
                   auth=dict(admin_token=admin, viewer_token="viewer-secret"))
        cfg["mqtt"]["enabled"] = cfg["camera"]["enabled"] = False
        hub = Hub(cfg)
        hubs.append(hub)
        return hub, HubClient(hub)

    yield create
    for hub in hubs:
        hub.store._db.close()


def save(client, *rows, conn=CONN):
    return client.post("/api/tuya/save", json={**conn, "channels": list(rows)})


def test_scan_probe_are_read_only_and_strip_secrets(start, sdk):
    hub, client = start()
    sdk.deviceScan.return_value = {
        CONN["ip"]: {"gwId": CONN["device_id"], "version": "3.3", "key": KEY, "name": KEY},
        "8.8.8.8": {"id": "external", "version": 3.3},
        "192.168.1.20": {"id": "unknown", "version": 0},
    }
    found = client.post("/api/tuya/scan")
    assert found.json() == {"devices": [{k: CONN[k] for k in ("device_id", "ip", "version")}]}
    assert found.headers["cache-control"] == "no-store"
    assert sdk.deviceScan.call_args.kwargs["poll"] is False
    assert sdk.deviceScan.call_args.kwargs["forcescan"] is False
    reply = client.post("/api/tuya/probe", json=CONN)
    assert reply.json() == {"dps": {"1": True, "2": False, "17": 1200, "19": 256}}
    assert not hub.tuya.path.exists() and not hub.switches
    sdk.OutletDevice.return_value.set_status.assert_not_called()
    sdk.Device.return_value.set_value.assert_not_called()


def test_admin_only_including_local_debug_mode(start, sdk):
    _, client = start()
    for headers in (VIEWER, {"Authorization": ""}):
        assert client.get("/api/tuya", headers=headers).status_code == 401
        for action in ("scan", "probe", "save", "remove"):
            assert client.post("/api/tuya/" + action, headers=headers, json=CONN).status_code == 401
    assert client.get("/api/status", headers=VIEWER).json()["tuya_setup"] is False
    assert client.get("/api/status").json()["tuya_setup"] is True
    _, debug = start(admin="")
    assert debug.get("/api/tuya").status_code == 403
    assert debug.post("/api/tuya/probe", json=CONN).status_code == 403
    assert debug.get("/api/status").json()["tuya_setup"] is False
    assert not sdk.mock_calls


def test_simulation_never_uses_or_modifies_local_devices(start, sdk):
    real, client = start()
    assert save(client, FILTER).is_success
    original = real.tuya.path.read_bytes()
    sdk.reset_mock()
    sim, other = start(simulation=True)
    assert all(s.driver == "sim" for s in sim.switches.values())
    assert other.get("/api/tuya").json()["devices"] == []
    for action in ("scan", "probe", "save", "remove"):
        assert other.post("/api/tuya/" + action, json=CONN).status_code == 400
    sim.controller.tick()
    assert real.tuya.path.read_bytes() == original
    assert not sdk.mock_calls


def test_persistence_restart_reconfigure_delete_and_redaction(start, sdk):
    hub, client = start()
    reply = save(client, FILTER, FAN)
    assert reply.status_code == 200 and KEY not in reply.text
    assert stat.S_IMODE(hub.tuya.path.stat().st_mode) == 0o600
    assert json.loads(hub.tuya.path.read_text())["filter"]["local_key"] == KEY
    assert set(hub.switches) == {"filter", "fan"}
    for endpoint in ("tuya", "status", "events", "meta"):
        public = client.get("/api/" + endpoint)
        assert public.is_success and KEY not in public.text and "local_key" not in public.text
    restored, other = start()
    assert other.get("/api/tuya").json() == reply.json()
    assert set(restored.switches) == {"filter", "fan"}
    restored.controller.set_manual("fan", True, 5)
    restored.state.set_device("fan", True)
    changed = dict(CONN, ip="192.168.1.81", local_key="")
    assert save(other, dict(FILTER, dp=2), conn=changed).is_success
    sdk.OutletDevice.assert_called_with(CONN["device_id"], changed["ip"], KEY)
    assert restored.switches["filter"].dp == 2 and "fan" not in restored.switches
    assert "fan" not in restored.controller.manual and "fan" not in restored.state.devices
    remove = other.post("/api/tuya/remove", json={"device_id": CONN["device_id"]})
    assert remove.json()["devices"] == [] and not restored.switches
    assert KEY not in restored.tuya.path.read_text()
    assert other.post("/api/tuya/remove", json=CONN).status_code == 400
    assert not start()[0].switches


@pytest.mark.parametrize("invalid", [
    {"ip": "127.0.0.1"}, {"ip": "169.254.169.254"}, {"ip": "host.local"}, {"ip": "203.0.113.1"},
    {"local_key": "short"}, {"version": "4.0"}, {"device_id": "bad/id"},
])
def test_invalid_connection_does_not_open_socket(start, sdk, invalid):
    hub, client = start()
    reply = client.post("/api/tuya/probe", json={**CONN, **invalid})
    assert reply.status_code == 400 and KEY not in reply.text
    assert not sdk.mock_calls and not hub.tuya.path.exists()


def test_local_wizard_import_only_uses_matching_id(start, sdk):
    hub, client = start()
    source = hub.data_dir / "commissioning" / "devices.json"
    source.parent.mkdir()
    source.write_text(json.dumps([{"id": "not-selected", "key": "other-secret-key"},
                                  {"id": CONN["device_id"], "key": KEY}]))
    reply = save(client, FILTER, conn=dict(CONN, local_key=""))
    assert reply.is_success and KEY not in reply.text and "not-selected" not in reply.text
    sdk.OutletDevice.assert_called_once_with(CONN["device_id"], CONN["ip"], KEY)
    source.write_text("not valid JSON")
    bad_key = dict(CONN, device_id="unmatched", local_key="")
    assert client.post("/api/tuya/probe", json=bad_key).status_code == 400
    assert client.post("/api/tuya/probe", json=dict(CONN, local_key="")).is_success


@pytest.mark.parametrize("rows", [
    [], [FILTER, FILTER], [FILTER, dict(FAN, dp=1)], [dict(FAN, dp=True)], [dict(FAN, dp=19)],
    [dict(FAN, dp=255)], [dict(FAN, power_dp=1)], [dict(FAN, power_dp=19, power_scale=-1)],
    [dict(FAN, energy_dp=17), dict(FILTER, energy_dp=17)],
    [dict(FAN, energy_dp=17, power_scope="total"), dict(FILTER, power_dp=19, power_scope="total")],
    [dict(role="feeder", dp=1, value_mode="units")],
    [dict(role="feeder", dp=1, value_mode="trigger"), FAN],
])
def test_bad_mapping_keeps_last_good_config(start, rows):
    hub, client = start()
    assert save(client, FILTER).is_success
    original = hub.tuya.path.read_bytes()
    assert save(client, *rows).status_code == 400
    assert hub.tuya.path.read_bytes() == original and set(hub.switches) == {"filter"}


def test_yaml_and_other_physical_devices_are_reserved(start):
    hub, client = start(devices={"heater": {"driver": "shelly", "host": "192.168.1.50"}})
    assert client.get("/api/tuya").json()["reserved"] == ["heater"]
    assert save(client, dict(role="heater", dp=1)).status_code == 400
    assert save(client, FILTER).is_success
    assert save(client, FAN, conn=dict(CONN, device_id="strip-02")).status_code == 400
    second = dict(CONN, device_id="strip-02", ip="192.168.1.90")
    assert save(client, FILTER, conn=second).status_code == 400
    assert save(client, dict(role="feeder", dp=3, value_mode="units"), conn=second).is_success
    assert hub.feeder.driver == "tuya_feeder"
    assert client.post("/api/tuya/remove", json=CONN).is_success
    assert set(hub.switches) == {"heater"} and hub.feeder is not None


def test_shared_strip_state_round_trip_and_safety_override(start, sdk):
    hub, client = start()
    hub.on_telemetry("core1", {"level_low": False, "water_temp_1": 26})
    assert save(client, dict(FILTER, power_dp=19, power_scale=0.1, energy_dp=17,
                             energy_scale=0.001, power_scope="total"), FAN).is_success
    device = sdk.OutletDevice.return_value
    device.reset_mock()
    hub.controller.tick()
    device.status.assert_called_once()
    device.set_status.assert_not_called()
    devices = client.get("/api/status").json()["devices"]
    assert devices["filter"]["power_scope"] == "total"
    assert devices["filter"]["power_w"] == pytest.approx(25.6)
    assert devices["filter"]["energy_kwh"] == pytest.approx(1.2)
    assert devices["fan"]["power_w"] is None

    def update(on, switch):
        device.status.return_value["dps"][str(switch)] = on
        return {}

    device.set_status.side_effect = update
    reply = client.post("/api/devices/fan", json={"state": True, "minutes": 5})
    assert reply.is_success and reply.json()["device"]["state"] is True
    device.set_status.assert_called_once_with(True, switch=2)
    hub.state.latch_water_alarm("level_low")
    blocked = client.post("/api/devices/filter", json={"state": True})
    assert blocked.status_code == 409 and "filter" not in hub.controller.manual
    assert client.get("/api/status").json()["devices"]["filter"]["state"] is False


def test_cold_start_waits_for_water_before_powering_strip(start, sdk):
    hub, client = start()
    assert save(client, FILTER, dict(role="heater", dp=2)).is_success
    device = sdk.OutletDevice.return_value
    device.status.return_value["dps"]["1"] = False
    hub.on_telemetry("core1", {"level_low": None, "water_temp_1": 19})
    hub.controller.tick()
    assert "S4_wait_level" in hub.state.alerts
    assert client.post("/api/devices/heater", json={"state": True}).status_code == 409
    device.set_status.assert_not_called()
    hub.on_telemetry("core1", {"level_low": False, "water_temp_1": 19})
    hub.controller.tick()
    assert "S4_wait_level" not in hub.state.alerts
    assert device.set_status.call_count == 2


@pytest.mark.parametrize("body", [{}, {"state": "false"}, {"state": 1}, {"state": True, "minutes": -5}])
def test_invalid_manual_request_cannot_change_output(start, sdk, body):
    hub, client = start()
    assert save(client, FAN).is_success
    reply = client.post("/api/devices/fan", json=body)
    assert reply.status_code == 400 and "fan" not in hub.controller.manual
    sdk.OutletDevice.return_value.set_status.assert_not_called()


def test_network_errors_do_not_expose_keys_or_leave_manual_override(start, sdk):
    hub, client = start()
    assert save(client, FAN).is_success
    sdk.OutletDevice.return_value.status.side_effect = TimeoutError(KEY)
    reply = client.post("/api/devices/fan", json={"state": True})
    assert reply.status_code == 503 and KEY not in reply.text
    assert "fan" not in hub.controller.manual
    status = client.get("/api/status")
    assert KEY not in status.text and status.json()["devices"]["fan"]["state"] is None
    sdk.deviceScan.side_effect = RuntimeError(KEY)
    error = client.post("/api/tuya/scan")
    assert error.status_code == 503 and KEY not in error.text


def test_failed_disk_replace_preserves_saved_mapping(start, monkeypatch):
    hub, client = start()
    assert save(client, FAN).is_success
    previous = hub.tuya.path.read_bytes()
    monkeypatch.setattr("growinghome.tuya_setup.os.replace", Mock(side_effect=OSError(KEY)))
    reply = save(client, FILTER)
    assert reply.status_code == 503 and KEY not in reply.text
    assert hub.tuya.path.read_bytes() == previous and set(hub.switches) == {"fan"}
    assert not list(hub.data_dir.glob("tmp*"))
