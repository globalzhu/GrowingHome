"""Exercise urllib and HTTP framing with in-memory responses only."""
import io
import unittest
from http.client import HTTPConnection, HTTPResponse
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from unit_report import ReportHTTPSHandler, report_opener


def reply(status=200, body=b'{"ok":true}', length=None):
    sock = Mock()
    head = f"HTTP/1.1 {status} fixture\r\nContent-Length: {length or len(body)}\r\nX-GH-Edge-Wake: 1\r\n\r\n"
    sock.makefile.return_value = io.BytesIO(head.encode() + body)
    response = HTTPResponse(sock)
    response.begin()
    response.read = Mock(wraps=response.read)
    return response


class ReportTransport(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("socket.create_connection", side_effect=AssertionError("unexpected network")))
        self.connect = self.enterContext(patch("unit_report.HTTPSConnection"))
        self.opener = build_opener(ProxyHandler({}), ReportHTTPSHandler)

    def send(self, body, host="fixture.invalid", proxy=None, timeout=5):
        req = Request(f"https://{host}/app/v1/power-edge", data=body)
        req.add_unredirected_header("Authorization", "Bearer fixture")
        if proxy:
            req.set_proxy(proxy, "http")
            req.add_header("Proxy-Authorization", "Basic fixture")
        with self.opener.open(req, timeout=timeout) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get("X-GH-Edge-Wake"), "1")
            self.assertEqual(response.read(), b'{"ok":true}')

    def test_reuse_with_fresh_payload_and_shorter_timeout(self):
        conn = self.connect.return_value
        conn.getresponse.side_effect = [reply(), reply()]
        self.send(b"first", timeout=10)
        self.send(b"second")
        self.connect.assert_called_once_with("fixture.invalid", timeout=5)
        self.assertEqual(conn.sock.settimeout.call_args_list, [call(10), call(5)])
        self.assertEqual([c.args[:3] for c in conn.request.call_args_list],
                         [("POST", "/app/v1/power-edge", data) for data in (b"first", b"second")])
        self.assertEqual(conn.request.call_args.args[3]["Authorization"], "Bearer fixture")

    @patch("unit_report.sys.platform", "darwin")
    def test_explicit_route_bypasses_proxy_and_never_replays_a_lost_reply(self):
        with (patch("urllib.request.getproxies", return_value={"https": "http://proxy.invalid:8888"}),
              patch("unit_camera.InterfaceHTTPSConnection") as factory):
            self.opener = report_opener({"report_interface": "en0"}, HTTPRedirectHandler)
            first, recovered = Mock(), Mock()
            factory.side_effect = [first, recovered]
            first.getresponse.side_effect = [reply(), TimeoutError()]
            recovered.getresponse.return_value = reply()
            self.send(b"first", timeout=10)
            with self.assertRaises(TimeoutError):
                self.send(b"lost")
            first.close.assert_called_once()
            recovered.request.assert_not_called()
            self.send(b"new")
            self.assertEqual(factory.call_args_list, [call("fixture.invalid", None, "en0")] * 2)
            self.assertEqual([c.args[2] for c in first.request.call_args_list], [b"first", b"lost"])
            self.assertEqual(recovered.request.call_args.args[2], b"new")
            first.set_tunnel.assert_not_called()
            self.connect.assert_not_called()

    def test_video_preference_alone_keeps_proxy_and_bad_report_routes_fail_closed(self):
        with (patch("urllib.request.getproxies", return_value={"https": "http://proxy.invalid:8888"}),
              patch("urllib.request.proxy_bypass", return_value=False)):
            self.opener = report_opener({"ingest_interface": "en0"}, HTTPRedirectHandler)
            self.connect.return_value.getresponse.return_value = reply()
            self.send(b"normal")
            self.connect.assert_called_once_with("proxy.invalid:8888", timeout=5)
            self.connect.return_value.set_tunnel.assert_called_once_with("fixture.invalid", headers={})
        for value in (None, "", "en0\n", "a" * 16, 1):
            with patch("unit_report.sys.platform", "darwin"), self.assertRaises(ValueError):
                report_opener({"report_interface": value}, HTTPRedirectHandler)
        with patch("unit_report.sys.platform", "linux"), self.assertRaises(ValueError):
            report_opener({"report_interface": "en0"}, HTTPRedirectHandler)

    def test_server_close_reconnects_before_next_report(self):
        # Let http.client itself handle Connection: close on a fake socket.
        conn = self.connect.return_value = HTTPConnection("fixture.invalid")
        first, second = Mock(), Mock()
        for sock in (first, second):
            sock.makefile.return_value = io.BytesIO(
                b'HTTP/1.1 200 OK\r\nConnection: close\r\nX-GH-Edge-Wake: 1\r\n\r\n{"ok":true}')
        sockets = iter([first, second])
        conn.connect = Mock(side_effect=lambda: setattr(conn, "sock", next(sockets)))
        self.send(b"one")
        self.send(b"two")
        self.assertEqual(conn.connect.call_count, 2)
        self.assertEqual(first.sendall.call_args.args[0], b"one")
        self.assertEqual(second.sendall.call_args.args[0], b"two")

    @patch("unit_report.monotonic")
    def test_long_local_outage_discards_idle_connection_before_sending_once(self, clock):
        old, new = Mock(), Mock()
        self.connect.side_effect = [old, new]
        old.getresponse.side_effect = [reply(), reply()]
        new.getresponse.return_value = reply()
        clock.return_value = 100
        self.send(b"initial")
        clock.return_value = 114
        self.send(b"recent")
        clock.return_value = 129
        self.send(b"recovered")
        old.close.assert_called_once()
        self.assertEqual([c.args[2] for c in old.request.call_args_list], [b"initial", b"recent"])
        new.request.assert_called_once()
        self.assertEqual(new.request.call_args.args[2], b"recovered")

    def test_direct_hosts_and_proxy_tunnels_are_isolated(self):
        connections = [Mock() for _ in range(4)]
        self.connect.side_effect = connections
        for conn in connections:
            conn.getresponse.return_value = reply()
        self.send(b"a")
        self.send(b"b", "other.invalid")
        self.send(b"c", "other.invalid", "proxy.invalid:8080")
        self.send(b"d", "fixture.invalid", "proxy.invalid:8080")
        self.assertEqual([c.args[0] for c in self.connect.call_args_list],
                         ["fixture.invalid", "other.invalid", "proxy.invalid:8080", "proxy.invalid:8080"])
        for conn in connections[:-1]:
            conn.close.assert_called()
        for conn, host in zip(connections[2:], ("other.invalid", "fixture.invalid")):
            conn.set_tunnel.assert_called_once_with(host, headers={"Proxy-Authorization": "Basic fixture"})
            self.assertNotIn("proxy-authorization", {k.lower() for k in conn.request.call_args.args[3]})

    def test_lost_response_never_resends_the_same_report(self):
        old, new = Mock(), Mock()
        self.connect.side_effect = [old, new]
        old.getresponse.side_effect = [reply(), TimeoutError()]
        new.getresponse.return_value = reply()
        self.send(b"first")
        with self.assertRaises(OSError):
            self.send(b"lost")
        old.close.assert_called()
        self.assertEqual(old.request.call_count, 2)
        new.request.assert_not_called()
        self.send(b"fresh")
        new.request.assert_called_once()
        self.assertEqual(new.request.call_args.args[2], b"fresh")

    def test_rejects_non_200_and_limits_response_before_reuse(self):
        for response, problem in [(reply(403), HTTPError), (reply(body=b"x" * 2048), ValueError),
                                  (reply(length=500), ValueError)]:
            with self.subTest(status=response.status, length=response.length):
                conn = self.connect.return_value = Mock()
                conn.getresponse.return_value = response
                with self.assertRaises(problem) as caught:
                    self.send(b"report")
                if problem is HTTPError:
                    self.assertEqual(caught.exception.code, 403)
                    caught.exception.close()
                else:
                    response.read.assert_called_once_with(1025)
                conn.close.assert_called()
                conn.request.assert_called_once()
