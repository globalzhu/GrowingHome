"""Recovery for the unit collectors' independent cloud and Tuya connections."""
import math
from time import monotonic
from urllib.error import HTTPError, URLError

from growinghome.devices.base import DeviceError
from growinghome.devices.tuya import TuyaReadError


POLL_SECONDS = 5


def report_failure(error, failures, elapsed):
    """Return a redacted issue and the delay before the next *new* sample."""
    if isinstance(error, HTTPError):
        if 400 <= error.code < 500 and error.code not in (408, 409):
            # Credentials, installation, rate limits, etc. cannot be fixed by
            # a fresh sample. Always wait after the rejection in these cases.
            pauses = (POLL_SECONDS, 10, 20, 30)
            return f"云端拒绝上报（HTTP {error.code}）", pauses[min(failures, len(pauses)) - 1]
        issue = f"云端上报失败（HTTP {error.code}）"
    else:
        reason = error.reason if isinstance(error, URLError) else error
        issue = "云端上报失败（超时）" if isinstance(reason, TimeoutError) else "云端上报失败"
    # A slow upload may itself cause a stale-sample 409. Count all the time
    # spent waiting towards the poll interval. Back off on prolonged outages.
    intervals = (POLL_SECONDS, POLL_SECONDS, POLL_SECONDS, 10, 20, 30)
    return issue, max(0, intervals[min(failures, len(intervals)) - 1] - elapsed)


class TuyaReconnect:
    def __init__(self, pairing):
        # The heater Hub independently pins an address. Never bypass that
        # binding or use a legacy protocol to authenticate a new address.
        self.enabled = (str(pairing.get("version")) == "3.5" and not pairing.get("hub_token")
                        and bool(pairing.get("local_key")))
        self.failures = 0
        self.next_attempt = 0.0
        self.poll_started = 0.0
        self.recent_until = 0.0

    def poll_config(self, device):
        # The 3.5 handshake can wait twice for a reply. Bound individual
        # waits on routine reads only, never the control or safety paths.
        # A persistently slow device still gets its original timeout.
        self.poll_started = monotonic()
        if not self.enabled or self.failures >= 3:
            return device
        timeout = float(device.get("timeout_s", 5))
        if math.isfinite(timeout) and timeout > 2:
            return dict(device, timeout_s=2)
        return device

    def read_delay(self, error, fallback):
        if not self.failures or not isinstance(error, TuyaReadError) or error.reason not in (
                "connect", "offline", "timeout", "session"):
            return fallback
        if self.failures <= 2:
            return 0.4 if self.failures == 1 else 2
        # During a brief interruption keep the ordinary polling cadence.
        # Account for time already spent waiting on the device and discovery.
        # Only an authenticated read can renew this window.
        now = monotonic()
        if now < self.recent_until:
            return max(0.4, POLL_SECONDS - (now - self.poll_started))
        return fallback

    def read_ok(self):
        self.failures = 0
        self.recent_until = monotonic() + 60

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
