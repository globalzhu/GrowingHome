import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import unit_camera as camera


FFMPEG = os.getenv("FFMPEG") or shutil.which("ffmpeg")
CONFIG = {"endpoint": "http://127.0.0.1/app/v1/camera-ingest/" + "a" * 36, "key": "fixture"}
MAIN = dict(CONFIG, max_video_width=2304, max_video_kbps=2200, adaptive_video=True,
            rtsp="rtsp://cam.invalid:554/stream1", fallback_stream="stream2")


def playlist(*sequences):
    return "".join(f"#EXTINF:2.000,\npart-{seq}.ts\n" for seq in sequences)


class Capture(unittest.TestCase):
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

    def test_sustained_pressure_falls_back_then_cools_down(self):
        policy = camera.AdaptiveVideo(MAIN)
        # Neither one stalled upload nor one dropped chunk is decisive.
        self.assertFalse(policy.ack(1, 2, 2.1, 4, 1))
        self.assertFalse(policy.ack(3, 2, .15, 2, 0))
        self.assertFalse(policy.ack(5, 2, .15, 2, 0))
        self.assertIs(policy.current, MAIN)
        for n in range(4):
            self.assertEqual(policy.ack(7 + n * 2, 2, 1.8, 2, 0), n == 3)
        self.assertEqual(policy.current["max_video_width"], 1280)
        self.assertEqual(policy.current["max_video_kbps"], 1300)
        self.assertEqual(policy.current["rtsp"], "rtsp://cam.invalid:554/stream2")
        self.assertEqual(policy.current["endpoint"], MAIN["endpoint"])
        self.assertFalse(policy.ack(20, 2, .4, 2, 0))
        self.assertFalse(policy.ack(318, 2, .4, 2, 0))
        self.assertFalse(policy.error())
        self.assertFalse(policy.ack(320, 2, .4, 2, 0))
        self.assertFalse(policy.ack(322, 2, .4, 2, 0))
        self.assertTrue(policy.ack(622, 2, .4, 2, 0))
        self.assertIs(policy.current, MAIN)
        self.assertEqual(policy.cooldown, 600)
        # Repeated PUT failures restart the main RTSP source at most once.
        self.assertEqual([policy.error() for _ in range(10)].count(True), 1)
        self.assertFalse(policy.lower("still offline"))
        with self.assertRaises(ValueError):
            camera.AdaptiveVideo(dict(MAIN, fallback_stream="rtsp://other.invalid/stream2"))

    def test_encoder_lag_with_fast_uploads_and_no_skips(self):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(any(policy.ack(i * 2.75, 2, .08, 2.75, 0) for i in range(12)))
        self.assertIs(policy.current, policy.fallback)

    @patch("unit_camera.time")
    @patch("unit_camera.relay")
    def test_failed_camera_start_uses_backup_and_bounded_reconnect(self, relay, clock):
        clock.monotonic.return_value = 1
        relay.side_effect = [None] * 8 + [PermissionError()]
        with self.assertRaises(PermissionError):
            camera.serve(MAIN)
        self.assertEqual(relay.call_args_list[0].args[0]["rtsp"], MAIN["rtsp"])
        self.assertTrue(all(c.args[0]["rtsp"].endswith("/stream2") for c in relay.call_args_list[1:]))
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [2, 4, 8, 16, 30, 30, 30])

    def test_short_stalls_preserve_order_long_stalls_bound_backlog(self):
        self.assertEqual(camera.next_segment(playlist(8, 9, 10), 8), ("2.000", 9))
        self.assertEqual(camera.next_segment(playlist(8, 9, 10), 9), ("2.000", 10))
        self.assertIsNone(camera.next_segment(playlist(8, 9, 10), 10))
        self.assertEqual(camera.next_segment(playlist(20, 21, 22, 23), 10), ("2.000", 22))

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
    def test_stuck_encoder_is_reaped(self, clock, proc, upload):
        clock.monotonic.side_effect = [0, 1, 21]
        proc.return_value.poll.side_effect = [None, None, 0]
        camera.relay(CONFIG, "local.mp4")
        clock.sleep.assert_called_once_with(.1)
        proc.return_value.terminate.assert_called_once()
        upload.return_value.put.assert_not_called()

    @unittest.skipUnless(FFMPEG, "FFmpeg required for local HLS encoding")
    def test_independently_decodable_segments(self):
        for size, rate, duration, dimensions, frames, audio, options in (
            ("640x360", "15", 6, "640x360", 30, True, MAIN),
            ("640x360", "15000/1001", 6, "640x360", 30, False, {}),
            ("1920x1080", "30", 2, "1280x720", 40, False, {}),
            ("2304x1296", "15", 4, "2304x1296", 30, True, MAIN),
            ("2304x1296", "20", 2, "2304x1296", 40, False, dict(MAIN, max_video_kbps=5200)),
            ("1920x1440", "15", 2, "1728x1296", 30, False, MAIN),
        ):
            with self.subTest(rate=rate), tempfile.TemporaryDirectory() as root:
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
                self.assertEqual(len(times), duration // 2)
                for value in times:
                    self.assertAlmostEqual(float(value), 2, delta=.01)
                files = sorted(Path(root).glob("part-*.ts"))
                self.assertEqual(len(files), len(times))
                for part in files:
                    self.assertLess(part.stat().st_size, 3 * 1024 * 1024)
                    decoded = run("-i", part.name, "-map", "0:v", "-map", "0:a?", "-f", "framemd5", "-")
                    self.assertIn("#dimensions 0: " + dimensions, decoded)
                    self.assertEqual(len(re.findall("^0,", decoded, re.M)), frames)
                    self.assertEqual(bool(re.search("^1,", decoded, re.M)), audio)
