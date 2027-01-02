"""Simulate a lease change without opening any LAN or device sockets."""
import json
import logging
import socket
import sys
import unittest
from ipaddress import IPv4Interface
from types import SimpleNamespace
from unittest.mock import Mock, patch

import unit_lan as lan


LOCAL = IPv4Interface("192.168.10.8/23")
OLD = "192.168.10.41"
NEW = "192.168.11.99"
PIN = {"uuid": "bf5e530e-db4d-4077-b982-5554b80cbd14", "mac": "02:01:0a:0b:0c:0d"}
URL = f"rtsp://test:{OLD}%40foo@{OLD}:8554/stream1?fixture=1"
CAMERA = {"rtsp": URL, "camera_identity": PIN}
PAIR = {"ip": OLD, "version": 3.5, "device_id": "fixture-outlet"}


def camera_reply(peer=NEW, token="uuid:request", uid=PIN["uuid"]):
    return f"""<s:Envelope xmlns:s="{lan.SOAP}" xmlns:a="{lan.ADDRESSING}" xmlns:d="{lan.DISCOVERY}">
    <s:Header><a:RelatesTo>{token}</a:RelatesTo></s:Header>
    <s:Body><d:ProbeMatches><d:ProbeMatch><a:EndpointReference>
    <a:Address>uuid:{uid}</a:Address></a:EndpointReference>
    <d:XAddrs>http://{peer}:2020/onvif/device_service</d:XAddrs>
    </d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>""".encode()


class LanSelection(unittest.TestCase):
    @patch("unit_lan._system")
    def test_vpn_default_does_not_override_direct_interface_or_netmask(self, system):
        with patch.object(sys, "platform", "darwin"):
            system.return_value = ("inet 198.18.0.1 netmask 0xfffffffc broadcast 198.18.0.3\n"
                                   "inet 192.168.10.8 netmask 0xfffffe00 broadcast 192.168.11.255")
            self.assertEqual(lan._local_interface(OLD), LOCAL)
            self.assertEqual(lan._local_interface(str(LOCAL.ip)), LOCAL)
            self.assertIsNone(lan._local_interface("198.18.0.2"))
            system.return_value += "\ninet 192.168.10.9 netmask 0xfffffe00 broadcast 192.168.11.255"
            self.assertIsNone(lan._local_interface(OLD))
        with patch.object(sys, "platform", "linux"):
            system.return_value = "2: eth0 inet 192.168.10.8/23 brd 192.168.11.255 scope global"
            self.assertEqual(lan._local_interface(OLD), LOCAL)
            self.assertIsNone(lan._local_interface("192.168.12.2"))

    @patch("unit_lan.select.select")
    def test_drop_non_lan_self_broadcast_oversize_and_bound_collection(self, wait):
        reader = Mock()
        reader.recvfrom.side_effect = [(b"bad", (ip, 1)) for ip in (
            "10.0.0.5", "192.168.10.0", "192.168.11.255", str(LOCAL.ip), "192.168.12.1", "8.8.8.8"
        )] + [(bytes(16385), (NEW, 2)), (b"ok", (NEW, 2))]
        wait.side_effect = [([reader], [], [])] * 8 + [([], [], [])]
        self.assertEqual(list(lan._messages([reader], LOCAL, 1)), [(NEW, b"ok")])
        with patch("unit_lan.time.monotonic", side_effect=[1, 5]):
            self.assertEqual(list(lan._messages([reader], LOCAL, 2)), [])


@patch("unit_lan._interfaces", return_value=[LOCAL])
class PairedTuya(unittest.TestCase):
    @patch("unit_lan._tuya_announcements")
    def test_ambiguous_leases_and_other_ids_do_not_rebind(self, discovery, _):
        discovery.return_value = [(NEW, "other")]
        self.assertIsNone(lan.rediscover_tuya(PAIR))
        discovery.return_value = [(OLD, PAIR["device_id"]), (NEW, PAIR["device_id"])]
        self.assertIsNone(lan.rediscover_tuya(PAIR))
        discovery.return_value = [(NEW, PAIR["device_id"])] * 2
        self.assertEqual(lan.rediscover_tuya(dict(PAIR, ip=str(LOCAL.ip))), NEW)
        discovery.reset_mock()
        for config in (dict(PAIR, device_id=""), dict(PAIR, version="3.3"), dict(PAIR, ip="8.8.8.8")):
            self.assertIsNone(lan.rediscover_tuya(config))
        discovery.assert_not_called()

    @patch("unit_lan._messages")
    @patch("unit_lan.socket.socket")
    def test_sdk_uses_selected_lan_and_source_verified_announcements(self, sock, messages, _):
        send = Mock()
        sdk = SimpleNamespace(UDPPORT=6666, UDPPORTS=6667, UDPPORTAPP=7000, decrypt_udp=Mock(side_effect=lambda data: data))
        row = dict(ip=NEW, gwId=PAIR["device_id"], version="3.5")
        messages.return_value = [(NEW, b"malformed"), (OLD, json.dumps(row)),
                                 (OLD, json.dumps(dict(row, ip=OLD, version="3.3"))), (NEW, json.dumps(row))]
        with patch.dict(sys.modules, {"tinytuya": sdk, "tinytuya.scanner": SimpleNamespace(send_discovery_request=send)}):
            self.assertEqual(lan.rediscover_tuya(PAIR), NEW)
        sender = sock.return_value.__enter__.return_value
        self.assertEqual(send.call_args.args[0], {str(LOCAL.ip): {"socket": sender, "broadcast": "192.168.11.255"}})
        sender.bind.assert_called_with((str(LOCAL.ip), 0))
        self.assertEqual(sock.return_value.__exit__.call_count, 4)

    def test_installed_sdk_builds_directed_request_without_network(self, _):
        try:
            import tinytuya.scanner
        except ImportError:
            self.skipTest("TinyTuya not installed")
        logger = logging.getLogger("tinytuya.scanner")
        previous = logger.disabled
        with patch("unit_lan.socket.socket") as sock, patch("unit_lan._messages", return_value=[]):
            self.assertIsNone(lan.rediscover_tuya(PAIR))
            sender = sock.return_value.__enter__.return_value
            self.assertEqual(sender.sendto.call_args.args[1], ("192.168.11.255", 7000))
            sender.sendto.side_effect = OSError("fixture")
            with self.assertNoLogs("tinytuya.scanner"):
                self.assertIsNone(lan.rediscover_tuya(PAIR))
        self.assertEqual(logger.disabled, previous)


class PairedCamera(unittest.TestCase):
    def setUp(self):
        interfaces = patch("unit_lan._interfaces", return_value=[LOCAL])
        interfaces.start()
        self.addCleanup(interfaces.stop)

    def test_reject_stale_unrelated_or_malformed_announcements(self):
        for reply in (b"<bad", b"<!DOCTYPE a>" + camera_reply(), b"\x00", camera_reply(OLD),
                      camera_reply(token="uuid:stale"), camera_reply(uid="fake"),
                      camera_reply(peer="user@" + NEW), camera_reply(peer=NEW + ".example")):
            self.assertEqual(list(lan._camera_ids(reply, NEW, "uuid:request")), [])
        self.assertEqual(list(lan._camera_ids(camera_reply(), NEW, "uuid:request")), [PIN["uuid"]])

    @patch("unit_lan.socket.socket")
    @patch("unit_lan._messages")
    @patch("unit_lan._hardware_address", return_value=PIN["mac"])
    def test_same_paired_endpoint_moves_only_rtsp_host(self, hardware, messages, sock):
        messages.return_value = [(NEW, camera_reply())] * 2 + [(OLD, camera_reply(OLD, uid=str(lan.uuid.uuid4())))]
        with patch("unit_lan.uuid.uuid4", return_value="request"):
            actual = lan.rediscover_camera(CAMERA)
        self.assertEqual(actual, URL.replace("@" + OLD, "@" + NEW))
        sender = sock.return_value.__enter__.return_value
        sender.bind.assert_called_once_with((str(LOCAL.ip), 0))
        sender.setsockopt.assert_any_call(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
        packet, destination = sender.sendto.call_args.args
        self.assertNotIn(b"foo", packet)
        self.assertNotIn(PIN["uuid"].encode(), packet)
        self.assertEqual(destination, ("239.255.255.250", 3702))
        sender.sendto.assert_called_once()
        hardware.assert_called_once_with(NEW)

    @patch("unit_lan._hardware_address", return_value=PIN["mac"])
    @patch("unit_lan.socket.socket")
    @patch("unit_lan.uuid.uuid4", return_value="request")
    @patch("unit_lan.time.monotonic")
    def test_retransmit_only_until_paired_reply_and_check_late_conflicts(self, clock, _, sock, hardware):
        sender = sock.return_value.__enter__.return_value
        other = (OLD, camera_reply(OLD, uid="00000000-0000-0000-0000-000000000000"))
        stale = (NEW, camera_reply(token="uuid:stale"))
        valid = (NEW, camera_reply())
        conflict = (OLD, camera_reply(OLD))
        moved = URL.replace("@" + OLD, "@" + NEW)
        for replies, sends, expected in (
            ([[], [valid], []], [0, .5], moved),
            ([[other], [stale], [valid]], [0, .5, 1.1], moved),
            ([[], [], []], [0, .5, 1.1], None),
            ([[valid], [], [conflict]], [0], None),
        ):
            with self.subTest(sends=sends, expected=bool(expected)):
                clock.return_value = 0
                hardware.reset_mock()
                sender.sendto.reset_mock()
                times = []
                intervals = iter(replies)

                def send(*_):
                    times.append(clock.return_value)
                    clock.return_value += .05

                def listen(listeners, interface, seconds):
                    clock.return_value += seconds
                    return next(intervals)

                sender.sendto.side_effect = send
                with patch("unit_lan._messages", side_effect=listen):
                    self.assertEqual(lan.rediscover_camera(CAMERA), expected)
                self.assertEqual(clock.return_value, 2)
                self.assertEqual(times, sends)
                self.assertTrue(all(call == sender.sendto.call_args for call in sender.sendto.call_args_list))
                if expected is None:
                    hardware.assert_not_called()
                else:
                    hardware.assert_called_once_with(NEW)

    @patch("unit_lan.socket.socket")
    @patch("unit_lan._messages", return_value=[])
    def test_initial_camera_enrollment_sends_only_once(self, messages, sock):
        self.assertIsNone(lan.camera_identity(CAMERA))
        sock.return_value.__enter__.return_value.sendto.assert_called_once()
        messages.assert_called_once()

    @patch("unit_lan._cameras")
    @patch("unit_lan._hardware_address")
    def test_conflicting_id_mac_or_no_match_stops_credentials(self, hardware, cameras):
        cameras.return_value = [(OLD, PIN["uuid"]), (NEW, PIN["uuid"])]
        self.assertIsNone(lan.rediscover_camera(CAMERA))
        cameras.return_value = [(NEW, str(lan.uuid.uuid4()))]
        self.assertIsNone(lan.rediscover_camera(CAMERA))
        hardware.assert_not_called()
        cameras.return_value = [(NEW, PIN["uuid"])]
        hardware.return_value = "02:00:00:00:00:01"
        self.assertIsNone(lan.rediscover_camera(CAMERA))
        self.assertFalse(lan.camera_address_current(CAMERA))
        self.assertIsNone(lan.rediscover_camera({"rtsp": URL}))
        self.assertIsNone(lan.camera_identity(CAMERA))

    @patch("unit_lan._cameras", return_value=[(OLD, PIN["uuid"])])
    @patch("unit_lan._system")
    def test_enrollment_at_known_address_and_cold_neighbor_cache(self, system, _):
        system.return_value = f"? ({OLD}) at 2:1:a:b:c:d on en0 ifscope [ethernet]"
        with patch.object(sys, "platform", "darwin"):
            self.assertEqual(lan.camera_identity(CAMERA), PIN)
            self.assertTrue(lan.camera_address_current(CAMERA))
            system.side_effect = ["(incomplete)", system.return_value]
            with patch("unit_lan.socket.create_connection") as connection:
                self.assertEqual(lan.rediscover_camera(CAMERA), URL)
                connection.assert_called_once_with((OLD, 8554), timeout=1)
                connection.return_value.__enter__.return_value.sendall.assert_not_called()
