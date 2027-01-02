"""Single-owner, read-only Tuya 3.5 polling. Never use this session for control."""
from contextlib import ExitStack
from select import select
from time import monotonic
from typing import Any

from growinghome.devices.tuya import TuyaReadError, _check, _connection


DP_QUERY_NEW = 16
MAX_FRAMES = 5
MAX_IDLE = 15
MAX_LIFETIME = 300
COOLDOWN = 60


class _Unsupported(Exception):
    """Fall back to the original one-shot reader on a separate connection."""


class PollReader:
    """Own one authenticated socket and its driver lock until close()."""
    def __init__(self, enabled: bool):
        self.enabled = enabled is True
        self.reuses = 0
        self._stack = ExitStack()
        self._relay: Any = None
        self._socket: Any = None
        self._identity: tuple | None = None
        self._opened = self._last = self._retry_at = 0.0
        self._sequence = -1
        self._drops = 0

    def close(self):
        self._relay = self._socket = self._identity = None
        self._sequence = -1
        self._stack.close()

    def read(self, device, probe):
        now = monotonic()
        if (not self.enabled or now < self._retry_at or str(device.get("version")) != "3.5"
                or device.get("hub_token") or not device.get("local_key")):
            self.close()
            return probe(device)

        identity = (device.get("device_id"), device.get("ip"), device["local_key"])
        if (identity != self._identity or now - self._last >= MAX_IDLE
                or now - self._opened >= MAX_LIFETIME):
            self.close()
        reuse = self._relay is not None
        try:
            if reuse:
                # Queued bytes can be an old reply, a push or an EOF. Discard
                # the whole session before issuing any new query on it.
                if self._relay.socket is not self._socket or select([self._socket], [], [], 0)[0]:
                    self.close()
                    reuse = False
            if not reuse:
                self._relay = self._stack.enter_context(_connection(device))
                self._identity = identity
                self._opened = now
                if not all(hasattr(self._relay, attr) for attr in ("set_sendRetryLimit", "raw_sent", "raw_recv")):
                    raise _Unsupported()
                self._relay.set_socketPersistent(True)
            timeout = min(3.0, float(device.get("timeout_s", 5)))
            reply = device.get("poll_reply_s")
            # Allow extra time only for the one outstanding query. Opening
            # and authenticating a socket can already use multiple waits.
            if type(reply) not in (int, float) or not timeout < reply <= 4:
                reply = timeout
            raw = self._query(timeout, reply)
            self._last = monotonic()
            if reuse:
                self.reuses += 1
                self._drops = 0
            return raw
        except _Unsupported:
            self.close()
            self._retry_at = monotonic() + COOLDOWN
            return probe(device)
        except BaseException as exc:
            self.close()
            if reuse:
                self._drops += 1
                if self._drops >= 2:
                    self._retry_at = monotonic() + COOLDOWN
                    self._drops = 0
            if not isinstance(exc, Exception) or isinstance(exc, TuyaReadError):
                raise
            # The SDK may include credentials and packet contents in errors.
            reason = "timeout" if isinstance(exc, TimeoutError) else "connect"
            raise TuyaReadError("设备状态读取失败", reason) from None

    def _query(self, timeout, reply_timeout):
        relay = self._relay
        relay.set_socketTimeout(timeout)
        previous = relay.raw_sent
        sent = relay.status(nowait=True)
        if sent is not None:
            _check(sent, reading=True)
            raise _Unsupported()
        if (not relay.raw_sent or relay.raw_sent is previous
                or relay.raw_sent.cmd != DP_QUERY_NEW or relay.raw_sent.prefix != 0x6699):
            raise _Unsupported()
        if relay.socket is None or (self._socket is not None and relay.socket is not self._socket):
            raise TuyaReadError("读取连接已变化", "connect")
        self._socket = relay.socket
        # No implicit reconnect after the initial authenticated send. A
        # missing reply must retire this socket before the next poll.
        relay.set_socketRetryLimit(0)
        deadline = monotonic() + reply_timeout
        for index in range(MAX_FRAMES):
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            relay.set_socketTimeout(remaining)
            previous_frames = relay.raw_recv
            reply = relay.receive()
            if relay.socket is not self._socket:
                raise TuyaReadError("读取连接已变化", "connect")
            if not relay.raw_recv:
                # A STATUS-only device will use the entire deadline on the
                # receive after its push. It needs the compatibility path.
                if index:
                    raise _Unsupported()
                raise TuyaReadError("设备响应超时", "timeout")
            if monotonic() >= deadline:
                raise TuyaReadError("设备响应超时", "timeout")
            if relay.raw_recv is previous_frames or len(relay.raw_recv) != 1:
                raise _Unsupported()
            frame = relay.raw_recv[0]
            if frame.prefix != 0x6699 or frame.crc_good is not True or frame.retcode != 0:
                raise TuyaReadError("设备回复无效", "decode")
            if frame.cmd in (8, 9):  # Ignore pushes and heartbeat responses.
                continue
            if frame.cmd != DP_QUERY_NEW:
                raise _Unsupported()
            if not frame.payload:
                continue
            # 3.5 uses a device-wide increasing counter, not the outgoing
            # request number. Allow gaps but reject duplicates and reversals.
            if type(frame.seqno) is not int or frame.seqno <= self._sequence:
                raise _Unsupported()
            data = _check(reply, reading=True)
            dps = data.get("dps")
            if "invalid_json" in data or not isinstance(dps, dict) or not dps:
                raise TuyaReadError("设备未返回有效数据点", "no_data")
            self._sequence = frame.seqno
            return {str(dp): value for dp, value in dps.items()}
        raise _Unsupported()
