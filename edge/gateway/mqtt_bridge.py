"""Loopback-only mTLS transport for the signed GrowingHome simulator."""
import json
import os
from pathlib import Path
import signal
import ssl
import sys
import threading
import time

import paho.mqtt.client as mqtt

from fleet import process
from fleet_state import COMMAND_ID, check, exact, identifier
from schedule import run_offline
from signed_message import pack, unpack

HOST = "127.0.0.1"


def now_ms():
    return time.time_ns() // 1_000_000


def encoded(body, key):
    return json.dumps(pack(body, key), separators=(",", ":")).encode()


class LoopbackClient(mqtt.Client):
    # Paho also honors system MQTT proxies when PySocks is installed. A
    # simulator connection must never leave the loopback interface.
    def _get_proxy(self):
        return None


class Bridge:
    def __init__(self, env):
        self.site = env["GH_SITE_ID"]
        self.gateway = env["GH_GATEWAY_ID"]
        self.journal = Path(env["GH_GATEWAY_JOURNAL"])
        self.key = env["GH_GATEWAY_KEY"]
        self.connection = env["GH_CONNECTION_ID"]
        self.port = int(env["GH_MQTT_PORT"])
        check(identifier(self.site) and identifier(self.gateway) and self.key)
        check(COMMAND_ID.fullmatch(self.connection) and 0 < self.port < 65536)
        self.prefix = f"gh/{self.site}/{self.gateway}"
        self.status = self.prefix + "/status"
        self.subscriptions = [(self.prefix + "/config", 1), (self.prefix + "/+/cmd", 1)]
        self.subscription = None
        self.ready = False
        self.online = False
        self.fault = "none"
        self.stopping = threading.Event()
        self.lock = threading.Lock()
        self.failed = False

    def client(self, env):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_verify_locations(cafile=env["GH_MQTT_CA"])
        context.load_cert_chain(env["GH_MQTT_CERT"], env["GH_MQTT_KEY"])
        client = LoopbackClient(mqtt.CallbackAPIVersion.VERSION2, client_id="edge-" + self.gateway,
                                clean_session=True, protocol=mqtt.MQTTv311)
        client.tls_set_context(context)
        will = {"will": True, "site_id": self.site, "gateway_id": self.gateway,
                "connection_id": self.connection}
        client.will_set(self.status, encoded(will, self.key), qos=1, retain=True)
        client.reconnect_delay_set(min_delay=1, max_delay=5)
        client.on_connect = self.on_connect
        client.on_subscribe = self.on_subscribe
        client.on_disconnect = self.on_disconnect
        client.on_message = self.on_message
        return client

    def on_connect(self, client, _userdata, _flags, reason, _properties):
        if reason.is_failure or self.stopping.is_set():
            return
        with self.lock:
            self.online = True
            rc, self.subscription = client.subscribe(self.subscriptions)
            if rc != mqtt.MQTT_ERR_SUCCESS:
                self.failed = True
                self.stopping.set()

    def on_subscribe(self, _client, _userdata, mid, reasons, _properties):
        if self.subscription != mid or self.stopping.is_set():
            return
        if len(reasons) != len(self.subscriptions) or any(code != 1 for code in reasons):
            self.failed = True
            self.stopping.set()
            return
        if not self.ready:
            self.ready = True
            print("READY", flush=True)

    def on_disconnect(self, _client, _userdata, _flags, _reason, _properties):
        with self.lock:
            self.online = False
            self.subscription = None

    def receive(self, topic, payload, retained=False):
        # The outer MAC binds sensor fixtures and request correlation. The
        # nested MACs and actual broker topic independently bind the route.
        try:
            wire = json.loads(payload.decode("utf-8"))
            request = unpack(wire, self.key)
            command = "command" in request
            exact(request, "request_id config plan fault remaining_g capacity_g" +
                  (" refill_ms" if "refill_ms" in request else "") +
                  (" command" if command else ""))
            rid = request.pop("request_id")
            check(isinstance(rid, str) and COMMAND_ID.fullmatch(rid))
            config = unpack(request["config"], self.key)
            check(config.get("topic") == self.prefix + "/config")
            if command:
                check(not retained)
                cmd = unpack(request["command"], self.key)
                check(cmd.get("topic") == topic and topic.startswith(self.prefix + "/")
                      and topic.endswith("/cmd"))
            else:
                check(topic == config["topic"])
            with self.lock:
                if self.stopping.is_set() or not self.online:
                    return []
                batch = process(request, self.key, self.journal, self.site, self.gateway, now_ms())
                messages = batch["messages"]
                if messages:
                    self.fault = request["fault"]
            output = []
            for index, message in enumerate(messages):
                destination = unpack(message, self.key)["topic"]
                check(destination.startswith(self.prefix + "/"))
                frame = {"request_id": rid, "index": index, "total": len(messages),
                         "message": message}
                output.append((destination, encoded(frame, self.key), destination == self.status))
            return output
        except (ValueError, UnicodeError, RecursionError, OverflowError):
            # Never acknowledge an unauthenticated packet or log its contents.
            return []

    def on_message(self, client, _userdata, message):
        for topic, payload, retain in self.receive(message.topic, message.payload, message.retain):
            client.publish(topic, payload, qos=1, retain=retain)

    def check_offline(self):
        # run_offline also reads the persisted fault, maintenance and version
        # under the journal lock, including after a process restart.
        with self.lock:
            if not self.online and not self.stopping.is_set() and self.journal.is_file():
                run_offline(self.journal, self.key, self.site, self.gateway, self.fault, now_ms())

    def run(self, client):
        client.connect_async(HOST, self.port, keepalive=10, bind_address=HOST)
        if client.loop_start() != mqtt.MQTT_ERR_SUCCESS:
            return 1
        try:
            while not self.stopping.wait(1):
                self.check_offline()
        finally:
            client.disconnect()
            client.loop_stop()
        return int(self.failed)


def main():
    try:
        bridge = Bridge(os.environ)
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: bridge.stopping.set())
        return bridge.run(bridge.client(os.environ))
    except (KeyError, ValueError, OSError, OverflowError):
        print("Could not start the local MQTT simulator. Check the TLS files and gateway settings.",
              file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
