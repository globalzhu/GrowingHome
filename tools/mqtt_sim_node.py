"""虚拟 ESP32 节点：按真实固件的 MQTT 协议发送读数，用来在硬件到货前测试 Hub 的 MQTT 链路。

用法：pip install paho-mqtt
      python tools/mqtt_sim_node.py --host 192.168.1.10 [--leak] [--level-low]
"""
from __future__ import annotations

import argparse
import json
import math
import random
import time

import paho.mqtt.client as mqtt


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="localhost")
    ap.add_argument("--port", type=int, default=1883)
    ap.add_argument("--home", default="home1")
    ap.add_argument("--node", default="core1")
    ap.add_argument("--interval", type=float, default=10)
    ap.add_argument("--leak", action="store_true")
    ap.add_argument("--level-low", action="store_true")
    args = ap.parse_args()

    base = f"gh/{args.home}/node/{args.node}"
    try:
        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"sim-{args.node}")
    except AttributeError:
        c = mqtt.Client(client_id=f"sim-{args.node}")
    c.will_set(f"{base}/status", json.dumps({"state": "offline"}), qos=1, retain=True)

    def on_message(client, userdata, msg):
        cmd = json.loads(msg.payload or b"{}")
        print("cmd:", cmd)
        client.publish(f"{base}/ack", json.dumps({"id": cmd.get("id"), "ok": True, "msg": "sim"}))

    c.on_message = on_message
    c.connect(args.host, args.port, 30)
    c.subscribe(f"{base}/cmd", qos=1)
    c.publish(f"{base}/status", json.dumps({"state": "online", "fw": "sim", "ip": "0.0.0.0"}), qos=1, retain=True)
    c.loop_start()
    t0 = time.time()
    try:
        while True:
            t = time.time() - t0
            water = 25.5 + 0.3 * math.sin(t / 600)
            payload = {
                "node": args.node, "fw": "sim", "uptime": int(t), "rssi": -55,
                "water_temp_1": round(water + random.gauss(0, 0.03), 2),
                "water_temp_2": round(water + random.gauss(0, 0.03) + 0.05, 2),
                "air_temp": round(26 + random.gauss(0, 0.1), 2), "air_humidity": round(68 + random.gauss(0, 1), 1),
                "bask_temp": round(33 + random.gauss(0, 0.3), 2), "uv_index": 2.4, "tds": 210, "turbidity_v": 4.0,
                "ph": None, "level_low": args.level_low, "level_high": False, "leak": args.leak, "weight_g": None,
                "relay": {"fan": False, "aux": False},
            }
            c.publish(f"{base}/telemetry", json.dumps(payload))
            print("sent", payload["water_temp_1"])
            time.sleep(args.interval)
    except KeyboardInterrupt:
        c.publish(f"{base}/status", json.dumps({"state": "offline"}), qos=1, retain=True)


if __name__ == "__main__":
    main()
