"""MQTT 桥：订阅 ESP32 的读数 / 状态 / 事件，下发命令。依赖 paho-mqtt（1.x 或 2.x 均可）。"""
from __future__ import annotations

import json
import logging
import time
import uuid
from typing import Callable

log = logging.getLogger("gh.mqtt")


class MqttBridge:
    def __init__(self, cfg: dict, home_id: str,
                 on_telemetry: Callable[[str, dict], None],
                 on_status: Callable[[str, dict], None],
                 on_event: Callable[[str, dict], None]):
        import paho.mqtt.client as mqtt  # 延迟导入：模拟模式不需要

        self.cfg = cfg
        self.prefix = f"gh/{home_id}"
        self.default_node = cfg.get("node_id", "core1")
        self.on_telemetry, self.on_status, self.on_event = on_telemetry, on_status, on_event
        client_id = f"gh-hub-{uuid.uuid4().hex[:6]}"
        try:
            self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id)
        except AttributeError:  # paho-mqtt 1.x
            self.client = mqtt.Client(client_id=client_id)
        if cfg.get("username"):
            self.client.username_pw_set(cfg["username"], cfg.get("password") or None)
        self.client.on_connect = self._on_connect
        self.client.on_message = self._on_message
        self.client.reconnect_delay_set(1, 30)
        self.acks: dict[str, dict] = {}

    def start(self) -> None:
        self.client.connect_async(self.cfg.get("host", "localhost"), int(self.cfg.get("port", 1883)), keepalive=30)
        self.client.loop_start()

    def stop(self) -> None:
        self.client.loop_stop()
        self.client.disconnect()

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        log.info("MQTT connected: %s", reason_code)
        for t in ("telemetry", "status", "event", "ack"):
            client.subscribe(f"{self.prefix}/node/+/{t}", qos=1)

    def _on_message(self, client, userdata, msg):
        parts = msg.topic.split("/")
        if len(parts) < 5:
            return
        node, kind = parts[3], parts[4]
        if kind != "ack" and node != self.default_node:
            return
        if kind == "telemetry" and msg.retain:
            return  # 重连时的历史快照不能解除用水设备保护
        try:
            payload = json.loads(msg.payload.decode("utf-8") or "{}")
        except Exception:  # noqa: BLE001
            payload = {"raw": msg.payload.decode("utf-8", "replace")}
        if not isinstance(payload, dict):
            payload = {"value": payload}
        try:
            if kind == "telemetry":
                self.on_telemetry(node, payload)
            elif kind == "status":
                self.on_status(node, payload)
            elif kind == "event":
                self.on_event(node, payload)
            elif kind == "ack" and payload.get("id"):
                self.acks[payload["id"]] = payload
        except Exception:  # noqa: BLE001
            log.exception("handle %s failed", msg.topic)

    def send_cmd(self, cmd: dict, node: str | None = None) -> str:
        cmd = dict(cmd)
        cmd.setdefault("id", uuid.uuid4().hex[:8])
        topic = f"{self.prefix}/node/{node or self.default_node}/cmd"
        self.client.publish(topic, json.dumps(cmd), qos=1)
        return cmd["id"]

    def wait_ack(self, cmd_id: str, timeout_s: float = 3.0) -> dict | None:
        end = time.time() + timeout_s
        while time.time() < end:
            if cmd_id in self.acks:
                return self.acks.pop(cmd_id)
            time.sleep(0.05)
        return None

    def publish_state(self, state: dict) -> None:
        self.client.publish(f"{self.prefix}/hub/state", json.dumps(state, ensure_ascii=False), qos=0, retain=True)
