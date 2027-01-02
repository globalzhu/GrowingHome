"""No network or paired hardware. Exercise the driver lock and scripted SDK frames."""
from pathlib import Path
import sys
from types import SimpleNamespace
from typing import Any
import unittest
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hub"))
from unit_reader import COOLDOWN, MAX_FRAMES, MAX_IDLE, MAX_LIFETIME, PollReader, TuyaReadError


DEVICE = dict(device_id="fixture", ip="192.168.99.3", local_key="private-localkey", version=3.5, timeout_s=2)


def frame(command=16, seq=12, **fields):
    return SimpleNamespace(**dict(dict(cmd=command, seqno=seq, retcode=0, payload=b"data",
                                       prefix=0x6699, crc_good=True), **fields))


def reader_device(*replies):
    sdk = Mock(socket=object(), raw_sent=None, raw_recv=[])
    stream = iter(replies)

    def send(*, nowait):
        assert nowait
        sdk.raw_sent = frame(seq=1)

    def receive():
        incoming, result = next(stream)
        sdk.raw_recv = [] if incoming is None else [incoming]
        return result

    sdk.status.side_effect = send
    sdk.receive.side_effect = receive
    return sdk


class ReaderTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("socket.socket", side_effect=AssertionError("unexpected device connection")))
        self.driver = self.enterContext(patch("growinghome.devices.tuya.tinytuya"))
        self.clock = self.enterContext(patch("unit_reader.monotonic", return_value=100))
        self.ready = self.enterContext(patch("unit_reader.select", return_value=([], [], [])))
        self.reader = PollReader(True)
        self.addCleanup(self.reader.close)
        self.probe = Mock(return_value={"1": False})

    def read(self, **changes):
        return self.reader.read(dict(DEVICE, **changes), self.probe)

    def test_only_explicit_standalone_35_uses_the_new_reader(self):
        config_values: tuple[Any, ...] = (False, 1, "yes", None)
        for enabled in config_values:
            self.assertEqual(PollReader(enabled).read(DEVICE, self.probe), {"1": False})
        for change in (dict(version="3.4"), dict(hub_token="fixture"), dict(local_key="")):
            self.assertEqual(self.read(**change), {"1": False})
        self.assertEqual(self.probe.call_count, 7)
        self.driver.OutletDevice.assert_not_called()

    def test_only_new_query_frames_count_even_with_status_push_ack_and_heartbeat(self):
        sdk = reader_device(
            (frame(), {"dps": {1: True, 4: True}}),
            (frame(8), {"dps": {"1": True, "4": True}}),
            (frame(9, payload=b""), None),
            (frame(payload=b""), None),
            (frame(seq=19), {"dps": {"1": False}}))
        self.driver.OutletDevice.return_value = sdk
        self.assertEqual(self.read(), {"1": True, "4": True})
        self.assertEqual(self.reader.reuses, 0)
        self.clock.return_value += 5
        self.assertEqual(self.read(), {"1": False})
        self.assertEqual(self.reader.reuses, 1)
        self.driver.OutletDevice.assert_called_once()
        self.assertEqual(sdk.status.call_args_list, [call(nowait=True)] * 2)
        self.assertEqual(sdk.set_socketPersistent.call_args_list, [call(False), call(True)])
        sdk.set_sendRetryLimit.assert_called_once_with(0)
        self.assertEqual(sdk.set_socketRetryLimit.call_args_list, [call(1), call(0), call(0)])
        sdk.cached_status.assert_not_called()
        sdk.set_status.assert_not_called()
        sdk.set_value.assert_not_called()
        self.probe.assert_not_called()
        self.reader.close()
        self.reader.close()
        sdk.close.assert_called_once()

    def test_close_releases_device_lock_and_subsequent_read_reopens(self):
        first, second = [reader_device((frame(), {"dps": {"1": on}})) for on in (True, False)]
        self.driver.OutletDevice.side_effect = [first, second]
        self.assertEqual(self.read(), {"1": True})
        self.reader.close()
        first.close.assert_called_once()
        self.assertEqual(self.read(timeout_s=0.01), {"1": False})
        self.assertEqual(self.reader.reuses, 0)

    def test_extra_reply_time_is_bounded_and_never_applied_to_the_handshake(self):
        for override in (4, None, 0, True, 9, "4", float("nan")):
            with self.subTest(override=override):
                self.reader.close()
                sdk = reader_device()
                self.driver.OutletDevice.return_value = sdk

                def send(*, nowait):
                    self.assertTrue(nowait)
                    self.assertEqual(sdk.set_socketTimeout.call_args, call(2))
                    sdk.raw_sent = frame()

                def receive():
                    self.assertEqual(sdk.set_socketTimeout.call_args, call(4 if override == 4 else 2))
                    self.clock.return_value += 3
                    sdk.raw_recv = [frame()]
                    return {"dps": {"1": True}}

                sdk.status.side_effect = send
                sdk.receive.side_effect = receive
                if override == 4:
                    self.assertEqual(self.read(poll_reply_s=override), {"1": True})
                else:
                    with self.assertRaises(TuyaReadError):
                        self.read(poll_reply_s=override)
                sdk.status.assert_called_once()
                sdk.set_status.assert_not_called()
                self.probe.assert_not_called()

    def test_push_does_not_restart_extended_reply_deadline(self):
        sdk = reader_device((frame(8), {"dps": {"1": True}}), (frame(), {"dps": {"1": False}}))
        self.driver.OutletDevice.return_value = sdk
        receive = sdk.receive.side_effect

        def slow_receive():
            self.clock.return_value += 2.1
            return receive()

        sdk.receive.side_effect = slow_receive
        with self.assertRaises(TuyaReadError):
            self.read(poll_reply_s=4)
        self.assertAlmostEqual(sdk.set_socketTimeout.call_args.args[0], 1.9)
        sdk.status.assert_called_once()
        sdk.close.assert_called_once()
        self.probe.assert_not_called()

    def test_idle_age_identity_change_and_queued_bytes_discard_connection(self):
        for reason in ("idle", "age", "ip", "key", "queued"):
            with self.subTest(reason=reason):
                self.reader.close()
                first, second = [reader_device((frame(), {"dps": {"1": on}})) for on in (True, False)]
                self.driver.OutletDevice.side_effect = [first, second]
                self.assertEqual(self.read(), {"1": True})
                changes = {}
                if reason == "idle":
                    self.clock.return_value += MAX_IDLE
                elif reason == "age":
                    self.clock.return_value += MAX_LIFETIME
                    self.reader._last = self.clock.return_value
                elif reason == "ip":
                    changes = dict(ip="192.168.99.9")
                elif reason == "key":
                    changes = dict(local_key="new-private-key!")
                else:
                    self.ready.return_value = ([first.socket], [], [])
                self.assertEqual(self.read(**changes), {"1": False})
                first.close.assert_called_once()
                first.status.assert_called_once()
        self.assertEqual(self.reader.reuses, 0)

    def test_bad_auth_or_malformed_response_drops_the_session(self):
        for incoming, result in [
            (frame(crc_good=False), {"dps": {"1": True}}), (frame(prefix=0x55AA), {"dps": {"1": True}}),
            (frame(retcode=5), {"dps": {"1": True}}), (frame(), {"Err": "914", "dps": {"1": True}}),
            (frame(), {"invalid_json": b"private", "dps": {"1": True}}), (frame(), {"dps": {}}),
            (frame(), None), (None, None),
        ]:
            with self.subTest(incoming=incoming):
                sdk = reader_device((incoming, result))
                self.driver.OutletDevice.return_value = sdk
                with self.assertRaises(TuyaReadError):
                    self.read()
                sdk.close.assert_called_once()
        self.probe.assert_not_called()

    def test_status_only_responder_uses_new_short_reads_until_cooldown_ends(self):
        first = reader_device((frame(8), {"dps": {"1": True}}), (None, None))
        receive = first.receive.side_effect

        def wait_for_reply():
            result = receive()
            if not first.raw_recv:
                self.clock.return_value += DEVICE["timeout_s"]
            return result

        first.receive.side_effect = wait_for_reply
        second = reader_device((frame(), {"dps": {"1": True}}))
        self.driver.OutletDevice.side_effect = [first, second]
        self.probe.side_effect = lambda _: {"1": not first.close.called}
        self.assertEqual(self.read(), {"1": False})
        self.clock.return_value += COOLDOWN - 1
        self.assertEqual(self.read(), {"1": False})
        self.clock.return_value += 1
        self.assertEqual(self.read(), {"1": True})
        self.assertEqual(self.probe.call_count, 2)
        self.assertEqual(self.reader.reuses, 0)

    def test_unexpected_command_and_duplicate_sequence_cannot_be_promoted(self):
        for reason in ("request", "control", "seq", "flood"):
            with self.subTest(reason=reason):
                self.clock.return_value += COOLDOWN
                data = {"dps": {"1": True}}
                replies = [(frame(), data), (frame(13 if reason == "control" else 16), data)]
                if reason == "flood":
                    replies = [(frame(8), data)] * (MAX_FRAMES + 1)
                sdk = reader_device(*replies)
                self.driver.OutletDevice.return_value = sdk
                if reason == "request":
                    sdk.status.side_effect = lambda **kw: setattr(sdk, "raw_sent", frame(10))
                elif reason != "flood":
                    self.assertEqual(self.read(), {"1": True})
                self.assertEqual(self.read(), {"1": False})
                sdk.close.assert_called_once()
                self.assertLessEqual(sdk.receive.call_count, MAX_FRAMES)
        self.assertEqual(self.reader.reuses, 0)

    def test_replaced_transport_and_late_response_fail_even_for_valid_data(self):
        for reason in ("late", "replaced"):
            with self.subTest(reason=reason):
                sdk = reader_device()
                def receive():
                    if reason == "late":
                        self.clock.return_value += 3
                    else:
                        sdk.socket = object()
                    sdk.raw_recv = [frame()]
                    return {"dps": {"1": True}}
                sdk.receive.side_effect = receive
                self.driver.OutletDevice.return_value = sdk
                with self.assertRaises(TuyaReadError):
                    self.read()
                sdk.close.assert_called_once()
        self.probe.assert_not_called()

    def test_repeated_disconnects_fall_back_without_replaying_or_leaking_errors(self):
        for _ in range(2):
            sdk = reader_device((frame(), {"dps": {"1": True}}), (None, None))
            self.driver.OutletDevice.return_value = sdk
            self.assertEqual(self.read(), {"1": True})
            with self.assertRaises(TuyaReadError):
                self.read()
            sdk.close.assert_called_once()
        self.assertEqual(self.read(), {"1": False})
        self.probe.assert_called_once()
        self.assertEqual(self.reader.reuses, 0)
        self.clock.return_value += COOLDOWN
        sdk = reader_device()
        self.driver.OutletDevice.return_value = sdk
        sdk.status.side_effect = OSError("private-localkey")
        with self.assertRaises(TuyaReadError) as caught:
            self.read()
        self.assertNotIn("private", str(caught.exception))
        sdk.close.assert_called_once()
        sdk.status.assert_called_once()

    def test_new_session_failure_keeps_driver_reason_and_defers_retries(self):
        sdk = reader_device()
        self.driver.OutletDevice.return_value = sdk
        sdk.status.side_effect = None
        sdk.status.return_value = {"Err": "914", "Error": "private"}
        with self.assertRaises(TuyaReadError) as caught:
            self.read()
        self.assertEqual(caught.exception.reason, "session")
        self.probe.assert_not_called()
        sdk.close.assert_called_once()
