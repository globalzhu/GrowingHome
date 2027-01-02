import json
from io import BytesIO, StringIO
import os
from pathlib import Path
import re
import select
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import unit_camera as camera


FFMPEG = os.getenv("FFMPEG") or shutil.which("ffmpeg")
CONFIG = {"endpoint": "http://127.0.0.1/app/v1/camera-ingest/" + "a" * 36, "key": "fixture"}
MAIN = dict(CONFIG, max_video_width=2304, max_video_kbps=2200, adaptive_video=True,
            rtsp="rtsp://cam.invalid:554/stream1", fallback_stream="stream2")


def playlist(*sequences, seconds=2):
    return "".join(f"#EXTINF:{seconds}.000,\npart-{seq}.ts\n" for seq in sequences)


class Esp32Audio(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name, "mic.sock")
        self.config = dict(MAIN, audio=True, esp32_audio_socket=str(self.path))

    def test_camera_audio_is_separate_and_never_a_fallback(self):
        self.assertNotIn("-use_wallclock_as_timestamps", camera.PCM_INPUT)
        self.assertIn("0:a:0?", camera.encoding_args(dict(MAIN, audio=True)))
        for conf in (self.config, dict(self.config, esp32_denoise=False),
                     dict(MAIN, audio=True, esp32_denoise=True),
                     dict(MAIN, audio=True, esp32_denoise="hum"),
                     dict(MAIN, audio=True, esp32_denoise="natural"),
                     dict(self.config, audio=False, esp32_denoise="natural")):
            self.assertNotIn("-af", camera.encoding_args(conf))
        disabled = dict(self.config, audio=False)
        with camera.microphone(disabled) as mic:
            self.assertIsNone(mic)
            self.assertFalse(self.path.exists())
            self.assertIn("-an", camera.encoding_args(disabled))
        for mode, expected in ((True, camera.TANK_DENOISE), ("hum", camera.TANK_HUM),
                               ("natural", camera.TANK_NATURAL)):
            for profile in camera.AdaptiveVideo(dict(self.config, esp32_denoise=mode)).profiles:
                args = camera.encoding_args(profile)
                self.assertIn("1:a:0", args)
                self.assertNotIn("0:a:0?", args)
                self.assertEqual(args[args.index("-af") + 1], expected)
        for invalid in (None, "", "relative", "/a\0b", "/" + "a"*103, "/" + "声"*35):
            with self.assertRaises(ValueError):
                camera.encoding_args(dict(self.config, esp32_audio_socket=invalid))

    def test_private_socket_reclaims_only_own_stale_socket(self):
        self.path.write_bytes(b"keep")
        with self.assertRaises(ValueError), camera.microphone(self.config):
            self.fail("overwrote a file")
        self.assertEqual(self.path.read_bytes(), b"keep")
        self.path.unlink()
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as stale:
            stale.bind(str(self.path))
        with camera.microphone(self.config) as first:
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(ValueError), camera.microphone(self.config):
                self.fail("replaced a live socket")
            self.assertTrue(first.worker.is_alive())
        self.assertFalse(first.worker.is_alive())
        self.assertFalse(self.path.exists())
        with camera.microphone(self.config):
            self.path.unlink()
            self.path.write_bytes(b"replacement")
        self.assertEqual(self.path.read_bytes(), b"replacement")

    def read(self, mic):
        self.assertTrue(select.select([mic.stdin], [], [], 1)[0])
        return os.read(mic.stdin, 640)

    def test_usb_burst_plays_five_packets_in_order(self):
        packets = [bytes([i]) * 640 for i in range(1, 6)]
        rx, tx = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
        with rx, tx:
            rx.setblocking(False)
            for packet in packets:
                tx.send(packet)
            mic = camera.Microphone(rx, None, None)
            with patch.object(mic.stop, "wait", side_effect=[False] * 6 + [True]), \
                 patch("unit_camera.time.monotonic", return_value=0), \
                 patch("unit_camera.select.select", return_value=([], [], [])), \
                 patch("unit_camera.os.write", return_value=640) as write:
                mic.feed()
            self.assertEqual([call.args[1] for call in write.call_args_list],
                             packets + [camera.PCM_SILENCE])

    def test_short_pipe_stalls_preserve_due_samples_only(self):
        packets = [bytes([i]) * 640 for i in range(1, 6)]
        mic = camera.Microphone(Mock(), None, None)
        mic.receiver.recv.side_effect = [*packets, *([BlockingIOError] * 6)]
        # First three ticks are due together. The second batch includes a
        # missing mic tick that should be silent exactly once.
        ready = ([1], [], []), ([1], [], []), ([], [], [])
        with patch.object(mic.stop, "wait", side_effect=[False] * 6 + [True]), \
             patch("unit_camera.time.monotonic", return_value=0), \
             patch("unit_camera.select.select", side_effect=ready * 2), \
             patch("unit_camera.os.write", side_effect=lambda fd, data: len(data)) as write:
            mic.feed()
        self.assertEqual([call.args[1] for call in write.call_args_list],
                         [b"".join(packets[:3]), b"".join(packets[3:]) + camera.PCM_SILENCE])
        self.assertEqual(mic.report(), " esp32_frames=5 esp32_active=0 esp32_received=5 esp32_busy=4")
        self.assertEqual(mic.report(), " esp32_frames=0 esp32_active=0 esp32_received=0 esp32_busy=0")

    def test_natural_smooths_only_missing_packets_and_silence_edges(self):
        join = camera.PcmJoiner()
        positive = struct.pack("<h", 31000) * 320
        negative = struct.pack("<h", -31000) * 320
        first = join.render((1, positive))
        self.assertEqual(first[:64], bytes(64))
        self.assertEqual(join.render((2, positive)), positive)
        # Even a sharp change is untouched when the packets are consecutive.
        self.assertEqual(join.render((3, negative)), positive[-64:] + negative[:-64])
        for part in ((5, positive), None, None, (6, negative)):
            samples = struct.unpack("<320h", join.render(part))
            self.assertLessEqual(max(abs(a - b) for a, b in zip(samples, samples[1:])), 1000)
            self.assertEqual(samples[31:33], (0, 0))
            self.assertEqual(samples[64:], struct.unpack("<256h", part[1][:512]) if part else (0,) * 256)
        self.assertEqual(join.render((7, negative)), negative)

    def test_natural_fades_queue_overflow_without_replaying_stale_audio(self):
        positive = struct.pack("<h", 31000) * 320
        negative = struct.pack("<h", -31000) * 320
        stale = struct.pack("<h", 1234) * 320
        mic = camera.Microphone(Mock(), None, None, smooth_gaps=True)
        mic.receiver.recv.side_effect = [positive, BlockingIOError, stale, *([negative] * 6),
                                         BlockingIOError, BlockingIOError]
        with patch.object(mic.stop, "wait", side_effect=[False] * 3 + [True]), \
             patch("unit_camera.time.monotonic", return_value=0), \
             patch("unit_camera.select.select", side_effect=[([], [], []), ([1], [], []), ([], [], [])]), \
             patch("unit_camera.os.write", side_effect=lambda fd, data: len(data)) as write:
            mic.feed()
        samples = struct.unpack("<640h", write.call_args_list[1].args[1])
        self.assertEqual(samples[:32], tuple(range(31000, -1, -1000)))
        self.assertEqual(samples[32:64], tuple(range(0, -32000, -1000)))
        self.assertEqual(samples[64:], (-31000,) * 576)

    def test_clock_keeps_running_during_disconnect_and_backpressure(self):
        silence = bytes(640)
        varying = b"\x01\x00\xff\xff"*160
        constant = b"\x10\x02"*320
        with camera.microphone(self.config) as mic, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as tx:
            tx.settimeout(1)
            tx.connect(str(self.path))
            self.assertEqual(self.read(mic), silence)
            for packet in (b"short", varying + b"x", constant, varying):
                tx.send(packet)
            self.assertEqual(self.read(mic), constant)
            self.assertEqual(self.read(mic), varying)
            self.assertEqual(self.read(mic), silence)
            self.assertIn(" esp32_frames=2 esp32_active=1 esp32_received=2 ", mic.report())
            # Leave a silence frame unread while live packets continue.
            self.assertTrue(select.select([mic.stdin], [], [], 1)[0])
            for _ in range(6):
                tx.send(varying)
            time.sleep(.15)
            self.assertEqual(self.read(mic), silence)
            self.assertEqual(self.read(mic), silence)
            self.assertRegex(mic.report(), r" esp32_frames=0 esp32_active=0 esp32_received=6 esp32_busy=[1-9]")
            tx.send(varying)
            self.assertEqual(self.read(mic), varying)
            self.assertEqual(self.read(mic), silence)
            self.assertIn(" esp32_frames=1 esp32_active=1 esp32_received=1 ", mic.report())
        self.assertFalse(mic.worker.is_alive())
        with self.assertRaises(OSError):
            os.fstat(mic.stdin)

    @patch("unit_camera.subprocess.Popen")
    def test_failed_encoder_and_restart_release_socket(self, proc):
        proc.side_effect = FileNotFoundError()
        with self.assertRaises(FileNotFoundError):
            camera.relay(self.config, "local.mp4")
        self.assertFalse(self.path.exists())
        proc.side_effect = None
        proc.return_value.poll.return_value = 1
        proc.return_value.wait.side_effect = [subprocess.TimeoutExpired("encoder", 3), 0]
        camera.relay(camera.AdaptiveVideo(self.config).profiles[1], "local.mp4")
        args = proc.call_args.args[0]
        self.assertEqual([args[i + 1] for i, arg in enumerate(args) if arg == "-i"][-1], "pipe:0")
        self.assertIsInstance(proc.call_args.kwargs["stdin"], int)
        proc.return_value.kill.assert_called_once()
        self.assertFalse(self.path.exists())

    @unittest.skipUnless(FFMPEG, "FFmpeg required for microphone HLS encoding")
    def test_missing_mic_encodes_silence_instead_of_camera_tone(self):
        root = self.path.parent
        with camera.microphone(self.config) as mic:
            subprocess.run(
                [FFMPEG, "-nostdin", "-v", "error", "-xerror", "-f", "lavfi", "-i",
                 "testsrc2=s=320x180:r=15[out0];sine=frequency=660[out1]",
                 *camera.PCM_INPUT, "-t", "2", *camera.encoding_args(self.config)],
                cwd=root, check=True, timeout=15, stdin=mic.stdin)
        part, = root.glob("part-*.ts")
        decoded = subprocess.run(
            [FFMPEG, "-v", "error", "-i", part, "-map", "0:a:0", "-ar", "16000",
             "-ac", "1", "-f", "s16le", "-"],
            capture_output=True, check=True, timeout=10).stdout
        self.assertAlmostEqual(len(decoded) / 32000, 2, delta=.1)
        self.assertEqual(decoded, bytes(len(decoded)))


class VideoProcessing(unittest.TestCase):
    def test_opt_in_before_water_overlay_on_every_profile(self):
        original = camera.encoding_args(MAIN)
        for option in ("lenscorrection", "hqdn3d", "-aq-mode"):
            self.assertNotIn(option, " ".join(original))
        self.assertEqual(original, camera.encoding_args(dict(MAIN, lens_correction=False, video_enhancement=False)))
        for key in ("lens_correction", "video_enhancement"):
            for value in (None, True, 0, "", "moderate,hflip", {}):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    camera.encoding_args({key: value})

        enabled = dict(MAIN, lens_correction="moderate", video_enhancement="natural")
        for profile in camera.AdaptiveVideo(enabled).profiles:
            args = camera.encoding_args(profile, ",drawtext=textfile=water.txt")
            filters = args[args.index("-vf") + 1]
            self.assertEqual(filters.count("lenscorrection"), 1)
            self.assertLess(filters.index("scale="), filters.index("hqdn3d"))
            self.assertLess(filters.index("hqdn3d"), filters.index("lenscorrection"))
            self.assertLess(filters.index("lenscorrection"), filters.index("drawtext"))
            self.assertEqual(args[args.index("-aq-mode") + 1], "2")
            self.assertEqual(args[args.index("-maxrate") + 1], f"{profile['max_video_kbps']}k")

    @unittest.skipUnless(FFMPEG, "FFmpeg required for motion and noise checks")
    def test_natural_reduces_faint_noise_without_trailing_a_moving_edge(self):
        # A bright stripe crosses a dark background fluctuating by two levels.
        w, h = 96, 48
        source = bytearray()
        for n in range(10):
            row = bytearray([48 + (-2 if n % 2 else 2)]) * w
            row[8*n:8*n+8] = bytes([205]) * 8
            source.extend(row * h)
            source.extend(bytes([128]) * (w * h // 2))
        args = camera.encoding_args(dict(video_enhancement="natural"))
        filters = args[args.index("-vf") + 1]
        self.assertNotIn("lenscorrection", filters)
        video = subprocess.run(
            [FFMPEG, "-nostdin", "-v", "error", "-xerror", "-f", "rawvideo",
             "-s", f"{w}x{h}", "-pix_fmt", "yuv420p", "-r", "10", "-i", "pipe:0",
             "-vf", filters, "-f", "rawvideo", "pipe:1"],
            input=source, stdout=subprocess.PIPE, check=True, timeout=10).stdout
        self.assertEqual(len(video), len(source))
        background = []
        for n in range(2, 10):
            start = n * w * h * 3 // 2 + w * (h // 2)
            background.append(video[start + 90])
            self.assertGreater(video[start + 8*n + 4], 200)
            self.assertLess(video[start + 8*n - 4], 53)
        self.assertLess(max(background) - min(background), 4)

    @unittest.skipUnless(FFMPEG, "FFmpeg required for lens correction through HLS")
    def test_reduces_bow_and_keeps_all_four_tank_corners(self):
        # A dark rim bows down 13 px over a 370 px span. Bright squares
        # mark the four corners and the lid near the top of the frame.
        w, h = 640, 360
        frame = bytearray([144]) * (w * h)
        for x in range(115, 526):
            y = 309 - round(13 * ((x - 320) / 185) ** 2)
            for row in range(y - 2, y + 3):
                frame[row * w + x] = 48
        for x, y in ((112, 48), (528, 48), (112, 312), (528, 312), (320, 6)):
            for row in range(y - 4, y + 5):
                start = row * w + x - 4
                frame[start:start + 9] = bytes([232]) * 9
        frame.extend(bytes([128]) * (w * h // 2))  # neutral YUV420 chroma

        with tempfile.TemporaryDirectory() as root:
            subprocess.run(
                [FFMPEG, "-nostdin", "-v", "error", "-xerror", "-f", "rawvideo",
                 "-s", f"{w}x{h}", "-pix_fmt", "yuv420p", "-r", "5", "-i", "pipe:0",
                 *camera.encoding_args(dict(MAIN, lens_correction="moderate"))],
                input=frame * 10, cwd=root, check=True, timeout=15)
            part, = Path(root).glob("part-*.ts")
            gray = subprocess.run(
                [FFMPEG, "-v", "error", "-i", part, "-frames:v", "1", "-pix_fmt", "gray",
                 "-f", "rawvideo", "pipe:1"],
                stdout=subprocess.PIPE, check=True, timeout=10).stdout
        self.assertEqual(len(gray), w * h)
        for edge in (gray[:w], gray[-w:], gray[::w], gray[w - 1::w]):
            self.assertGreater(min(edge), 90, "black edge after correction")
        self.assertGreater(max(gray[w // 2:20 * w:w]), 200, "missing tank lid")
        for top in (0, h - 80):
            for left in (0, w - 140):
                start = top * w + left
                corner = (gray[i:i + 140] for i in range(start, start + 80 * w, w))
                self.assertGreater(max(map(max, corner)), 200, "missing tank corner")

        def rim_y(x):
            rows = [y for y in range(h // 2, h) if gray[y * w + x] < 90]
            self.assertTrue(rows, "missing tank rim")
            return sum(rows) / len(rows)

        self.assertLess(abs(rim_y(320) - (rim_y(135) + rim_y(505)) / 2), 13 / 2)


class OrderedVideoTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.manifest = Path(tmp.name, "live.m3u8")
        self.manifest.write_text(playlist(1, 2, 3))
        self.manifest.with_name("part-3.ts").write_bytes(b"third")
        self.staged = threading.Event()
        self.cancelled = threading.Event()
        self.failure = None
        self.committed = []
        self.first, self.second = Mock(), Mock()
        self.first.put.side_effect = self.second.put.side_effect = self.upload
        self.video = camera.OrderedVideo(self.first, self.second, self.manifest)
        self.addCleanup(self.close)
        self.send(1, b"first")
        self.first.put.assert_called_once()
        self.second.put.assert_not_called()
        self.committed.clear()

    def close(self):
        if self.video is not None:
            self.video.close()
            self.video = None

    def send(self, seq, data):
        self.video.put(f"/{seq}?duration=2.000", data, "video/mp2t")

    def upload(self, suffix, body, kind, *, timeout=5, release=None):
        self.assertEqual(kind, "video/mp2t")
        if release is not None:
            self.gate = release
            self.staged.set()
            if not release.result(timeout=3):
                self.cancelled.set()
                raise ConnectionAbortedError()
        if suffix == "/2?duration=2.000":
            # Keep the second PUT open until the other connection has sent
            # all but the final byte. No timing assumptions about the worker.
            self.assertTrue(self.staged.wait(2), "successor was not staged")
            self.assertFalse(self.gate.done())
            if self.failure:
                raise self.failure
        self.committed.append((suffix, body))

    def test_only_matching_successor_can_finish_after_its_predecessor(self):
        self.send(2, b"second")
        self.assertEqual(self.committed, [("/2?duration=2.000", b"second")])
        self.assertFalse(self.gate.done())
        self.send(3, b"third")
        self.assertIs(self.gate.result(timeout=1), True)
        self.second.put.assert_called_once()
        self.assertEqual(self.committed, [("/2?duration=2.000", b"second"), ("/3?duration=2.000", b"third")])

    def assert_discarded(self):
        self.assertTrue(self.cancelled.wait(2), "staged connection was not aborted")
        self.assertIs(self.gate.result(timeout=1), False)
        self.assertNotIn(("/3?duration=2.000", b"third"), self.committed)

    def test_failed_predecessor_cancels_successor(self):
        self.failure = TimeoutError("upload timed out")
        with self.assertRaises(TimeoutError):
            self.send(2, b"second")
        self.assert_discarded()
        self.assertFalse(self.committed)
        self.failure = None
        self.first.put.side_effect = None
        for seq in range(2, 6):
            self.manifest.write_text(playlist(seq, seq + 1))
            self.manifest.with_name(f"part-{seq + 1}.ts").write_bytes(b"queued")
            self.send(seq, b"retry")
        self.assertEqual([c.kwargs["timeout"] for c in self.first.put.call_args_list[-4:]], [8, 5, 5, 5])
        self.second.put.assert_called_once()
        self.assertEqual(self.video.serial, 0)

    def test_revocation_cancels_successor_and_propagates(self):
        self.failure = PermissionError("403")
        with self.assertRaises(PermissionError):
            self.send(2, b"second")
        self.assert_discarded()
        self.assertFalse(self.committed)

    def test_one_second_window_is_bounded_and_cancels_on_profile_switch(self):
        self.close()
        self.manifest.write_text("")
        for seq in range(5, 10):
            self.manifest.with_name(f"part-{seq}.ts").write_bytes(bytes([seq]))
        staged = {}
        barrier = threading.Barrier(4, timeout=3)
        committed = []

        def send(suffix, body, kind, *, timeout=5, release=None):
            if release is not None:
                staged[body[0]] = release
                barrier.wait()
                if not release.result(timeout=3):
                    raise ConnectionAbortedError()
            elif body[0] == 4:
                barrier.wait()
            committed.append((suffix, body[0]))

        connections = [Mock() for _ in range(4)]
        for conn in connections:
            conn.put.side_effect = send
        self.video = camera.OrderedVideo(*connections[:2], self.manifest, 1, *connections[2:])
        for seq in range(1, 4):
            self.video.put(f"/{seq}?duration=1.000", bytes([seq]), "video/mp2t")
            self.assertEqual(self.video.window, seq + 1)
        self.manifest.write_text(playlist(*range(4, 10), seconds=1))
        for seq in range(4, 6):
            self.video.put(f"/{seq}?duration=1.000", bytes([seq]), "video/mp2t")
        self.assertEqual(sorted(staged), [5, 6, 7])
        self.assertTrue(staged[5].result(timeout=1))
        self.assertFalse(staged[6].done() or staged[7].done())
        # One discontinuity on the wire. No repeated or skipped local time.
        alternate = self.manifest.with_name("next.m3u8")
        self.video.switch(alternate)
        self.assertEqual(self.video.window, 1)
        self.video.put("/7?duration=1.000", bytes([6]), "video/mp2t")
        self.close()
        self.assertFalse(staged[6].result() or staged[7].result())
        self.assertEqual(committed, [(f"/{seq}?duration=1.000", seq) for seq in range(1, 6)]
                         + [("/7?duration=1.000", 6)])
        for conn in connections:
            conn.close.assert_called_once()

    def test_shutdown_aborts_pending_upload_and_closes_both_connections(self):
        self.send(2, b"second")
        self.close()
        self.assert_discarded()
        self.first.close.assert_called_once()
        self.second.close.assert_called_once()

    def test_gap_replaces_pending_upload(self):
        self.send(2, b"second")
        self.manifest.write_text(playlist(5))
        self.send(5, b"fifth")
        self.assert_discarded()
        self.assertEqual(self.committed[-1], ("/5?duration=2.000", b"fifth"))

    def test_changed_body_replaces_pending_upload_even_with_same_sequence(self):
        self.send(2, b"second")
        self.manifest.with_name("part-3.ts").write_bytes(b"fresh")
        self.send(3, b"fresh")
        self.assert_discarded()
        self.assertEqual(self.committed[-1], ("/3?duration=2.000", b"fresh"))


@patch("unit_camera.sys.platform", "darwin")
class UploadInterfaceTests(unittest.TestCase):
    def setUp(self):
        self.config = dict(MAIN, endpoint="https://test.invalid/app/v1/camera-ingest/" + "a" * 36,
                           direct_ingest=True, ingest_interface="en0")

    def uploader(self):
        sender = camera.make_uploader(self.config, None)
        self.addCleanup(sender.close)
        conn = sender.connection
        conn._context = Mock()
        conn._create_connection = Mock()
        return sender

    def test_interface_is_explicit_direct_https_only_and_never_used_for_fixtures(self):
        for invalid in (dict(direct_ingest=False), dict(ingest_interface=""), dict(ingest_interface=1),
                        dict(ingest_interface="en0\n"), dict(endpoint=CONFIG["endpoint"])):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                camera.make_uploader(dict(self.config, **invalid), None)
        with patch("unit_camera.sys.platform", "linux"), self.assertRaises(ValueError):
            camera.make_uploader(self.config, None)
        fixture = camera.make_uploader(dict(self.config, endpoint=CONFIG["endpoint"]), "fixture")
        self.assertIs(type(fixture.connection), camera.http.client.HTTPConnection)
        default = dict(self.config)
        del default["ingest_interface"]
        self.assertIs(type(camera.make_uploader(default, None).connection), camera.http.client.HTTPSConnection)

    def test_bind_before_connect_and_keep_original_tls_host(self):
        sender = self.uploader()
        conn = sender.connection
        ipv6, ipv4 = Mock(), Mock()
        ipv6.connect.side_effect = OSError()
        peers = [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", 443, 0, 0)),
                 (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with patch("socket.if_nametoindex", return_value=7) as index, \
                patch("socket.getaddrinfo", return_value=peers), patch("socket.socket", side_effect=[ipv6, ipv4]):
            sender.prepare()
        index.assert_called_once_with("en0")
        ipv6.setsockopt.assert_called_once_with(socket.IPPROTO_IPV6, 125, 7)
        ipv6.close.assert_called_once()
        ipv4.setsockopt.assert_any_call(socket.IPPROTO_IP, 25, 7)
        ipv4.connect.assert_called_once_with(peers[1][-1])
        conn._context.wrap_socket.assert_called_once_with(ipv4, server_hostname="test.invalid")
        conn._create_connection.assert_not_called()
        conn.sock.settimeout.assert_called_with(5)
        self.assertTrue(conn.via_interface)

    def test_unavailable_interface_reuses_default_until_next_probe(self):
        sender = self.uploader()
        conn = sender.connection
        tls = conn._context.wrap_socket.return_value
        tls.makefile.side_effect = lambda *_: BytesIO(b"HTTP/1.1 204 No Content\r\n\r\n")
        with patch("unit_camera.time.monotonic") as clock, patch.object(conn, "bound_socket") as bind:
            bind.side_effect = [OSError("offline"), Mock()]
            clock.return_value = 10
            sender.put("/1", b"first", "video/mp2t")
            self.assertFalse(conn.via_interface)
            clock.return_value = 69
            sender.put("/2", b"second", "video/mp2t")
            bind.assert_called_once()
            clock.return_value = 70
            sender.put("/3", b"third", "video/mp2t")
            self.assertTrue(conn.via_interface)
            self.assertEqual(bind.call_count, 2)
            conn._create_connection.assert_called_once()
            self.assertEqual(conn._context.wrap_socket.call_count, 2)

    def test_certificate_failure_does_not_try_another_route(self):
        sender = self.uploader()
        conn = sender.connection
        conn._context.wrap_socket.side_effect = camera.ssl.SSLCertVerificationError()
        with patch.object(conn, "bound_socket") as bind, self.assertRaises(OSError):
            sender.put("/1", b"first", "video/mp2t")
        bind.return_value.sendall.assert_not_called()
        conn._create_connection.assert_not_called()
        self.assertFalse(sender.connected)

    @patch("unit_camera.time")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.make_uploader")
    def test_counts_only_confirmed_segments_on_selected_interface(self, uploader, proc, clock):
        def publish(*args, cwd, **kwargs):
            root = Path(cwd, "0")
            for number in (1, 2):
                (root / f"part-{number}.ts").write_bytes(bytes([number]))
            (root / "live.m3u8").write_text(playlist(1, 2, seconds=1))
            return proc.return_value

        def send(suffix, body, kind, **kwargs):
            uploader.return_value.connection.via_interface = body == bytes([1])
            clock.monotonic.return_value += 1 if body == bytes([1]) else 29

        config = dict(self.config, short_segments=True)
        proc.side_effect = publish
        proc.return_value.poll.side_effect = [None, None, 0]
        clock.monotonic.return_value = 0
        uploader.return_value.put.side_effect = send
        with patch("unit_camera.sys.stderr", new_callable=StringIO) as log:
            camera.relay(config, adaptive=camera.AdaptiveVideo(config), snapshots=Mock())
        self.assertIn("video segments=2 ", log.getvalue())
        self.assertIn(" interface_segments=1", log.getvalue())


class Capture(unittest.TestCase):
    def test_authorization_denial_never_waits_for_an_error_body(self):
        for status in (401, 403):
            sender = camera.SegmentUpload(CONFIG["endpoint"], "fixture", True)
            sender.connection = Mock(timeout=5)
            response = sender.connection.getresponse.return_value
            response.status = status
            response.read.side_effect = socket.timeout()
            with self.assertRaises(PermissionError):
                sender.put("/1", b"first", "video/mp2t")
            response.read.assert_not_called()
            response.close.assert_called_once()
            sender.connection.close.assert_called_once()

    def test_ready_slot_behind_cold_one_can_retry_and_lower_limit_applies_immediately(self):
        active, cold, ready = [Mock(connected=c) for c in (False, False, True)]
        video = camera.OrderedVideo(active, cold, None, 1, ready)
        self.addCleanup(video.close)
        video.put("/1", b"part", "video/mp2t", timeout=1.5)
        ready.put.assert_called_once()
        active.put.assert_not_called()
        cold.put.assert_not_called()
        video.limit = 1
        with patch("unit_camera.wait") as wait:
            video.stage_next(camera.Future(), 1)
        wait.assert_not_called()

    def test_short_retry_reuses_spare_tls_without_publishing_a_duplicate(self):
        uploads = [camera.SegmentUpload("https://test.invalid/live", "fixture", True) for _ in range(4)]
        first, spare, *extra = uploads
        started = threading.Event()
        for upload in uploads:
            upload.connection.request = Mock()
            upload.connection.getresponse = Mock(return_value=Mock(status=204))
            upload.connection.connect = Mock()

        def connect():
            self.assertTrue(started.wait(2))
            spare.connection.sock = Mock()

        def timeout():
            started.set()
            video.preparing.result(timeout=2)
            spare.connection.request.assert_not_called()
            raise socket.timeout()

        first.connection.getresponse.side_effect = timeout
        spare.connection.connect.side_effect = connect
        video = camera.OrderedVideo(first, spare, None, 1, *extra)
        self.addCleanup(video.close)
        args = ("/1?duration=1.000", b"part", "video/mp2t")
        with self.assertRaises(TimeoutError):
            video.put(*args)
        video.put(*args, timeout=1.5)
        self.assertIs(video.active, spare)
        self.assertEqual(first.connection.request.call_args, spare.connection.request.call_args)
        spare.connection.request.assert_called_once()
        spare.connection.connect.assert_called_once()
        spare.connection.sock.settimeout.assert_called_once_with(1.5)
        self.assertEqual(len(video.available), 3)
        for upload in extra:
            upload.connection.request.assert_not_called()
            upload.connection.connect.assert_not_called()

    def test_spare_handshake_failure_does_not_block_primary_or_lose_slot(self):
        uploads = [camera.SegmentUpload("https://test.invalid/live", "fixture", True) for _ in range(4)]
        first, spare, *extra = uploads
        end = threading.Event()

        def fail():
            self.assertTrue(end.wait(2))
            raise OSError("handshake failed")

        spare.connection.connect = Mock(side_effect=fail)
        first.put = Mock()
        video = camera.OrderedVideo(first, spare, None, 1, *extra)
        self.addCleanup(video.close)
        self.addCleanup(end.set)
        video.put("/1", b"part", "video/mp2t")
        first.put.assert_called_once()
        end.set()
        video.preparing.result(timeout=2)
        video.reuse_spare()
        self.assertIs(video.active, first)
        self.assertCountEqual(video.available, uploads[1:])
        self.assertFalse(spare.connected)

    def test_direct_upload_holds_last_byte_and_closes_incomplete_request(self):
        for allowed in (False, True):
            with self.subTest(allowed=allowed):
                video = camera.SegmentUpload(CONFIG["endpoint"], "fixture", True)
                connection = video.connection = Mock(timeout=5)
                connection.getresponse.return_value.status = 204
                release = camera.Future()
                release.set_result(allowed)
                args = ("/42?duration=2.000", b"abcdef", "video/mp2t")
                if allowed:
                    video.put(*args, release=release)
                    connection.send.assert_called_once_with(b"f")
                    connection.getresponse.assert_called_once()
                else:
                    with self.assertRaises(OSError):
                        video.put(*args, release=release)
                    connection.close.assert_called_once()
                    connection.send.assert_not_called()
                    connection.getresponse.assert_not_called()
                _, _, prefix, headers = connection.request.call_args.args
                self.assertEqual(bytes(prefix), b"abcde")
                self.assertEqual(headers["Content-Length"], "6")

    def test_direct_and_wrapped_socket_timeouts_support_a_short_retry(self):
        video = camera.SegmentUpload(CONFIG["endpoint"], "fixture", True)
        connection = video.connection = Mock(timeout=5)
        connection.getresponse.side_effect = [socket.timeout(), Mock(status=204), Mock(status=204)]
        args = ("/1", b"part", "video/mp2t")
        with self.assertRaises(TimeoutError):
            video.put(*args)
        connection.close.assert_called_once()
        video.put(*args, timeout=1.5)
        self.assertEqual(connection.timeout, 1.5)
        video.put(*args)
        self.assertEqual(connection.timeout, 5)
        connection.sock.settimeout.assert_called_with(5)

        proxy = camera.SegmentUpload(CONFIG["endpoint"], "fixture", False)
        proxy.opener = Mock()
        proxy.opener.open.side_effect = camera.error.URLError(socket.timeout())
        with self.assertRaises(TimeoutError):
            proxy.put(*args)
        proxy.opener.open.side_effect = camera.error.URLError("other")
        with self.assertRaises(camera.error.URLError):
            proxy.put(*args)

    @patch("unit_camera.time.time", return_value=16 * 3600 + 15)
    def test_water_label_uses_sample_time_even_at_constant_temperature(self, clock):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root, "water.json")
            config = dict(water_state=state, water_asset="probe")

            def label(offset, celsius=22.625, asset="probe"):
                state.write_text(json.dumps(dict(at=(16 * 3600 + offset) * 1000,
                                                 celsius=celsius, asset=asset)))
                return camera.water_label(config)

            self.assertEqual(label(-1), "水温  22.6 °C  采于 23:59:59")
            self.assertEqual(label(9), "水温  22.6 °C  采于 00:00:09")
            self.assertEqual(label(15, 22.75), "水温  22.8 °C  采于 00:00:15")
            for invalid in (label(-15), label(16), label(15, 85), label(15, asset="other")):
                self.assertEqual(invalid, "水温  等待探头")

    def test_bitrate_ceiling_and_audio_opt_in(self):
        default = camera.encoding_args({})
        self.assertEqual(default[default.index("-maxrate") + 1], "1600k")
        self.assertIn("-an", default)
        for kbps in (128, 2400, 3200, 5200):
            args = camera.encoding_args({"max_video_kbps": kbps})
            self.assertEqual(args[args.index("-maxrate") + 1], f"{kbps}k")
        for kbps in (127, 5201):
            with self.assertRaises(ValueError):
                camera.encoding_args({"max_video_kbps": kbps})
        for width in (0, 319, 2303, 2306):
            with self.assertRaises(ValueError):
                camera.encoding_args({"max_video_width": width})
        args = camera.encoding_args(MAIN)
        self.assertEqual(args[args.index("-bufsize") + 1], "1320k")

    def test_short_segments_only_change_keyframe_spacing_and_packaging(self):
        config = dict(MAIN, audio=True, video_enhancement="natural", lens_correction="moderate")
        for invalid in (None, 1, 0, "true", "false"):
            with self.assertRaises(ValueError):
                camera.encoding_args(dict(config, short_segments=invalid))
        for original in camera.AdaptiveVideo(config).profiles:
            short = camera.encoding_args(dict(original, short_segments=True))
            normal = camera.encoding_args(original)
            self.assertEqual(normal, camera.encoding_args(dict(original, short_segments=False)))
            for option, value in (("-g", "20"), ("-force_key_frames", "expr:gte(t,n_forced*1)"),
                                  ("-hls_time", "1"), ("-hls_list_size", "8")):
                normal[normal.index(option) + 1] = value
            self.assertEqual(short, normal)

    def test_short_segments_preserve_pressure_and_recovery_time(self):
        for seconds in (1, 2):
            config = dict(MAIN, short_segments=(seconds == 1))
            policy = camera.AdaptiveVideo(config)
            for t in range(seconds, 9, seconds):
                self.assertEqual(policy.ack(t, seconds, seconds * .9, seconds, 0), t == 8)
            self.assertEqual(policy.current["max_video_width"], 2304 if seconds == 1 else 1280)
            self.assertEqual(camera.segment_seconds(policy.current), 2)
            for t in range(2, 21, 2):
                self.assertEqual(policy.ack(t + 8, 2, .2, 2, 0), t == 20)
            self.assertIs(policy.current, config)

    def test_slow_link_recovers_full_picture_before_short_fragments(self):
        config = dict(MAIN, short_segments=True)
        policy = camera.AdaptiveVideo(config)
        self.assertTrue(policy.error(5))
        self.assertEqual(camera.segment_seconds(policy.current), 2)
        steps = []
        for t in range(2, 81, 2):
            if policy.ack(t, 2, .60, 2, 0):
                steps.append((policy.current["max_video_width"], camera.segment_seconds(policy.current)))
        self.assertEqual(steps, [(854, 2), (1280, 2), (1280, 2), (2304, 2), (2304, 1)])
        self.assertIs(policy.current, config)
        # A failed probe at 1 s retains 2K. The 2 s transfer would fit,
        # but doubling the fixed cost would consume the safety margin.
        self.assertTrue(policy.lower("upload"))
        for t in range(2, 121, 2):
            self.assertFalse(policy.ack(t, 2, 1.4, 2, 0))
        self.assertEqual(policy.current["max_video_width"], 2304)
        self.assertEqual(camera.segment_seconds(policy.current), 2)

    def test_sustained_pressure_falls_back_then_recovers_after_jitter(self):
        policy = camera.AdaptiveVideo(MAIN)
        # A short retry burst and a single dropped segment are both tolerable.
        self.assertFalse(policy.error(.1))
        self.assertFalse(policy.error(.5))
        self.assertFalse(policy.error(1.4))
        self.assertFalse(policy.ack(1, 2, 2.1, 4, 1))
        self.assertFalse(policy.ack(3, 2, .15, 2, 0))
        self.assertFalse(policy.ack(5, 2, .15, 2, 0))
        self.assertIs(policy.current, MAIN)
        for n in range(4):
            self.assertEqual(policy.ack(7 + n * 2, 2, 1.8, 2, 0), n == 3)
        self.assertEqual(policy.current["max_video_width"], 1280)
        self.assertEqual(policy.current["max_video_kbps"], 1300)
        self.assertEqual(policy.current["rtsp"], MAIN["rtsp"])
        self.assertEqual(policy.current["endpoint"], MAIN["endpoint"])
        # One retry slows recovery without discarding all 18 good seconds.
        for now in range(20, 38, 2):
            self.assertFalse(policy.ack(now, 2, .4, 2, 0))
        self.assertFalse(policy.error(.2))
        for now in range(38, 46, 2):
            self.assertEqual(policy.ack(now, 2, .4, 2, 0), now == 44)
        self.assertIs(policy.current, MAIN)
        with self.assertRaises(ValueError):
            camera.AdaptiveVideo(dict(MAIN, fallback_stream="rtsp://other.invalid/stream2"))

    def test_encoder_lag_with_fast_uploads_and_no_skips(self):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(any(policy.ack(i * 2.75, 2, .08, 2.75, 0) for i in range(12)))
        self.assertEqual(policy.current["max_video_width"], 1280)

    def test_old_encoder_lag_at_the_floor_does_not_prevent_recovery(self):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(policy.error(5))
        for i in range(80):
            self.assertFalse(policy.ack(i * 2.75, 2, .4, 2.75, 0))
        self.assertTrue(any(policy.ack(220 + i * 2, 2, .4, 2, 0) for i in range(10)))
        self.assertEqual(policy.current["max_video_width"], 854)
        self.assertEqual(policy.current["max_video_kbps"], 280)

    def test_long_timeout_at_360p_switches_once_before_a_second_timeout(self):
        policy = camera.AdaptiveVideo(dict(CONFIG, max_video_width=640, max_video_kbps=280))
        self.assertTrue(policy.error(5.1))
        self.assertEqual(policy.current["max_video_width"], 640)
        self.assertEqual(policy.current["max_video_kbps"], 128)
        self.assertFalse(policy.error(5.1))
        self.assertFalse(policy.error(5.1))

    def test_short_direct_profiles_keep_cadence_and_prefer_the_main_stream(self):
        for short, direct in ((True, False), (False, True)):
            policy = camera.AdaptiveVideo(dict(MAIN, short_segments=short, direct_ingest=direct))
            self.assertFalse(policy.aligned)
            self.assertTrue(policy.error(15))
            self.assertEqual(camera.segment_seconds(policy.current), 2)
            self.assertFalse(policy.error(60))
        config = dict(MAIN, short_segments=True, direct_ingest=True, audio=True,
                      esp32_audio_socket="/fixture/mic.sock")
        policy = camera.AdaptiveVideo(config)
        self.assertTrue(policy.aligned)
        self.assertEqual([(p["max_video_width"], p["max_video_kbps"], camera.audio_kbps(p))
                          for p in policy.profiles], [(2304, 2200, 80), (1280, 650, 80),
                                                     (1280, 280, 48), (854, 144, 48)])
        self.assertTrue(all(camera.segment_seconds(p) == 1 for p in policy.profiles))
        self.assertTrue(all(p["rtsp"] == MAIN["rtsp"] for p in policy.profiles))
        # Sustained two-second PUTs still deliver one media second per second.
        for t in range(30):
            self.assertFalse(policy.ack(t, 1, 2.35, 1, 0))
        self.assertFalse(policy.error(3))
        self.assertTrue(policy.error(5))
        self.assertEqual(policy.level, 1)
        self.assertTrue(policy.error(10))
        self.assertEqual(policy.level, 3)
        self.assertFalse(policy.error(60))
        # Good connectivity can restore the top rung in one switch.
        self.assertTrue(any(policy.ack(t, 1, .14, 1, 0) for t in range(31)))
        self.assertIs(policy.current, config)

    def test_short_bandwidth_bursts_do_not_switch_the_decoder(self):
        config = dict(MAIN, short_segments=True, direct_ingest=True)
        policy = camera.AdaptiveVideo(config)
        self.assertTrue(policy.error(12))
        for start in range(0, 100, 25):
            for t in range(start, start + 24):
                self.assertFalse(policy.ack(t, 1, .12, 1, 0))
            self.assertFalse(policy.ack(start + 24, 1, 1, 3, 2))
        self.assertEqual(policy.level, 3)
        for t in range(100, 126):
            self.assertFalse(policy.ack(t, 1, .12, 1, 0))
        self.assertFalse(policy.error(.5))
        self.assertFalse(policy.ack(126, 1, .12, 1, 0))
        self.assertEqual(policy.stable, 0)
        for t in range(127, 157):
            self.assertEqual(policy.ack(t, 1, .12, 1, 0), t == 156)
        self.assertIs(policy.current, config)
        # An unsuccessful cross-rung probe returns straight to the last
        # sustainable rate. A brief rebound cannot immediately reverse it.
        for t in range(157, 200):
            self.assertFalse(policy.ack(t, 1, .12, 1, 0))
        self.assertTrue(policy.error(5))
        self.assertEqual(policy.level, 3)
        for t in range(201, 261):
            self.assertEqual(policy.ack(t, 1, .12, 1, 0), t == 260)
        self.assertEqual(policy.level, 1)

    def test_ended_speed_burst_cannot_skip_intermediate_rate(self):
        policy = camera.AdaptiveVideo(dict(MAIN, short_segments=True, direct_ingest=True,
                                           max_video_width=1280, max_video_kbps=650, audio=True))
        self.assertTrue(policy.error(9))
        for t in range(31):
            upload = .063 if t < 25 else .625
            self.assertEqual(policy.ack(t, 1, upload, min(t, 1), 0), t == 30)
        self.assertEqual(policy.current["max_video_kbps"], 280)

    def test_short_direct_recovers_when_uploads_overlap_and_backs_off_a_failed_probe(self):
        policy = camera.AdaptiveVideo(dict(MAIN, short_segments=True, direct_ingest=True))
        self.assertTrue(policy.error(12))
        for t in range(1, 31):
            self.assertEqual(policy.ack(t, 1, .78, 1, 0), t == 30)
        self.assertEqual(policy.current["max_video_width"], 1280)
        # Sequential ACKs falling behind real time must still apply pressure.
        self.assertTrue(any(policy.ack(t, 1, 2.35, 1.5, 0) for t in range(31, 51)))
        self.assertEqual(policy.current["max_video_width"], 854)
        for t in range(51, 111):
            self.assertEqual(policy.ack(t, 1, .78, 1, 0), t == 110)
        self.assertEqual(policy.current["max_video_width"], 1280)

    def test_shared_bandwidth_contention_does_not_trigger_another_immediate_probe(self):
        config = dict(MAIN, short_segments=True, direct_ingest=True, max_video_width=1280,
                      max_video_kbps=500, audio=True)
        policy = camera.AdaptiveVideo(config)
        self.assertFalse(policy.ack(2.5, 1, 1.7, 0, 0))
        self.assertTrue(policy.ack(5.4, 1, 2.9, 2.9, 0))
        self.assertTrue(policy.shared_limit)
        self.assertEqual(policy.current["max_video_kbps"], 280)
        for now in range(60):
            self.assertFalse(policy.ack(6 + now, 1, .98, 1, 0))
        self.assertTrue(any(policy.ack(67 + t, 1, .1, 1, 0) for t in range(40)))
        self.assertFalse(policy.shared_limit)
        self.assertIs(policy.current, config)

    def test_emergency_does_not_need_a_clear_serial_backlog_to_resume_parallel_delivery(self):
        config = dict(MAIN, short_segments=True, direct_ingest=True, max_video_width=1280,
                      max_video_kbps=280, audio=True)
        policy = camera.AdaptiveVideo(config)
        self.assertFalse(policy.ack(1.6, 1, 1.6, 0, 0))
        self.assertTrue(policy.ack(4.6, 1, 3, 3, 0))
        self.assertEqual(policy.current["max_video_width"], 854)
        self.assertFalse(policy.shared_limit)
        # Even the smallest serial body takes longer than a media second.
        # More contention at the floor must not reinstate a serial limit.
        for t in range(4):
            self.assertFalse(policy.ack(8 + 4 * t, 1, 3.8, 4, 1))
            self.assertFalse(policy.shared_limit)
        self.assertEqual(policy.stable, 0)
        # With overlap the same long request time now sustains the stream.
        for t in range(50):
            self.assertFalse(policy.ack(21 + t, 1, 2.35, 1, 0))
        self.assertTrue(any(policy.ack(71 + t, 1, 2.35, 1, 0) for t in range(30)))
        self.assertIs(policy.current, config)
        self.assertTrue(policy.error(5))
        self.assertEqual(policy.cooldowns, [60])
        self.assertFalse(any(policy.ack(105 + t, 1, 2.35, 1, 0) for t in range(100)))

    def test_aligned_tracks_share_six_frames_of_lookahead(self):
        config = dict(MAIN, short_segments=True, direct_ingest=True, max_video_kbps=2400,
                      audio=True, esp32_audio_socket="/fixture/mic.sock")
        profiles = camera.AdaptiveVideo(config).profiles
        self.assertEqual([p["max_video_kbps"] for p in profiles], [2400, 650, 280, 144])
        for index, profile in enumerate(profiles):
            with self.subTest(kbps=profile["max_video_kbps"]):
                args = camera.encoding_args(profile, track=index, start=0)
                self.assertEqual(args.count("-x264-params"), 1)
                params = args[args.index("-x264-params") + 1].split(":")
                self.assertIn("rc-lookahead=6", params)
                self.assertIn("mbtree=1", params)
                self.assertEqual(args[args.index("-tune") + 1], "zerolatency")

    @unittest.skipUnless(FFMPEG, "FFmpeg required for frame quality checks")
    def test_480p_lookahead_reduces_quality_jumps_at_one_second_boundaries(self):
        profile = dict(MAIN, short_segments=True, direct_ingest=True, video_enhancement="natural",
                       max_video_width=854, max_video_kbps=144)
        source = "testsrc2=s=854x480:r=15:d=4"

        def measure(root, lookahead):
            def run(*args):
                return subprocess.run(
                    [FFMPEG, "-nostdin", "-v", "error", "-xerror", *args],
                    cwd=root, check=True, timeout=15, text=True, stdout=subprocess.PIPE).stdout

            args = camera.aligned_encoding_args([profile], "", root)
            if not lookahead:
                # Revert only the lookahead changes, keeping the same VBV and bitrate.
                i = args.index("-x264-params") + 1
                args[i] = ":".join(p for p in args[i].split(":")
                                   if not p.startswith(("rc-lookahead=", "mbtree=")))
            run("-f", "lavfi", "-i", source, *args)
            parts = sorted((root / "0").glob("part-*.ts"))
            self.assertEqual(len(parts), 4)
            # Compare frame by frame to the uncompressed, identically filtered source.
            stats = run("-threads", "1", "-i", "concat:" + "|".join(map(str, parts)),
                        "-f", "lavfi", "-i", source + "," + camera.video_filters(profile, ""),
                        "-filter_complex_threads", "1", "-filter_complex",
                        "[0:v]settb=1/15,setpts=N[v];[v][1:v]ssim=stats_file=-", "-f", "null", "-")
            scores = [float(x) for x in re.findall(r"All:([\d.]+)", stats)]
            self.assertEqual(len(scores), 60)
            jumps = [abs(scores[i] - scores[i-1]) for i in (15, 30, 45)]
            return sum(scores) / len(scores), sum(jumps) / len(jumps)

        with tempfile.TemporaryDirectory() as baseline, tempfile.TemporaryDirectory() as current:
            old_quality, old_jump = measure(Path(baseline), False)
            quality, jump = measure(Path(current), True)
            self.assertGreater(quality, old_quality)
            self.assertLess(jump, old_jump / 2)

    @unittest.skipUnless(FFMPEG, "FFmpeg required for synchronized HLS")
    def test_aligned_outputs_share_boundaries_overlay_and_external_audio(self):
        config = dict(MAIN, short_segments=True, direct_ingest=True, video_enhancement="natural",
                      lens_correction="moderate", audio=True, esp32_audio_socket="/fixture/mic.sock",
                      esp32_denoise="natural")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            profiles = camera.AdaptiveVideo(config).profiles
            # A font-independent stand-in for the water label.
            overlay = ",drawbox=x=5:y=5:w=120:h=32:color=white"
            args = camera.aligned_encoding_args(profiles, overlay, root)
            graph = args[args.index("-filter_complex") + 1]
            for operation in ("drawbox", "lenscorrection", "hqdn3d"):
                self.assertEqual(graph.count(operation), 1)
            self.assertEqual(args.count("1:a:0"), len(profiles))
            # A 16 kHz substitute for the microphone. No RTSP or real sockets.
            subprocess.run([FFMPEG, "-nostdin", "-v", "error", "-xerror", "-f", "lavfi", "-i",
                            "testsrc2=s=2304x1296:r=15:d=2", "-f", "lavfi", "-i",
                            "sine=frequency=660:sample_rate=16000:duration=2", *args],
                           cwd=root, timeout=30, check=True)
            original = {}
            for index, size in enumerate(("2304x1296", "1280x720", "1280x720", "854x480")):
                folder = root / str(index)
                manifest = (folder / "live.m3u8").read_text()
                self.assertEqual(manifest, (root / "0" / "live.m3u8").read_text())
                parts = sorted(folder.glob("part-*.ts"))
                self.assertEqual(len(parts), 2)
                for part in parts:
                    decoded = subprocess.run(
                        [FFMPEG, "-v", "error", "-xerror", "-copyts", "-i", str(part),
                         "-map", "0:v", "-map", "0:a", "-f", "framemd5", "-"],
                        timeout=10, check=True, capture_output=True, text=True).stdout
                    self.assertIn("#dimensions 0: " + size, decoded)
                    self.assertIn("#sample_rate 1: 48000", decoded)
                    times = re.findall(r"^([01],\s*\d+,\s*\d+,\s*\d+),", decoded, re.M)
                    self.assertEqual(sum(t.startswith("0,") for t in times), 15)
                    self.assertTrue(any(t.startswith("1,") for t in times))
                    if index == 0:
                        original[part.name] = times
                    else:
                        self.assertEqual(times, original[part.name])

    def test_emergency_recovers_full_resolution_with_request_overhead_and_jitter(self):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(policy.error(4))
        self.assertEqual(policy.current["max_video_width"], 854)
        self.assertEqual(policy.current["max_video_kbps"], 128)
        restored = []
        gap = 0
        for now in range(0, 62, 2):
            # 2s fragments take 0.7s to acknowledge, with +/-0.1s jitter.
            upload = .7 + (.1 if now % 4 else -.1)
            if policy.ack(now, 2, upload, gap, 0):
                restored.append((now, policy.current["max_video_width"]))
                policy.reset()  # serve() restarts FFmpeg at each switch.
                gap = 0
            else:
                gap = 2
        self.assertEqual(restored, [(10, 854), (22, 1280), (34, 1280), (56, 2304)])
        self.assertIs(policy.current, MAIN)

    def test_emergency_detail_and_recovery_with_headroom(self):
        policy = camera.AdaptiveVideo(dict(MAIN, audio=True, short_segments=True))
        self.assertTrue(policy.error(5))
        args = camera.encoding_args(policy.current)
        for option, expected in (("-maxrate", "128k"), ("-preset", "medium"), ("-b:a", "80k")):
            self.assertEqual(args[args.index(option) + 1], expected)
        # Enough headroom to avoid restarting at another 854-wide profile.
        for t in range(2, 11, 2):
            self.assertEqual(policy.ack(t, 2, .35, 2, 0), t == 10)
        self.assertEqual(policy.current["max_video_width"], 1280)
        self.assertEqual(policy.current["max_video_kbps"], 560)
        args = camera.encoding_args(policy.current)
        self.assertEqual(args[args.index("-preset") + 1], "veryfast")
        # A failed jump puts 720p in cooldown. Even on another fast window,
        # try the intermediate bitrate before probing that profile again.
        self.assertTrue(policy.error(5))
        for t in range(12, 21, 2):
            self.assertEqual(policy.ack(t, 2, .35, 2, 0), t == 20)
        self.assertEqual(policy.current["max_video_kbps"], 280)
        for t in range(22, 41, 2):
            self.assertEqual(policy.ack(t, 2, .35, 2, 0), t == 40)
        self.assertEqual(policy.current["max_video_width"], 1280)

    def test_mic_budget_retains_480p_and_leaves_upload_headroom(self):
        config = dict(MAIN, audio=True, esp32_audio_socket="/fixture/mic.sock")
        policy = camera.AdaptiveVideo(config)
        self.assertTrue(policy.error(5))
        self.assertEqual(policy.current["rtsp"], MAIN["rtsp"])
        self.assertEqual(policy.current["max_video_width"], 854)
        self.assertLess(camera.profile_kbps(policy.current), 128 + 80)
        args = camera.encoding_args(policy.current)
        for option, expected in (("-maxrate", "144k"), ("-preset", "medium"), ("-b:a", "48k"),
                                 ("-ar", "48000"), ("-bufsize", "144k")):
            self.assertEqual(args[args.index(option) + 1], expected)
        self.assertEqual([camera.audio_kbps(p) for p in policy.profiles], [80, 80, 80, 48, 48])
        limited = camera.AdaptiveVideo(dict(config, max_video_width=640, max_video_kbps=128))
        self.assertFalse(limited.error(5))
        self.assertEqual(limited.current["max_video_kbps"], 128)
        self.assertEqual(limited.current["max_video_width"], 640)

    def test_steady_one_second_put_can_recover_but_back_off_on_failure(self):
        policy = camera.AdaptiveVideo(dict(MAIN, audio=True, esp32_audio_socket="/fixture/mic.sock"))
        self.assertTrue(policy.error(5))
        for t in range(2, 41, 2):
            self.assertEqual(policy.ack(t, 2, 1, 2, 0), t == 40)
        self.assertEqual(policy.current["max_video_kbps"], 280)
        self.assertTrue(policy.error(5))
        for t in range(2, 81, 2):
            self.assertEqual(policy.ack(t + 45, 2, 1, 2, 0), t == 80)
        self.assertEqual(policy.current["max_video_kbps"], 280)

    def test_audio_does_not_scale_up_with_video(self):
        for audio in (False, True):
            policy = camera.AdaptiveVideo(dict(MAIN, audio=audio))
            self.assertTrue(policy.error(4))
            self.assertFalse(any(policy.ack(i, 2, 1.35, 2, 0) for i in range(0, 120, 2)))
            # Only the audio profile has enough margin for a fast promotion.
            promoted = any(policy.ack(i, 2, .9, 2, 0) for i in range(120, 150, 2))
            self.assertEqual(promoted, audio)

    def test_failed_probes_back_off_only_the_failed_profile_and_expire(self):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(policy.error(5))
        now = 0
        for wait in (10, 20, 40, 80, 120, 120):
            for elapsed in range(2, wait + 1, 2):
                now += 2
                self.assertEqual(policy.ack(now, 2, .4, 2, 0), elapsed == wait)
            policy.reset()
            self.assertEqual(policy.current["max_video_width"], 854)
            for n in range(4):
                now += 2
                self.assertEqual(policy.ack(now, 2, 1.9, 2, 0), n == 3)
            self.assertEqual(policy.current["max_video_kbps"], 128)
            self.assertEqual(policy.cooldowns[:-1], [20, 10, 10])
        # Stay on 480p with a healthy link that cannot also sustain 720p.
        for i in range(60):
            now += 2
            self.assertEqual(policy.ack(now, 2, .4, 2, 0), i == 59)
        for _ in range(16):
            now += 2
            self.assertFalse(policy.ack(now, 2, 1.35, 2, 0))
        self.assertEqual(policy.cooldowns, [20, 10, 10, 10])
        self.assertTrue(policy.error(4))
        self.assertEqual(policy.cooldowns[-1], 10)

    def test_congested_720p_falls_further_and_only_recovers_with_headroom(self):
        policy = camera.AdaptiveVideo(MAIN)
        # Even prolonged congestion should never select the camera's substream.
        for expected in (1300, 560, 280, 128):
            for i in range(4):
                self.assertEqual(policy.ack(i * 3, 2, 2.9, 3, 0), i == 3)
            self.assertEqual(policy.current["max_video_kbps"], expected)
            self.assertEqual(policy.current["rtsp"], MAIN["rtsp"])
        # Usable for this profile alone: do not oscillate to the higher bitrate.
        for i in range(360):
            self.assertFalse(policy.ack(10 + i * 2, 2, 1.35, 2, 0))
        self.assertEqual(policy.current["max_video_kbps"], 128)
        restored = []
        for i in range(300):
            if policy.ack(730 + i * 2, 2, .24, 2, 0):
                restored.append(policy.current["max_video_width"])
        # The smoothed cost still includes the earlier congestion.
        self.assertEqual(restored, [854, 1280, 1280, 2304])
        self.assertIs(policy.current, MAIN)

    def test_source_loss_at_any_level_uses_backup_then_retries_primary_at_same_rate(self):
        config = dict(MAIN, short_segments=True)
        for level in range(len(camera.AdaptiveVideo(config).profiles)):
            with self.subTest(level=level):
                policy = camera.AdaptiveVideo(config)
                for _ in range(level):
                    self.assertTrue(policy.lower("congestion"))
                before = policy.current["max_video_kbps"]
                self.assertTrue(policy.source_interrupted())
                self.assertTrue(policy.current["rtsp"].endswith("/stream2"))
                self.assertFalse(policy.source_interrupted())
                rate = policy.current["max_video_kbps"]
                self.assertLessEqual(rate, before)
                # Even when there is too little bandwidth for a bitrate
                # increase, a working primary can restore more detail.
                for t in range(0, 21, 2):
                    self.assertEqual(policy.ack(t, 2, 1.35, 2, 0), t == 20)
                self.assertEqual(policy.current["rtsp"], MAIN["rtsp"])
                self.assertEqual(policy.current["max_video_kbps"], rate)
                self.assertTrue(policy.source_interrupted())
                for t in range(0, 41, 2):
                    self.assertEqual(policy.ack(30 + t, 2, .2, 2, 0), t == 40)
                self.assertEqual(policy.current["rtsp"], MAIN["rtsp"])
        self.assertFalse(camera.AdaptiveVideo(CONFIG).source_interrupted())

    def test_primary_probes_require_continuous_backup_and_keep_cooldown_after_a_bad_probe(self):
        policy = camera.AdaptiveVideo(dict(MAIN, direct_ingest=True, short_segments=True))
        self.assertTrue(policy.source_interrupted())
        for t in range(45):
            self.assertFalse(policy.ack(t, 1, .03, 1, 0))
        # An interruption, then a catch-up burst, must not buy a probe.
        self.assertFalse(policy.ack(50, 1, .03, 6, 0))
        for _ in range(5):
            self.assertFalse(policy.ack(50, 1, .03, 0, 0))
        for t in range(51, 96):
            self.assertEqual(policy.ack(t, 1, .03, 1, 0), t == 95)
        self.assertTrue(policy.probing_primary)
        self.assertFalse(policy.on_backup)
        # The primary manages 35 s with no errors. This used to completely
        # erase the cooldown before the next interruption.
        for t in range(100, 136):
            policy.ack(t, 1, .03, 1, 0)
        self.assertFalse(policy.probing_primary)
        self.assertTrue(policy.source_interrupted())
        for t in range(140, 231):
            self.assertEqual(policy.ack(t, 1, .03, 1, 0), t == 230)
        self.assertTrue(policy.probing_primary)
        self.assertEqual(policy.primary_wait, 180)
        for t in range(240, 400):
            policy.ack(t, 1, .03, 1, 0)
        self.assertEqual(policy.primary_wait, 45)

    def test_backup_recovers_hd_without_reopening_camera_or_losing_probe_progress(self):
        policy = camera.AdaptiveVideo(dict(MAIN, direct_ingest=True, short_segments=True))
        self.assertTrue(policy.error(10))
        self.assertTrue(policy.source_interrupted())
        self.assertEqual(policy.current["max_video_width"], 854)
        for t in range(31):
            self.assertEqual(policy.ack(t, 1, .03, 1 if t else 0, 0), t == 30)
        self.assertTrue(policy.on_backup)
        self.assertEqual(policy.current["max_video_kbps"], 650)
        self.assertEqual(policy.source_stable, 30)
        for t in range(31, 47):
            self.assertEqual(policy.ack(t, 1, .03, 1, 0), t == 46)
        self.assertTrue(policy.probing_primary)
        self.assertIsNone(policy.probe_from)
        # Each failed attempt leaves a longer window for useful playback,
        # even while the backup itself is perfectly smooth.
        for wait in (90, 180, 360, 600, 600):
            self.assertTrue(policy.source_interrupted())
            for t in range(wait):
                self.assertFalse(policy.ack(t, 1, .03, 1, 0))
                self.assertTrue(policy.on_backup)
            self.assertTrue(policy.ack(wait, 1, .03, 1, 0))
            self.assertTrue(policy.probing_primary)

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_only_distinct_primary_camera_waits_trigger_early_failover(self, clock, proc, upload):
        for backup, second_ack, early in ((False, 5, True), (True, 5, False), (False, 25, False)):
            with self.subTest(backup=backup, second_ack=second_ack):
                policy = camera.AdaptiveVideo(dict(MAIN, direct_ingest=True, short_segments=True))
                if backup:
                    policy.source_interrupted()
                clock.monotonic.return_value = 0
                # A single pause seen twice is still one event. The second
                # successful PUT may also have taken a long time.
                caught_up = [(second_ack, 3)] if second_ack > 5 else []
                ticks = iter([(1, 1), (3.5, None), (4, None), (5, 2), *caught_up,
                              (second_ack + 2.5, None), (second_ack + 3, 3 + len(caught_up))])

                def poll():
                    event = next(ticks, None)
                    if event is None:
                        return 0
                    now, seq = event
                    clock.monotonic.return_value = now
                    if seq:
                        root = Path(proc.call_args.kwargs["cwd"], str(policy.level))
                        (root / f"part-{seq}.ts").write_bytes(bytes([seq]))
                        (root / "live.m3u8").write_text(playlist(seq, seconds=1))

                def put(_suffix, body, *_args, **_kwargs):
                    if body == bytes([2]):
                        clock.monotonic.return_value = second_ack

                proc.return_value.poll.side_effect = poll
                upload.return_value.put.reset_mock()
                upload.return_value.put.side_effect = put
                camera.relay(policy.current, adaptive=policy, snapshots=Mock())
                self.assertEqual(upload.return_value.put.call_count, 2 if early else 3 + len(caught_up))

    def test_reopen_productive_backup_but_do_not_get_stuck_on_a_broken_substream(self):
        policy = camera.AdaptiveVideo(dict(MAIN, direct_ingest=True, short_segments=True))
        self.assertTrue(policy.source_interrupted())
        for t in range(10):
            self.assertFalse(policy.ack(t, 1, .02, 1, 0))
        self.assertTrue(policy.source_interrupted())
        self.assertTrue(policy.current["rtsp"].endswith("/stream2"))
        self.assertFalse(policy.ack(20, 1, .02, 0, 0))
        self.assertFalse(policy.source_interrupted())

    def test_low_manual_ceilings_never_upscale_or_reopen_identical_profiles(self):
        limited = dict(CONFIG, max_video_width=640, max_video_kbps=480)
        policy = camera.AdaptiveVideo(limited)
        self.assertEqual(len(policy.profiles), 3)
        self.assertTrue(policy.lower("limited"))
        self.assertEqual(policy.current["max_video_width"], 640)
        self.assertTrue(policy.lower("limited"))
        self.assertEqual(policy.current["max_video_width"], 640)
        self.assertEqual(policy.current["max_video_kbps"], 128)
        self.assertFalse(policy.lower("minimum"))
        smallest = camera.AdaptiveVideo(dict(limited, max_video_width=320, max_video_kbps=128))
        self.assertFalse(smallest.lower("minimum"))
        self.assertFalse(any(smallest.ack(i, 2, 3, 3, 0) for i in range(10)))

    @patch("unit_camera.time")
    @patch("unit_camera.relay")
    def test_failed_camera_start_uses_backup_and_bounded_reconnect(self, relay, clock):
        clock.monotonic.return_value = 1
        for short in (False, True):
            relay.reset_mock()
            clock.reset_mock()
            relay.side_effect = [None] * 14 + [PermissionError()]
            with self.assertRaises(PermissionError):
                camera.serve(dict(MAIN, short_segments=short), "local.mp4")
            primary = MAIN["rtsp"]
            backup = primary.replace("/stream1", "/stream2")
            self.assertEqual([c.args[0]["rtsp"] for c in relay.call_args_list],
                             [primary, backup] * 7 + [primary])
            self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [2, 4, 8, 16, 30, 30, 30])

    @patch("unit_camera.sys.stderr", new_callable=StringIO)
    @patch("unit_camera.make_uploader")
    @patch("unit_camera.relay")
    @patch("unit_camera.time")
    def test_pinned_camera_waits_for_a_match_before_opening_rtsp(self, clock, relay, upload, log):
        old = "rtsp://fixture:secret@192.168.1.2/stream1"
        new = old.replace(".2/", ".3/")
        config = dict(MAIN, camera_identity="fixture-id", rtsp=old, adaptive_video=False)
        lookup = Mock(side_effect=[OSError(old), None, None, None, None, None, new])
        clock.sleep.side_effect = [None] * 6 + [AssertionError("unexpected retry")]
        relay.side_effect = PermissionError("revoked")
        with patch.dict("sys.modules", unit_lan=Mock(rediscover_camera=lookup)):
            with self.assertRaisesRegex(PermissionError, "revoked"):
                camera.serve(config)
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [2, 4, 8, 16, 30, 30])
        relay.assert_called_once()
        self.assertEqual(relay.call_args.args[0], dict(config, rtsp=new))
        self.assertEqual(config["rtsp"], old)
        self.assertNotIn("secret", log.getvalue())
        self.assertNotIn("fixture-id", log.getvalue())
        self.assertNotIn("192.168.", log.getvalue())

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.relay")
    @patch("unit_camera.time")
    def test_missing_discovery_module_or_empty_pin_never_uses_an_old_address(self, clock, relay, upload):
        clock.sleep.side_effect = InterruptedError("stop")
        for identity, module in (("fixture-id", None), (None, Mock()), ({}, Mock()), ("", Mock())):
            with self.subTest(identity=identity), patch.dict("sys.modules", unit_lan=module):
                with self.assertRaisesRegex(InterruptedError, "stop"):
                    camera.serve(dict(MAIN, camera_identity=identity))
        relay.assert_not_called()

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.relay")
    @patch("unit_camera.time")
    def test_pinned_source_rechecks_hardware_on_profile_change_and_rebuilds_profiles(self, clock, relay, upload):
        old = MAIN["rtsp"]
        new = old.replace("cam.invalid", "new.invalid")
        config = dict(MAIN, camera_identity="fixture-id", short_segments=True)
        clock.monotonic.return_value = 1
        clock.sleep.side_effect = [None, AssertionError("unexpected retry")]
        lookup = Mock(side_effect=[old, new, new, new])
        current = Mock(return_value=True)
        # Profile switch, primary loss, new primary loss, backup loss, revocation.
        relay.side_effect = [True, None, None, None, PermissionError()]
        with patch.dict("sys.modules", unit_lan=Mock(rediscover_camera=lookup, camera_address_current=current)):
            with self.assertRaises(PermissionError):
                camera.serve(config)
        current.assert_called_once_with(config)
        self.assertEqual([c.args[0]["rtsp"] for c in relay.call_args_list],
                         [old, old, new, new.replace("/stream1", "/stream2"), new])
        self.assertEqual([c.args[0]["rtsp"] for c in lookup.call_args_list], [old, old, new, new])
        self.assertEqual(config["rtsp"], old)
        clock.sleep.assert_called_once_with(2)

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.relay")
    @patch("unit_camera.time")
    def test_profile_change_needs_full_discovery_if_hardware_check_is_inconclusive(self, clock, relay, upload):
        config = dict(MAIN, camera_identity="fixture-id")
        old = config["rtsp"]
        new = old.replace("cam.invalid", "new.invalid")
        for check in (Mock(return_value=False), Mock(side_effect=OSError("offline")), None):
            with self.subTest(check=check):
                lookup = Mock(side_effect=[old, None, new])
                module = Mock(spec=["rediscover_camera"], rediscover_camera=lookup)
                if check is not None:
                    module.camera_address_current = check
                relay.reset_mock()
                relay.side_effect = [True, PermissionError()]
                clock.sleep.side_effect = [None, AssertionError("unexpected retry")]
                with patch.dict("sys.modules", unit_lan=module):
                    with self.assertRaises(PermissionError):
                        camera.serve(config)
                self.assertEqual(lookup.call_count, 3)
                self.assertEqual([c.args[0]["rtsp"] for c in relay.call_args_list], [old, new])

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.relay", side_effect=PermissionError())
    def test_fixture_and_unpinned_source_do_not_discover(self, relay, upload):
        lookup = Mock()
        with patch.dict("sys.modules", unit_lan=Mock(rediscover_camera=lookup)):
            for config, fixture in ((MAIN, None), (dict(MAIN, camera_identity="fixture-id"), "local.mp4")):
                with self.assertRaises(PermissionError):
                    camera.serve(config, fixture)
        lookup.assert_not_called()

    def test_short_stalls_preserve_order_long_stalls_bound_backlog(self):
        self.assertEqual(camera.next_segment(playlist(8, 9, 10), 8), ("2.000", 9))
        self.assertEqual(camera.next_segment(playlist(8, 9, 10), 9), ("2.000", 10))
        self.assertIsNone(camera.next_segment(playlist(8, 9, 10), 10))
        self.assertEqual(camera.next_segment(playlist(8, 9, 10, 11), 8), ("2.000", 9))
        self.assertEqual(camera.next_segment(playlist(8, 9, 10, 11), 7), ("2.000", 10))
        self.assertEqual(camera.next_segment(playlist(20, 21, 22, 23), 10), ("2.000", 22))
        short = playlist(*range(10, 18), seconds=1)
        self.assertEqual(camera.next_segment(short, 11, 1), ("1.000", 12))
        self.assertEqual(camera.next_segment(short, 10, 1), ("1.000", 14))
        self.assertEqual(camera.next_segment(short, -1, 1), ("1.000", 14))
        self.assertIsNone(camera.next_segment(short, 17, 1))

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_short_segments_catch_up_after_lost_ack_and_preserve_snapshot_rate(self, clock, proc, upload):
        config = dict(MAIN, short_segments=True)
        policy = camera.AdaptiveVideo(config)
        clock.monotonic.return_value = 0
        snapshots = Mock()

        def publish(*args, cwd, **kwargs):
            for seq in range(10, 19):
                Path(cwd, f"part-{seq}.ts").write_bytes(bytes([seq]))
            Path(cwd, "live.m3u8").write_text(playlist(10, 11, seconds=1))
            return proc.return_value

        def put(suffix, body, content_type, *, timeout=5):
            if upload.return_value.put.call_count == 2:
                clock.monotonic.return_value += 6
                raise TimeoutError()
            if body in (bytes([11]), bytes([17])):
                start = 10 if body == bytes([11]) else 11
                Path(proc.call_args.kwargs["cwd"], "live.m3u8").write_text(
                    playlist(*range(start, start + 8), seconds=1))
            clock.monotonic.return_value += .2

        proc.side_effect = publish
        proc.return_value.poll.side_effect = [None] * 9 + [0]
        upload.return_value.put.side_effect = put
        camera.relay(config, "local.mp4", policy, snapshots=snapshots)
        sent = upload.return_value.put.call_args_list
        self.assertEqual([c.args[1][0] for c in sent], [10, 11, 11, *range(12, 19)])
        self.assertEqual(sent[2].kwargs, {"timeout": 1.5})
        self.assertEqual([c.args[0] for c in snapshots.call_args_list], ["/12?duration=1.000", "/18?duration=1.000"])
        self.assertIs(policy.current, config)
        clock.sleep.assert_not_called()

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_isolated_timeout_replays_once_then_catches_up_or_falls_back(self, clock, proc, upload):
        def publish(*args, cwd, **kwargs):
            root = Path(cwd)
            for seq in range(10, 15):
                (root / f"part-{seq}.ts").write_bytes(str(seq).encode())
            (root / "live.m3u8").write_text(playlist(10, 11))
            return proc.return_value

        for lapse, failure in [(5, None), (5, TimeoutError()), (5, PermissionError()), (7, None)]:
            with self.subTest(lapse=lapse, failure=failure):
                sent = []
                policy = camera.AdaptiveVideo(MAIN)
                clock.monotonic.return_value = 0
                proc.side_effect = publish
                proc.return_value.poll.side_effect = [None] * 5 + [0]

                def put(suffix, body, content_type, *, timeout=5):
                    sent.append((int(body), timeout))
                    if len(sent) == 2:
                        # The next fragment closes two seconds after the first.
                        clock.monotonic.return_value += 2 + lapse
                        raise TimeoutError()
                    if len(sent) == 3:
                        if failure:
                            raise failure
                        Path(proc.call_args.kwargs["cwd"], "live.m3u8").write_text(playlist(11, 12, 13, 14))
                    clock.monotonic.return_value += .5

                upload.return_value.put.side_effect = put
                if isinstance(failure, PermissionError):
                    with self.assertRaises(PermissionError):
                        camera.relay(MAIN, "local.mp4", policy, snapshots=lambda *_: None)
                else:
                    camera.relay(MAIN, "local.mp4", policy, snapshots=lambda *_: None)
                expected = [(10, 5), (11, 5)]
                if lapse == 5:
                    expected.append((11, 1.5))
                if lapse == 5 and not failure:
                    expected.extend([(12, 5), (13, 5), (14, 5)])
                self.assertEqual(sent, expected)
                fallback = isinstance(failure, TimeoutError) or lapse > 5
                self.assertEqual(policy.current["max_video_width"], 854 if fallback else 2304)
                self.assertEqual(policy.current["max_video_kbps"], 128 if fallback else 2200)
        clock.sleep.assert_not_called()

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_upload_retry_reads_current_playlist_and_stops_on_revocation(self, clock, proc, upload):
        clock.monotonic.return_value = 0
        proc.return_value.poll.side_effect = [None] * 5 + [0]
        sent = []

        def publish(*args, cwd, **kwargs):
            root = Path(cwd)
            for seq in range(100, 114):
                (root / f"part-{seq}.ts").write_bytes(str(seq).encode())
            (root / "live.m3u8").write_text(playlist(100))
            return proc.return_value

        def put(suffix, body, content_type):
            sent.append(int(body))
            if len(sent) == 1:
                Path(proc.call_args.kwargs["cwd"], "live.m3u8").write_text(playlist(110, 111, 112, 113))
                raise OSError("offline")
            if len(sent) == 3:
                raise PermissionError("revoked")

        proc.side_effect = publish
        upload.return_value.put.side_effect = put
        with self.assertRaises(PermissionError):
            camera.relay(CONFIG, "local.mp4")
        self.assertEqual(sent, [100, 112, 113])
        clock.sleep.assert_called_once_with(.25)
        proc.return_value.terminate.assert_called_once()

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_emergency_after_cumulative_failed_put_time(self, clock, proc, upload):
        policy = camera.AdaptiveVideo(MAIN)
        clock.monotonic.return_value = 0
        proc.return_value.poll.side_effect = [None] * 5 + [0]

        def advance(seconds):
            clock.monotonic.return_value += seconds

        def failed_put(*args):
            advance(.1)
            raise OSError("offline")

        def publish(*args, cwd, **kwargs):
            Path(cwd, "part-1.ts").write_bytes(b"fixture")
            Path(cwd, "live.m3u8").write_text(playlist(1))
            return proc.return_value

        proc.side_effect = publish
        clock.sleep.side_effect = advance
        upload.return_value.put.side_effect = failed_put
        self.assertTrue(camera.relay(policy.current, "local.mp4", policy))
        self.assertEqual(policy.current["max_video_kbps"], 128)
        self.assertEqual(upload.return_value.put.call_count, 5)
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [.25, .5, 1, 2])

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_minimum_profile_retries_within_one_segment(self, clock, proc, upload):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(policy.error(4))
        clock.monotonic.return_value = 0
        proc.return_value.poll.side_effect = [None] * 6 + [0]

        def publish(*args, cwd, **kwargs):
            Path(cwd, "part-1.ts").write_bytes(b"fixture")
            Path(cwd, "live.m3u8").write_text(playlist(1))
            return proc.return_value

        proc.side_effect = publish
        upload.return_value.put.side_effect = OSError("offline")
        camera.relay(policy.current, "local.mp4", policy)
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [.25, .5, 1, 2, 2, 2])
        self.assertEqual(upload.return_value.put.call_count, 6)

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_cold_encoder_gets_twenty_seconds_to_start(self, clock, proc, upload):
        clock.monotonic.side_effect = [0, 19.9, 20]
        proc.return_value.poll.side_effect = [None, None]
        camera.relay(CONFIG, "local.mp4")
        clock.sleep.assert_called_once_with(.1)
        proc.return_value.terminate.assert_called_once()
        upload.return_value.put.assert_not_called()

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_primary_probe_has_a_short_deadline_and_does_not_drop_requested_audio(self, clock, proc, upload):
        for audio, mic in ((False, False), (True, False), (True, True)):
            with self.subTest(audio=audio, mic=mic):
                config = dict(MAIN, direct_ingest=True, short_segments=True, audio=audio)
                if mic:
                    config["esp32_audio_socket"] = "/fixture/mic.sock"
                policy = camera.AdaptiveVideo(config)
                policy.source_interrupted()
                for t in range(46):
                    policy.ack(t, 1, .01, 1, 0)
                self.assertTrue(policy.probing_primary)
                proc.reset_mock()
                clock.reset_mock()
                clock.monotonic.side_effect = [0, 6.9, 7]
                proc.return_value.poll.side_effect = [None, None]
                proc.return_value.wait.side_effect = [subprocess.TimeoutExpired("ffmpeg", .5), 0]
                with patch("unit_camera.microphone") as microphone:
                    microphone.return_value.__enter__.return_value = Mock() if mic else None
                    camera.relay(policy.current, adaptive=policy, snapshots=Mock())
                args = proc.call_args.args[0]
                if audio and not mic:
                    self.assertNotIn("-allowed_media_types", args)
                    self.assertIn("0:a:0?", args)
                else:
                    inputs = args[:args.index("-i")]
                    self.assertEqual(inputs[inputs.index("-allowed_media_types") + 1], "video")
                    self.assertEqual(inputs[inputs.index("-analyzeduration") + 1], "500000")
                clock.sleep.assert_called_once_with(.1)
                self.assertEqual(proc.return_value.wait.call_args_list[0].kwargs, {"timeout": .5})
                proc.return_value.kill.assert_called_once()
                self.assertTrue(policy.source_interrupted())
                self.assertTrue(policy.on_backup)
                self.assertFalse(policy.probing_primary)
        upload.return_value.put.assert_not_called()

    @patch("unit_camera.make_uploader")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_aligned_stream_with_fallback_leaves_time_to_rediscover_after_stall(self, clock, proc, upload):
        policy = camera.AdaptiveVideo(dict(MAIN, direct_ingest=True, short_segments=True))

        def publish(*args, cwd, **kwargs):
            Path(cwd, "0/part-1.ts").write_bytes(b"fixture")
            Path(cwd, "0/live.m3u8").write_text(playlist(1, seconds=1))
            return proc.return_value

        proc.side_effect = publish
        clock.monotonic.return_value = 0
        ticks = iter([4, 10.9, 11])

        def poll():
            clock.monotonic.return_value = next(ticks)

        proc.return_value.poll.side_effect = poll
        camera.relay(policy.current, adaptive=policy, snapshots=Mock())
        clock.sleep.assert_called_once_with(.1)
        upload.return_value.put.assert_called_once()
        proc.return_value.terminate.assert_called_once()

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_live_encoder_is_reaped_after_ten_seconds_without_a_segment(self, clock, proc, upload):
        def publish(*args, cwd, **kwargs):
            Path(cwd, "part-1.ts").write_bytes(b"fixture")
            Path(cwd, "live.m3u8").write_text(playlist(1))
            return proc.return_value

        proc.side_effect = publish
        clock.monotonic.side_effect = [0, 4, 4, 13.9, 14]
        proc.return_value.poll.side_effect = [None] * 3
        camera.relay(CONFIG, "local.mp4")
        clock.sleep.assert_called_once_with(.1)
        proc.return_value.terminate.assert_called_once()
        upload.return_value.put.assert_called_once()

    @patch("unit_camera.send_snapshot")
    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    def test_reconnect_does_not_wait_for_or_queue_behind_a_slow_snapshot(self, proc, upload, send):
        started, release = threading.Event(), threading.Event()
        completed = []
        images, primary, backup = Mock(), Mock(), Mock()
        upload.side_effect = [images, primary, backup]

        def snapshot(*args):
            started.set()
            completed.append(release.wait(3))

        def publish(*args, cwd, **kwargs):
            if proc.call_count == 2:
                self.assertTrue(started.wait(3))
                self.assertFalse(completed)
                primary.close.assert_called_once()
                images.close.assert_not_called()
            numbers = (3,) if proc.call_count == 1 else (6, 7)
            for seq in numbers:
                Path(cwd, f"part-{seq}.ts").write_bytes(bytes([seq]))
            Path(cwd, "live.m3u8").write_text(playlist(*numbers))
            return proc.return_value

        def put(suffix, body, media_type):
            if body == bytes([7]):
                release.set()
                raise PermissionError("revoked")

        proc.side_effect = publish
        proc.return_value.poll.side_effect = [None, 1, None, None]
        send.side_effect = snapshot
        backup.put.side_effect = put
        with self.assertRaisesRegex(PermissionError, "revoked"):
            camera.serve(MAIN, "local.mp4")
        self.assertEqual(completed, [True])
        send.assert_called_once_with("ffmpeg", images, "/3?duration=2.000", bytes([3]))
        self.assertEqual(backup.put.call_count, 2)
        backup.close.assert_called_once()
        images.close.assert_called_once()

    @unittest.skipUnless(FFMPEG, "FFmpeg required for local HLS encoding")
    def test_independently_decodable_segments(self):
        corrected = camera.AdaptiveVideo(dict(MAIN, lens_correction="moderate", video_enhancement="natural")).profiles
        for size, rate, duration, dimensions, frames, audio, options in (
            ("640x360", "15", 6, "640x360", 30, True, MAIN),
            ("640x360", "15000/1001", 6, "640x360", 30, False, {}),
            ("1920x1080", "30", 2, "1280x720", 40, False, {}),
            ("2304x1296", "15", 4, "2304x1296", 30, True, MAIN),
            ("2304x1296", "15", 2, "2304x1296", 30, True, corrected[0]),
            ("2304x1296", "15", 2, "2304x1296", 15, True, dict(corrected[0], short_segments=True)),
            ("640x360", "15000/1001", 6, "640x360", 15, False, dict(MAIN, short_segments=True)),
            ("640x360", "30", 2, "640x360", 20, True, dict(corrected[-1], short_segments=True)),
            ("640x360", "15", 2, "640x360", 30, True, corrected[-1]),
            ("426x240", "15", 2, "426x240", 30, True, corrected[-1]),
            ("2304x1296", "15", 4, "1280x720", 30, True, corrected[2]),
            ("1280x720", "15", 4, "854x480", 30, True, corrected[3]),
            ("2304x1296", "15", 4, "854x480", 30, True, corrected[4]),
            ("2304x1296", "20", 2, "2304x1296", 40, False, dict(MAIN, max_video_kbps=5200)),
            ("1920x1440", "15", 2, "1728x1296", 30, False, MAIN),
        ):
            with self.subTest(size=size, rate=rate, dimensions=dimensions, duration=duration), \
                 tempfile.TemporaryDirectory() as root:
                def run(*args):
                    return subprocess.run(
                        [FFMPEG, "-nostdin", "-v", "error", "-xerror", *args],
                        cwd=root, check=True, timeout=30, stdout=subprocess.PIPE, text=True,
                    ).stdout

                run("-f", "lavfi", "-i", f"testsrc2=s={size}:r={rate}:d={duration}[out0];"
                    f"sine=frequency=660:duration={duration}[out1]",
                    *camera.encoding_args(dict(options, audio=audio)))
                manifest = Path(root, "live.m3u8").read_text()
                times = re.findall(r"#EXTINF:([\d.]+),", manifest)
                seconds = 1 if options.get("short_segments") else 2
                self.assertEqual(len(times), duration // seconds)
                for value in times:
                    self.assertAlmostEqual(float(value), seconds, delta=.01)
                files = sorted(Path(root).glob("part-*.ts"))
                self.assertEqual(len(files), len(times))
                for part in files:
                    self.assertLess(part.stat().st_size, 3 * 1024 * 1024)
                    decoded = run("-i", part.name, "-map", "0:v", "-map", "0:a?", "-f", "framemd5", "-")
                    self.assertIn("#dimensions 0: " + dimensions, decoded)
                    self.assertEqual(len(re.findall("^0,", decoded, re.M)), frames)
                    self.assertEqual(bool(re.search("^1,", decoded, re.M)), audio)
