"""Recover a paired Tuya address only between ordinary read cycles."""
from growinghome.devices.base import DeviceError


class TuyaReconnect:
    def __init__(self, pairing):
        # The heater Hub independently pins an address. Never bypass that
        # binding or use a legacy protocol to authenticate a new address.
        self.enabled = (str(pairing.get("version")) == "3.5" and not pairing.get("hub_token")
                        and bool(pairing.get("local_key")))
        self.failures = 0
        self.next_attempt = 0.0

    def read_ok(self):
        self.failures = 0

    def read_failed(self, device, error, now, verify):
        if not self.enabled or not isinstance(error, (DeviceError, OSError)):
            self.failures = 0
            return None
        self.failures += 1
        if self.failures < 3 or now < self.next_attempt:
            return None
        self.next_attempt = now + 60
        try:
            from unit_lan import rediscover_tuya

            pairing = {key: device[key] for key in ("device_id", "ip", "version")}
            ip = rediscover_tuya(pairing)
            if not ip or ip == device["ip"]:
                return None
            # Discovery gives a hint only. Require a fresh authenticated
            # read with the original device ID, local key and DP mapping.
            candidate = dict(device, ip=ip)
            if verify(candidate):
                self.read_ok()
                return candidate
        except Exception:
            # Keep retrying the previous address. Never expose SDK details,
            # credentials or broadcast payloads to the collector log.
            pass
        return None
