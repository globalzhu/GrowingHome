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


def playlist(*sequences):
    return "".join(f"#EXTINF:2.000,\npart-{seq}.ts\n" for seq in sequences)


class Capture(unittest.TestCase):
    def test_bitrate_ceiling_and_audio_opt_in(self):
        default = camera.encoding_args({})
        self.assertEqual(default[default.index("-maxrate") + 1], "1600k")
        self.assertIn("-an", default)
        for kbps in (128, 2400, 3200):
            args = camera.encoding_args({"max_video_kbps": kbps})
            self.assertEqual(args[args.index("-maxrate") + 1], f"{kbps}k")
        for kbps in (127, 3201):
            with self.assertRaises(ValueError):
                camera.encoding_args({"max_video_kbps": kbps})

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
        for size, rate, duration, dimensions, frames, audio in (
            ("640x360", "15", 6, "640x360", 30, True),
            ("640x360", "15000/1001", 6, "640x360", 30, False),
            ("1920x1080", "30", 2, "1280x720", 40, False),
        ):
            with self.subTest(rate=rate), tempfile.TemporaryDirectory() as root:
                def run(*args):
                    return subprocess.run(
                        [FFMPEG, "-nostdin", "-v", "error", "-xerror", *args],
                        cwd=root, check=True, timeout=30, stdout=subprocess.PIPE, text=True,
                    ).stdout

                run("-f", "lavfi", "-i", f"testsrc2=s={size}:r={rate}:d={duration}[out0];"
                    f"sine=frequency=660:duration={duration}[out1]",
                    *camera.encoding_args({"audio": audio}))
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
