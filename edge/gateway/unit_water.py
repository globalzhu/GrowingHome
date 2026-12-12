"""Forward fresh USB readings from one installed DS18B20. Requires pyserial."""
import argparse
import json
import math
import os
from pathlib import Path
import re
import time
from urllib import error, request

from unit_camera import NoRedirect, ingest_endpoint


def read_probe(line):
    match = re.fullmatch(rb"probe_1_c=(-?\d{1,3}\.\d{1,3})", line.strip())
    if match:
        celsius = float(match[1])
        if math.isfinite(celsius) and -55 <= celsius <= 125:
            return celsius
    return None


def collect(config, state):
    import serial

    endpoint = ingest_endpoint(config["endpoint"]) + "/water"
    client = request.build_opener(NoRedirect)
    headers = {"Authorization": "Bearer " + config["key"], "Content-Type": "application/json"}
    with serial.Serial(port=None, baudrate=115200, timeout=2) as port:
        port.dtr = False
        port.rts = False
        port.port = config["serial_port"]
        port.open()
        port.reset_input_buffer()
        while True:
            celsius = read_probe(port.readline(256))
            if celsius is None:
                continue
            sample = {"asset": config["water_asset"], "at": int(time.time() * 1000), "celsius": celsius}
            body = json.dumps(sample).encode()
            tmp = state.with_suffix(".tmp")
            tmp.write_bytes(body)
            tmp.replace(state)
            try:
                with client.open(request.Request(endpoint, body, headers, method="PUT"), timeout=5):
                    pass
            except error.HTTPError as exc:
                if exc.code in (401, 403):
                    raise PermissionError("Unit sensor authorization expired") from None
                # No replay of old samples after outages.
            except (OSError, TimeoutError):
                pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        parser.error("Expected a private config (0600)")
    os.umask(0o077)
    config = json.loads(args.config.read_text())
    while True:
        try:
            collect(config, Path(config["water_state"]))
        except PermissionError:
            raise
        except OSError:
            time.sleep(3)
