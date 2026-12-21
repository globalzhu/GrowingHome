import json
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
        self.assertEqual(policy.current["rtsp"], "rtsp://cam.invalid:554/stream2")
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
        self.assertEqual(policy.current["max_video_width"], 640)

    def test_long_timeout_at_360p_switches_once_before_a_second_timeout(self):
        policy = camera.AdaptiveVideo(dict(CONFIG, max_video_width=640, max_video_kbps=280))
        self.assertTrue(policy.error(5.1))
        self.assertEqual(policy.current["max_video_width"], 426)
        self.assertEqual(policy.current["max_video_kbps"], 128)
        self.assertFalse(policy.error(5.1))
        self.assertFalse(policy.error(5.1))

    def test_emergency_recovers_to_primary_with_request_overhead_and_jitter(self):
        policy = camera.AdaptiveVideo(MAIN)
        self.assertTrue(policy.error(4))
        self.assertEqual(policy.current["max_video_width"], 426)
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
        self.assertEqual(restored, [(10, 640), (22, 854), (34, 1280), (56, 2304)])
        self.assertIs(policy.current, MAIN)

    def test_audio_does_not_scale_up_with_video(self):
        for audio in (False, True):
            policy = camera.AdaptiveVideo(dict(MAIN, audio=audio))
            self.assertTrue(policy.error(4))
            self.assertFalse(any(policy.ack(i, 2, 1.35, 2, 0) for i in range(0, 120, 2)))
            promoted = any(policy.ack(i, 2, .9, 2, 0) for i in range(120, 180, 2))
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
            self.assertEqual(policy.current["max_video_width"], 640)
            for n in range(4):
                now += 2
                self.assertEqual(policy.ack(now, 2, 1.9, 2, 0), n == 3)
            self.assertEqual(policy.current["max_video_width"], 426)
            self.assertEqual(policy.cooldowns[:-1], [20, 10, 10])
        # Stay on 360p with a healthy link that cannot also sustain 480p.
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
        # Two-second chunks, a slow uplink even on the camera's backup stream.
        for expected in (1300, 560, 280, 128):
            for i in range(4):
                self.assertEqual(policy.ack(i * 3, 2, 2.9, 3, 0), i == 3)
            self.assertEqual(policy.current["max_video_kbps"], expected)
            self.assertTrue(policy.current["rtsp"].endswith("/stream2"))
        # Usable for this profile alone: do not oscillate back to 360p.
        for i in range(360):
            self.assertFalse(policy.ack(10 + i * 2, 2, 1.35, 2, 0))
        self.assertEqual(policy.current["max_video_width"], 426)
        restored = []
        for i in range(300):
            if policy.ack(730 + i * 2, 2, .24, 2, 0):
                restored.append(policy.current["max_video_width"])
        self.assertEqual(restored, [640, 854, 1280, 2304])
        self.assertIs(policy.current, MAIN)

    def test_low_manual_ceilings_never_upscale_or_reopen_identical_profiles(self):
        limited = dict(CONFIG, max_video_width=640, max_video_kbps=480)
        policy = camera.AdaptiveVideo(limited)
        self.assertEqual(len(policy.profiles), 3)
        self.assertTrue(policy.lower("limited"))
        self.assertEqual(policy.current["max_video_width"], 640)
        self.assertTrue(policy.lower("limited"))
        self.assertEqual(policy.current["max_video_width"], 426)
        self.assertFalse(policy.lower("minimum"))
        smallest = camera.AdaptiveVideo(dict(limited, max_video_width=320, max_video_kbps=128))
        self.assertFalse(smallest.lower("minimum"))
        self.assertFalse(any(smallest.ack(i, 2, 3, 3, 0) for i in range(10)))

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
        self.assertEqual(policy.current["max_video_width"], 426)
        self.assertEqual(upload.return_value.put.call_count, 5)
        self.assertEqual([c.args[0] for c in clock.sleep.call_args_list], [.25, .5, 1, 2])

    @patch("unit_camera.SegmentUpload")
    @patch("unit_camera.subprocess.Popen")
    @patch("unit_camera.time")
    def test_minimum_profile_retries_within_one_segment(self, clock, proc, upload):
        policy = camera.AdaptiveVideo(MAIN)
        policy.lower("outage", outage=True)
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
            ("1280x720", "15", 4, "854x480", 30, True, camera.AdaptiveVideo(MAIN).profiles[2]),
            ("1280x720", "15", 4, "640x360", 30, True, camera.AdaptiveVideo(MAIN).profiles[3]),
            ("1280x720", "15", 4, "426x240", 30, True, camera.AdaptiveVideo(MAIN).profiles[4]),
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
