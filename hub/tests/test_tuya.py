"""涂鸦局域网驱动用例。不连接真实插排或喂食器。"""
import socket
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock, call

import pytest

from growinghome.devices import DeviceError, Switch, build_devices, poll_switches, probe, tuya
from growinghome.devices.tuya import TuyaFeeder, TuyaReadError, TuyaSwitch


CFG = dict(driver="tuya", device_id="strip", ip="192.168.1.70", local_key="private-test-key")


@pytest.fixture
def device(monkeypatch):
    client = Mock()
    sdk = Mock()
    sdk.OutletDevice.return_value = sdk.Device.return_value = client
    monkeypatch.setattr(tuya, "tinytuya", sdk)
    return client


def test_poll_one_query_per_strip_and_separate_total(device):
    switches, _ = build_devices({"devices": {
        "heater": dict(CFG, dp=1, power_dp=19, power_scale=0.1, energy_dp=17,
                       energy_scale=0.001, power_scope="total"),
        "filter": dict(CFG, dp=2),
        "uvb_lamp": dict(CFG, dp=3, power_dp=111, power_scale=0.1),
        "fan": dict(CFG, device_id="fan", ip="192.168.1.71", power_dp=19),
    }})
    switches["other"] = Switch("other", {})
    device.status.side_effect = [
        {"dps": {1: True, "2": False, "3": True, 19: 630, "17": 1250, 111: 121}},
        {"dps": {"1": False, "19": 0}},
    ]
    result = poll_switches(switches)
    assert device.status.call_count == 2
    assert set(result) == {"heater", "filter", "uvb_lamp", "fan"}
    assert result["heater"] == dict(state=True, power_w=63.0, energy_kwh=1.25, error=None)
    assert result["filter"] == dict(state=False, power_w=None, energy_kwh=None, error=None)
    assert result["uvb_lamp"]["power_w"] == pytest.approx(12.1)
    assert result["fan"]["power_w"] == 0.0


def test_no_inferred_total_or_bogus_reading(device):
    device.status.return_value = {"dps": {1: True, 2: 1, 3: "false", 17: 810, 19: 300, 22: True}}
    switches = {
        "a": TuyaSwitch("a", dict(CFG, dp=1, power_dp=19, energy_dp=22)),
        "b": TuyaSwitch("b", dict(CFG, dp=2, power_dp=19)),
        "c": TuyaSwitch("c", dict(CFG, dp=3)),
        "d": TuyaSwitch("d", dict(CFG, dp=4)),
    }
    result = poll_switches(switches)
    assert result["a"]["state"] is True
    for row in result.values():
        assert row["power_w"] is None and row["energy_kwh"] is None
    for name in ("b", "c", "d"):
        assert result[name]["state"] is None and result[name]["error"]
    assert switches["b"].get() is None


def test_probe_only_returns_dps_and_configures_timeout(device):
    device.status.return_value = {"dps": {3: False, 101: 5}, "local_key": CFG["local_key"]}
    assert probe(dict(CFG, timeout_s=1.5, version="3.5")) == {"3": False, "101": 5}
    device.set_socketTimeout.assert_called_once_with(1.5)
    device.set_socketRetryLimit.assert_called_once_with(1)
    device.set_sendRetryLimit.assert_called_once_with(0)
    device.set_version.assert_called_once_with(3.5)
    device.set_socketPersistent.assert_called_once_with(False)
    device.close.assert_called_once()
    device.set_status.assert_not_called()
    device.set_value.assert_not_called()


def test_failed_read_closes_before_next_session_and_releases_lock(device):
    device.status.side_effect = [TimeoutError(CFG["local_key"]), {"dps": {1: True}}]
    with pytest.raises(DeviceError):
        probe(CFG)
    assert probe(CFG) == {"1": True}
    assert [c for c in device.method_calls if c[0] in ("status", "close")] == [
        call.status(), call.close(), call.status(), call.close(),
    ]
    device.set_status.assert_not_called()


def test_close_exception_does_not_leak_secrets_or_hold_lock(device):
    device.close.side_effect = [OSError(CFG["local_key"]), None]
    device.status.return_value = {"dps": {"1": True}}
    cfg = dict(CFG, timeout_s=0.1)
    with pytest.raises(DeviceError) as err:
        probe(cfg)
    assert CFG["local_key"] not in str(err.value)
    assert probe(cfg) == {"1": True}


@pytest.mark.parametrize("code, reason", [
    ("901", "connect"), (905, "offline"), ("902", "timeout"), ("914", "session"),
    ("900", "decode"), (904, "decode"), ("999", "reply"), (CFG["local_key"], "reply"),
    (["905"], "reply"), (None, "reply"),
])
def test_probe_only_exposes_known_read_reasons(device, code, reason):
    device.status.return_value = {"Err": code, "Error": CFG["local_key"], "Payload": CFG}
    with pytest.raises(DeviceError) as err:
        probe(CFG)
    assert isinstance(err.value, TuyaReadError)
    assert err.value.reason == reason
    assert str(err.value) == "涂鸦设备未确认请求，请检查连接和配网信息"
    assert vars(err.value) == {"reason": reason}
    device.status.assert_called_once()


@pytest.mark.parametrize("reply", [None, {}, {"dps": {}}, {"dps": None}])
def test_empty_read_is_classified_without_changing_message(device, reply):
    device.status.return_value = reply
    with pytest.raises(TuyaReadError) as err:
        probe(CFG)
    assert err.value.reason == "no_data"
    assert str(err.value) == ("涂鸦设备未确认请求，请检查连接和配网信息" if reply is None else "涂鸦设备未返回数据点")


def test_write_error_is_not_classified_as_read_failure(device):
    device.set_status.return_value = {"Err": "905", "Error": CFG["local_key"]}
    with pytest.raises(DeviceError) as err:
        TuyaSwitch("heater", CFG).set(True)
    assert not isinstance(err.value, TuyaReadError)
    assert str(err.value) == "涂鸦设备未确认请求，请检查连接和配网信息"
    device.status.assert_not_called()


@pytest.mark.parametrize("reply", [None, {}, {"dps": {}}, {"Err": "900", "Error": CFG["local_key"]},
                                   TimeoutError(CFG["local_key"])])
def test_poll_errors_are_redacted_and_isolated(device, reply):
    device.status.side_effect = [reply, {"dps": {"1": True}}]
    result = poll_switches({
        "a": TuyaSwitch("a", CFG), "b": TuyaSwitch("b", dict(CFG, dp=2)),
        "c": TuyaSwitch("c", dict(CFG, device_id="other", ip="192.168.1.80")),
    })
    assert result["a"] == result["b"]
    assert result["a"]["state"] is None and result["a"]["error"]
    assert CFG["local_key"] not in repr(result)
    assert result["c"]["state"] is True


def test_switch_returns_only_the_independently_queried_data_points(device):
    device.set_status.return_value = {"dps": {"1": False, "2": True}}
    device.status.return_value = {"dps": {1: True, "2": True, "3": False}, "other": "ignored"}
    switch = TuyaSwitch("lamp", dict(CFG, dp=2, version=3.5))
    assert switch.set_and_read(True) == {"1": True, "2": True, "3": False}
    device.set_socketPersistent.assert_called_once_with(False)
    assert [c for c in device.method_calls if c[0] in ("set_status", "status", "close")] == [
        call.set_status(True, switch=2), call.status(), call.close(),
    ]


@pytest.mark.parametrize("method", ["set", "set_and_read"])
@pytest.mark.parametrize("value", [False, 1, "true", None])
def test_switch_does_not_trust_write_ack(device, method, value):
    device.set_status.return_value = {"dps": {"2": True}}
    device.status.return_value = {"dps": {"2": value}}
    switch = TuyaSwitch("heater", dict(CFG, dp=2))
    with pytest.raises(DeviceError, match="回读"):
        getattr(switch, method)(True)
    device.set_status.assert_called_once_with(True, switch=2)
    device.status.assert_called_once()


def test_probe_and_switch_write_readback_share_physical_lock(device):
    started, release = threading.Event(), threading.Event()

    def write(*args, **kwargs):
        started.set()
        assert release.wait(2)
        return None

    device.set_status.side_effect = write
    device.status.return_value = {"dps": {"1": False}}
    with ThreadPoolExecutor() as pool:
        future = pool.submit(TuyaSwitch("heater", CFG).set, False)
        try:
            assert started.wait(2)
            with pytest.raises(DeviceError, match="正忙"):
                probe(dict(CFG, timeout_s=0.02))
            device.status.assert_not_called()
        finally:
            release.set()
        assert future.result(timeout=2) is None
    assert probe(CFG) == {"1": False}


@pytest.mark.parametrize("mode, commands", [
    ("trigger", [call(101, True), call(101, True)]),
    ("units", [call(101, 2)]),
])
def test_feeder_modes(device, mode, commands):
    device.set_value.return_value = {"dps": {"101": True}}
    feeder = TuyaFeeder("feeder", dict(CFG, dp=101, value_mode=mode))
    feeder.feed(2)
    assert device.set_value.call_args_list == commands
    device.set_sendRetryLimit.assert_called_once_with(0)


@pytest.mark.parametrize("failure", [None, {"Error": CFG["local_key"]}, TimeoutError(CFG["local_key"])])
def test_feeder_stops_on_ambiguous_result(device, failure):
    device.set_value.side_effect = [{"dps": {"3": True}}, failure, {}]
    feeder = TuyaFeeder("feeder", dict(CFG, value_mode="trigger"))
    with pytest.raises(DeviceError, match="勿直接补喂") as err:
        feeder.feed(3)
    assert CFG["local_key"] not in str(err.value)
    assert device.set_value.call_count == 2


def test_actual_sdk_does_not_retransmit_on_timeout(monkeypatch):
    pytest.importorskip("tinytuya")
    sock = Mock()
    sock.recv.side_effect = socket.timeout()
    monkeypatch.setattr(socket, "socket", Mock(return_value=sock))
    with pytest.raises(DeviceError, match="勿直接补喂"):
        TuyaFeeder("feeder", CFG).feed(1)
    sock.sendall.assert_called_once()


def test_sdk_32_polls_configured_points_without_discovery(monkeypatch):
    sdk = pytest.importorskip("tinytuya")
    status = Mock(return_value={"dps": {"2": True, "108": False, "122": 45}})
    monkeypatch.setattr(sdk.OutletDevice, "status", status)
    result = poll_switches({
        "a": TuyaSwitch("a", dict(CFG, version=3.2, dp=2)),
        "b": TuyaSwitch("b", dict(CFG, version=3.2, dp=108, power_dp=122)),
    })
    status.assert_called_once()
    assert result["b"]["power_w"] == 45
