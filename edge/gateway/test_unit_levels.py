"""Exercise the local water-level reader without USB hardware, firmware or cloud access."""
import io
import json
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

import water_change as awc


def state(seq, **values):
    result = {flag: False for flag in awc.FLAGS}
    result.update(boot="0123456789abcdef", seq=seq, phase="locked",
                  run=None, fault=None, elapsedMs=0)
    return dict(result, **values)


class WaterReader(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "unit.json"
        self.base = str(self.path.with_suffix(".socket"))
        self.socket = self.base + ".levels"
        self.enterContext(patch("water_change.socket_path", return_value=self.base))

    def test_reports_only_the_next_frame_and_cannot_send_control(self):
        with awc.level_feed(self.path) as feed:
            self.assertFalse(Path(self.base).exists())
            feed(state(5, lowWet=True))
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(1)
                client.connect(self.socket)
                feed(state(5))
                feed(state(4))
                client.setblocking(False)
                with self.assertRaises(BlockingIOError):
                    client.recv(1)
                client.settimeout(1)
                update = state(6, lowWet=True, highWet=True)
                feed(update)
                with client.makefile("rb") as stream:
                    self.assertEqual(awc.read_report(stream.readline()), update)
                    self.assertEqual(stream.read(), b"")
            with socket.socket(socket.AF_UNIX) as abandoned:
                abandoned.connect(self.socket)
            feed(state(7))
        self.assertFalse(Path(self.socket).exists())
        with self.assertRaises(SystemExit):
            awc.show_levels(self.path)

    def test_shows_inputs_while_locked_and_handles_reboot(self):
        with awc.level_feed(self.path) as feed, patch("sys.stdout", new_callable=io.StringIO) as out:
            feed(state(94))
            # Let the blocking client finish connecting before feeding the next report.
            connected = threading.Event()
            connect = socket.socket.connect

            def notify(sock, path):
                connect(sock, path)
                connected.set()

            report = state(1, boot="aaaaaaaaaaaaaaaa", highWet=True, freshLow=True)
            with patch.object(socket.socket, "connect", notify):
                worker = threading.Thread(target=awc.show_levels, args=(self.path,))
                worker.start()
                self.assertTrue(connected.wait(2))
                feed(report)
                worker.join(2)
                self.assertFalse(worker.is_alive())
            data = json.loads(out.getvalue())
            self.assertEqual(data, {"lowWet": False, "highWet": True, "phase": "locked",
                                    "drain": False, "fill": False, "ready": False, "fault": None,
                                    "alarms": ["freshLow", "level_conflict"]})

    def test_silent_or_truncated_stream_never_returns_a_cached_result(self):
        with awc.listen(self.socket), patch.object(awc, "MAX_AGE", 0.05):
            with self.assertRaisesRegex(SystemExit, "未收到"):
                awc.show_levels(self.path)
        with awc.listen(self.socket) as listener:
            listener.settimeout(1)

            def incomplete():
                peer, _ = listener.accept()
                with peer:
                    peer.sendall(b"awc=" + json.dumps(state(1)).encode())

            worker = threading.Thread(target=incomplete)
            worker.start()
            with self.assertRaisesRegex(SystemExit, "无效"):
                awc.show_levels(self.path)
            worker.join(2)
