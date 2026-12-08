"""Transport checks using memory TLS, a fake MQTT session and real signed journals."""
from pathlib import Path
import subprocess
import sys
import json
import sqlite3
import ssl
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import mqtt_bridge
from mqtt_bridge import Bridge, encoded
from signed_message import pack, unpack

NOW = 1796659200000
KEY = "mqtt-simulator-unit-test"
PREFIX = "gh/demo/gw-hollow"
SENSOR = PREFIX + "/sensor-room"
MEAL = "juniper-2026-12-07-meal"


@pytest.fixture
def settings(tmp_path, monkeypatch):
    monkeypatch.setattr(mqtt_bridge, "now_ms", lambda: NOW)
    return {"GH_SITE_ID": "demo", "GH_GATEWAY_ID": "gw-hollow", "GH_GATEWAY_KEY": KEY,
            "GH_CONNECTION_ID": "conn-123", "GH_MQTT_PORT": "18883",
            "GH_GATEWAY_JOURNAL": str(tmp_path / "fleet-gw-hollow.sqlite")}


def frame(command=False, fault="none"):
    base = {"site_id": "demo", "gateway_id": "gw-hollow", "version": 1,
            "issued_ms": NOW - 1000, "expires_ms": NOW + 86400000}
    cfg = {**base, "topic": PREFIX + "/config", "habitat_id": "hollow", "pet": "juniper",
           "maintenance": False, "streams": [],
           "devices": [{"id": "sensor-room", "type": "sensor", "capabilities": ["env.read"]},
                       {"id": "meal-bin", "type": "feeder", "capabilities": ["feed.dispense"]}]}
    plan = {**base, "topic": PREFIX + "/schedule",
            "meals": [{"id": MEAL, "pet": "juniper", "day": "2026-12-07",
                       "device_id": "meal-bin", "due_ms": NOW, "preparation": "automatic"}]}
    request = {"request_id": "probe-1", "config": pack(cfg, KEY), "plan": pack(plan, KEY),
               "fault": fault, "remaining_g": 450, "capacity_g": 1000}
    if command:
        request["command"] = pack({"topic": SENSOR + "/cmd", "version": 1,
                                   "command_id": "test-environment", "capability": "env.read",
                                   "params": {}, "expires_at": NOW + 15000}, KEY)
    return request


def connected(settings):
    bridge = Bridge(settings)
    client = Mock()
    client.subscribe.return_value = (0, 47)
    bridge.on_connect(client, None, None, SimpleNamespace(is_failure=False), None)
    return bridge, client


def test_ready_requires_both_subscriptions_and_reconnect_is_quiet(settings, capsys):
    bridge, client = connected(settings)
    client.subscribe.assert_called_once_with([(PREFIX + "/config", 1), (PREFIX + "/+/cmd", 1)])
    bridge.on_subscribe(client, None, 46, [1, 1], None)
    assert capsys.readouterr().out == ""
    bridge.on_subscribe(client, None, 47, [1, 1], None)
    assert capsys.readouterr().out == "READY\n"
    bridge.on_disconnect(client, None, None, None, None)
    bridge.on_connect(client, None, None, SimpleNamespace(is_failure=False), None)
    bridge.on_subscribe(client, None, 47, [1, 1], None)
    assert capsys.readouterr().out == ""
    assert client.subscribe.call_count == 2
    refused, _ = connected(settings)
    refused.on_subscribe(client, None, 47, [1, 128], None)
    assert refused.failed and refused.stopping.is_set() and not refused.ready
    assert capsys.readouterr().out == ""


def test_outer_signature_route_and_nested_signature_all_precede_any_action(settings):
    bridge, client = connected(settings)
    cmd = frame(True)
    damaged = {**cmd, "command": {**cmd["command"], "sig": "0" * 64}}
    for topic, payload in [
        (PREFIX + "/config", encoded(cmd, KEY)),
        (SENSOR + "/cmd", encoded(frame(), KEY)),
        (PREFIX + "/meal-bin/cmd", encoded(cmd, KEY)),
        ("gh/demo/foreign/sensor-room/cmd", encoded(cmd, KEY)),
        (SENSOR + "/cmd", encoded(cmd, "wrong-key")),
        (SENSOR + "/cmd", encoded(damaged, KEY)),
        (SENSOR + "/cmd", encoded({**cmd, "request_id": "../invalid"}, KEY)),
        (SENSOR + "/cmd", encoded({**cmd, "now": NOW}, KEY)),
        (SENSOR + "/cmd", b"not-valid-json"),
        (SENSOR + "/cmd", b"\xff"),
    ]:
        bridge.on_message(client, None, SimpleNamespace(topic=topic, payload=payload, retain=False))
    assert not bridge.receive(SENSOR + "/cmd", encoded(cmd, KEY), retained=True)
    assert not client.publish.called
    assert not bridge.journal.exists()


def test_correlated_frames_retain_only_status_and_retry_acks(settings):
    bridge, client = connected(settings)
    msg = SimpleNamespace(topic=SENSOR + "/cmd", payload=encoded(frame(True), KEY), retain=False)
    for _ in range(2):
        bridge.on_message(client, None, msg)
    packets = client.publish.call_args_list
    assert len(packets) == 8
    for n, call in enumerate(packets):
        topic, payload = call.args
        body = unpack(json.loads(payload), KEY)
        inner = unpack(body["message"], KEY)
        assert body["index"] == n % 4 and body["total"] == 4 and body["request_id"] == "probe-1"
        assert inner["topic"] == topic and inner["seq"] == n + 1
        assert call.kwargs == {"qos": 1, "retain": topic == PREFIX + "/status"}
        if n % 4 == 3:
            assert topic == SENSOR + "/ack" and inner["status"] == "ok"
    with sqlite3.connect(bridge.journal) as db:
        assert db.execute("select count(*) from fleet_commands").fetchone()[0] == 1
        assert db.execute("select count(*) from actions").fetchone()[0] == 0


@pytest.mark.parametrize("fault", ["none", "offline", "jam", "leak", "stream_down", "absent"])
def test_offline_tick_never_clears_cached_fault_or_executes_an_online_meal(settings, fault):
    bridge, client = connected(settings)
    assert bridge.receive(PREFIX + "/config", encoded(frame(), KEY))
    assert bridge.receive(PREFIX + "/config", encoded(frame(fault=fault), KEY))
    bridge.check_offline()
    with sqlite3.connect(bridge.journal) as db:
        assert not db.execute("select * from actions").fetchall()
    bridge.on_disconnect(client, None, None, None, None)
    bridge.check_offline()
    # Restart without a transport. A persisted veto must still win.
    Bridge(settings).check_offline()
    with sqlite3.connect(bridge.journal) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == int(fault == "none")
    bridge.on_connect(client, None, None, SimpleNamespace(is_failure=False), None)
    responses = bridge.receive(PREFIX + "/config", encoded(frame(), KEY))
    evidence = [unpack(unpack(json.loads(body), KEY)["message"], KEY)
                for topic, body, _ in responses if topic.endswith("/event")]
    assert [e["command_id"] for e in evidence if e["kind"] == "offline_meal"] == (
        [MEAL] if fault == "none" else [])


def tls_files(root):
    """Use the same disposable CA and peer identities as the local broker."""
    generator = Path(__file__).resolve().parents[2] / "infra/checks/fleet-certs.py"
    subprocess.run([sys.executable, generator, root, "gw-hollow"], check=True, timeout=10)
    ca = str(root / "ca.crt")
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(root / "server.crt", root / "server.key")
    server.verify_mode = ssl.CERT_REQUIRED
    server.load_verify_locations(cafile=ca)
    return {"GH_MQTT_CA": ca, "GH_MQTT_CERT": str(root / "edge-gw-hollow.crt"),
            "GH_MQTT_KEY": str(root / "edge-gw-hollow.key")}, server


def handshake(client_context, server_context, host):
    c_in, c_out, s_in, s_out = [ssl.MemoryBIO() for _ in range(4)]
    client = client_context.wrap_bio(c_in, c_out, server_hostname=host)
    server = server_context.wrap_bio(s_in, s_out, server_side=True)
    for _ in range(20):
        finished = 0
        for peer, outgoing, incoming in [(client, c_out, s_in), (server, s_out, c_in)]:
            try:
                peer.do_handshake()
                finished += 1
            except ssl.SSLWantReadError:
                pass
            if outgoing.pending:
                incoming.write(outgoing.read())
        if finished == 2:
            return server.getpeercert()
    raise AssertionError("TLS handshake did not complete")


def test_mtls_ip_verification_signed_will_and_clean_stop(tmp_path, settings, monkeypatch):
    paths, server = tls_files(tmp_path)
    env = {**settings, **paths, "GH_MQTT_HOST": "untrusted.invalid"}
    bridge = Bridge(env)
    client = Mock()
    constructor = Mock(return_value=client)
    monkeypatch.setattr(mqtt_bridge, "LoopbackClient", constructor)
    bridge.client(env)
    assert constructor.call_args.kwargs["client_id"] == "edge-gw-hollow"
    tls = client.tls_set_context.call_args.args[0]
    assert tls.verify_mode == ssl.CERT_REQUIRED and tls.check_hostname
    assert tls.minimum_version >= ssl.TLSVersion.TLSv1_2
    assert handshake(tls, server, "127.0.0.1")["subject"][0][0][1] == "edge-gw-hollow"
    with pytest.raises(ssl.SSLCertVerificationError):
        handshake(tls, server, "127.0.0.2")
    topic, payload = client.will_set.call_args.args
    assert topic == PREFIX + "/status"
    assert client.will_set.call_args.kwargs == {"qos": 1, "retain": True}
    assert unpack(json.loads(payload), KEY) == {"will": True, "site_id": "demo",
                                               "gateway_id": "gw-hollow", "connection_id": "conn-123"}
    client.loop_start.return_value = 0
    bridge.stopping.set()
    assert bridge.run(client) == 0
    client.connect_async.assert_called_once_with("127.0.0.1", 18883, keepalive=10, bind_address="127.0.0.1")
    client.disconnect.assert_called_once()
    client.loop_stop.assert_called_once()
