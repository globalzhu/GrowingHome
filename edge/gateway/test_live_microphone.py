"""Offline proof of audio selection through the USB parser, local socket and HLS muxer."""
import array
import base64
import math
import os
from pathlib import Path
import random
import shutil
import struct
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

import unit_camera as camera
import unit_water as water


FFMPEG = os.getenv("FFMPEG") or shutil.which("ffmpeg")


def amplitude(block, hz):
    omega = 2 * math.pi * hz / 16000
    return 2 * math.hypot(sum(v * math.cos(i * omega) for i, v in enumerate(block)),
                          sum(v * math.sin(i * omega) for i, v in enumerate(block))) / len(block)


@unittest.skipUnless(FFMPEG, "Requires FFmpeg with libx264 and AAC")
class MicrophoneStream(unittest.TestCase):
    def filter_mic(self, wave, mode=True):
        args = camera.encoding_args(dict(audio=True, esp32_audio_socket="/fixture/mic.sock",
                                         esp32_denoise=mode))
        filters = args[args.index("-af") + 1]
        filtered = subprocess.run(
            [FFMPEG, "-v", "error", "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", "pipe:0",
             "-af", filters, "-f", "s16le", "pipe:1"],
            input=wave.tobytes(), stdout=subprocess.PIPE, check=True, timeout=10)
        result = array.array("h", filtered.stdout)
        self.assertEqual(len(result), len(wave))
        return result

    def test_hum_only_reduces_the_two_narrow_peaks(self):
        tones = (60, 100, 120, 200, 220, 440, 1750)
        wave = array.array("h", (
            round(sum(100 * math.sin(2 * math.pi * hz * i / 16000) for hz in tones))
            for i in range(32000)))
        result = self.filter_mic(wave, mode="hum")
        for start in range(3200, len(result), 3200):
            block = result[start:start + 3200]
            for hz in (100, 200):
                self.assertTrue(25 < amplitude(block, hz) < 45)
            for hz in (60, 120, 220, 440, 1750):
                self.assertAlmostEqual(amplitude(block, hz), 100, delta=6)

    def test_quiet_ambience_survives_continuous_filtering(self):
        # A quiet tank can have mostly low-frequency sound at about -44 dBFS.
        # Check every 100 ms including after any dynamics would have settled.
        wave = array.array("h", (
            round(250 * math.sin(2 * math.pi * 100 * i / 16000)
                  + 120 * math.sin(2 * math.pi * 440 * i / 16000)
                  + 40 * math.sin(2 * math.pi * 1750 * i / 16000))
            for i in range(32000)))
        result = self.filter_mic(wave)
        for start in range(0, len(result), 1600):
            block = result[start:start + 1600]
            self.assertGreater(amplitude(block, 100), 235)
            self.assertGreater(amplitude(block, 440), 110)
            self.assertGreater(amplitude(block, 1750), 26)

    def test_denoise_reduces_continuous_noise_but_preserves_foreground(self):
        # Broad, steady noise concentrated near 1.7 kHz, with a softer pump hum.
        # Add an independent, short sound inside the same band.
        rng = random.Random(73)
        wave = array.array("h")
        a = b = 0
        for i in range(3 * 16000):
            t = 2 * math.pi * i / 16000
            a, b = 1.44 * a - .84 * b + rng.gauss(0, 220), a
            tone = 2100 * math.sin(1500 * t) if 16000 <= i < 24000 else 0
            wave.append(round(a + 120 * math.sin(150 * t) + tone))
        result = self.filter_mic(wave)
        # A shallow cut should soften hiss without turning off quiet passages.
        for start in (6400, 32000):
            window = slice(start, start + 8000)
            ratio = sum(v*v for v in result[window]) / sum(v*v for v in wave[window])
            self.assertGreater(ratio, 0.48)
            self.assertLess(ratio, 0.80)
        self.assertGreater(amplitude(result[17000:23000], 1500), 1400)

    def test_natural_reduces_steady_midrange_and_keeps_quiet_detail(self):
        # A broad peak near 800 Hz at about -26 dBFS, a short foreground
        # sound in the same band, then a much quieter tank with some hiss.
        rng = random.Random(276)
        wave = array.array("h")
        a = b = 0
        for i in range(4 * 16000):
            t = 2 * math.pi * i / 16000
            if i < 32000:
                a, b = 1.76 * a - .86 * b + rng.gauss(0, 270), a
                tone = 4500 * math.sin(1300 * t) if 16000 <= i < 22400 else 0
                wave.append(round(a + rng.gauss(0, 240) + tone))
            else:
                wave.append(round(120 * math.sin(440 * t) + 90 * math.sin(5300 * t)
                                  + 95 * math.sin(100 * t)))
        result = self.filter_mic(wave, mode="natural")
        for start in (6400, 24400):
            window = slice(start, start + 4800)
            ratio = sum(v*v for v in result[window]) / sum(v*v for v in wave[window])
            self.assertTrue(.16 < ratio < .36)
        self.assertGreater(amplitude(result[16000:20800], 1300), 3200)
        for start in range(41600, 64000, 1600):
            block = result[start:start + 1600]
            self.assertTrue(105 < amplitude(block, 440) < 125)
            self.assertTrue(40 < amplitude(block, 5300) < 53)
            self.assertTrue(20 < amplitude(block, 100) < 36)

    def test_external_tone_silence_recovery_never_camera_audio(self):
        for seconds, mode in ((2, "hum"), (1, "hum"), (1, "natural"), (2, "natural")):
            with self.subTest(segment_seconds=seconds, mode=mode):
                self.check_audio_recovery(seconds, mode)

    def test_slow_video_reads_do_not_inject_silence_into_buffered_pcm(self):
        # Deliver a continuous mic tone in advance. Video throttling changes
        # when FFmpeg can read the pipe, never the duration of those samples.
        config = dict(audio=True, esp32_audio_socket="/fixture/mic.sock",
                      esp32_denoise="hum", short_segments=True)
        packet = struct.pack("<320h", *(round(9000 * math.sin(i * math.pi / 8)) for i in range(320)))
        with tempfile.TemporaryDirectory() as root:
            subprocess.run(
                [FFMPEG, "-nostdin", "-v", "error", "-readrate", "0.75", "-f", "lavfi", "-i",
                 "testsrc2=s=320x180:r=15", *camera.PCM_INPUT, "-t", "6", *camera.encoding_args(config)],
                cwd=root, input=packet * 400, check=True, timeout=20)
            parts = sorted(Path(root).glob("part-*.ts"))
            self.assertEqual(len(parts), 6)
            samples = self.decode_audio([p.read_bytes() for p in parts])
        self.assertAlmostEqual(len(samples) / 16000, 6, delta=.15)
        for start in range(1600, 6 * 16000 - 1600, 320):
            self.assertGreater(amplitude(samples[start:start + 320], 1000), 5000)

    def decode_audio(self, segments):
        raw = subprocess.run([FFMPEG, "-v", "error", "-i", "pipe:0", "-map", "0:a:0",
                              "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
                             input=b"".join(segments), stdout=subprocess.PIPE, check=True, timeout=10)
        return array.array("h", raw.stdout)

    def check_audio_recovery(self, seconds, mode):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder, "camera.mp4")
            subprocess.run([FFMPEG, "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=15",
                            "-f", "lavfi", "-i", "sine=frequency=400", "-t", "3",
                            "-c:v", "libx264", "-c:a", "aac", str(source)], check=True, timeout=12)
            path = str(Path(folder, "mic.sock"))
            config = dict(endpoint="http://127.0.0.1/app/v1/camera-ingest/" + "a" * 36,
                          key="fixture", esp32_audio_socket=path, audio=True,
                          esp32_denoise=mode, ffmpeg=FFMPEG, short_segments=seconds == 1)
            if seconds == 2 and mode == "natural":
                config = camera.AdaptiveVideo(dict(config, adaptive_video=True)).profiles[-1]
                self.assertEqual(camera.audio_kbps(config), 48)
            packet = struct.pack("<320h", *(round(9000 * math.sin(i * math.pi / 8)) for i in range(320)))
            line = b"mic_pcm=" + base64.b64encode(packet) + b"\n"
            done, muted = threading.Event(), threading.Event()
            segments = []

            def feed():
                with water.audio_sender(True) as sender:
                    while not done.wait(.02):
                        if not muted.is_set():
                            water.forward_pcm(sender, path, line)

            def capture(_uploader, _suffix, body, kind):
                if kind != "video/mp2t":
                    return
                segments.append(body)
                if len(segments) * seconds == 2:
                    muted.set()
                if len(segments) * seconds == 4:
                    muted.clear()
                if len(segments) * seconds == 8:
                    raise PermissionError("fixture complete")

            worker = threading.Thread(target=feed)
            worker.start()
            try:
                with patch.object(camera.SegmentUpload, "put", capture):
                    with self.assertRaisesRegex(PermissionError, "fixture complete"):
                        camera.relay(config, source)
            finally:
                done.set()
                worker.join()
            self.assertFalse(os.path.lexists(path))
            samples = self.decode_audio(segments)
            self.assertAlmostEqual(len(samples) / 16000, 8, delta=.15)
            # Each block contains 100 cycles of the camera tone or 250 cycles of the mic.
            blocks = [samples[i:i + 4000] for i in range(0, len(samples) - 3999, 4000)]
            self.assertLess(max(amplitude(block, 400) for block in blocks), 400)
            self.assertGreaterEqual(sum(max(map(abs, block)) < 100 for block in blocks[8:20]), 3)
            for section in (blocks[:8], blocks[-8:]):
                self.assertGreaterEqual(sum(amplitude(block, 1000) > 1000 for block in section), 4)
