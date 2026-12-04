"""设备驱动基类与 HTTP 小工具。"""
from __future__ import annotations

import json
import urllib.parse
import urllib.request


class DeviceError(RuntimeError):
    pass


def http_get_json(url: str, timeout: float = 5.0) -> dict:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            body = resp.read().decode("utf-8") or "{}"
            return json.loads(body)
    except Exception as e:  # noqa: BLE001
        raise DeviceError(f"{url}: {e}") from e


def q(s: str) -> str:
    return urllib.parse.quote(s, safe="")


class Switch:
    kind = "switch"
    driver = "base"

    def __init__(self, name: str, cfg: dict):
        self.name = name
        self.cfg = cfg

    def set(self, on: bool) -> None:
        raise NotImplementedError

    def get(self) -> bool | None:
        return None

    def describe(self) -> dict:
        return {"name": self.name, "kind": self.kind, "driver": self.driver, "label": self.cfg.get("label", self.name)}


class Feeder:
    kind = "feeder"
    driver = "base"

    def __init__(self, name: str, cfg: dict):
        self.name = name
        self.cfg = cfg

    def feed(self, units: int) -> None:
        raise NotImplementedError

    def describe(self) -> dict:
        return {"name": self.name, "kind": self.kind, "driver": self.driver, "label": self.cfg.get("label", self.name)}
