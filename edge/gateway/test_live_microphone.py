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
    def test_denoise_reduces_continuous_noise_but_preserves_foreground(self):
        args = camera.encoding_args(dict(audio=True, esp32_audio_socket="/fixture/mic.sock",
                                         esp32_denoise=True))
        filters = args[args.index("-af") + 1]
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
        filtered = subprocess.run(
            [FFMPEG, "-v", "error", "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", "pipe:0",
             "-af", filters, "-f", "s16le", "pipe:1"],
            input=wave.tobytes(), stdout=subprocess.PIPE, check=True, timeout=10)
        result = array.array("h", filtered.stdout)
        self.assertEqual(len(result), len(wave))
        # At least 12 dB less sustained noise, less than 5 dB loss of the tone.
        for start in (6400, 32000):
            window = slice(start, start + 8000)
            self.assertLess(sum(v*v for v in result[window]), sum(v*v for v in wave[window]) / 16)
        self.assertGreater(amplitude(result[17000:23000], 1500), 1200)

    def test_external_tone_silence_recovery_never_camera_audio(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder, "camera.mp4")
            subprocess.run([FFMPEG, "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=15",
                            "-f", "lavfi", "-i", "sine=frequency=400", "-t", "3",
                            "-c:v", "libx264", "-c:a", "aac", str(source)], check=True, timeout=12)
            path = str(Path(folder, "mic.sock"))
            config = dict(endpoint="http://127.0.0.1/app/v1/camera-ingest/" + "a" * 36,
                          key="fixture", esp32_audio_socket=path, audio=True,
                          esp32_denoise=True, ffmpeg=FFMPEG)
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
                if len(segments) == 1:
                    muted.set()
                if len(segments) == 2:
                    muted.clear()
                if len(segments) == 4:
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
            raw = subprocess.run([FFMPEG, "-v", "error", "-i", "pipe:0", "-map", "0:a:0",
                                  "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
                                 input=b"".join(segments), stdout=subprocess.PIPE, check=True, timeout=10)
            samples = array.array("h", raw.stdout)
            self.assertAlmostEqual(len(samples) / 16000, 8, delta=.15)
            # Each block contains 100 cycles of the camera tone or 250 cycles of the mic.
            blocks = [samples[i:i + 4000] for i in range(0, len(samples) - 3999, 4000)]
            self.assertLess(max(amplitude(block, 400) for block in blocks), 400)
            self.assertGreaterEqual(sum(max(map(abs, block)) < 100 for block in blocks[8:20]), 3)
            for section in (blocks[:8], blocks[-8:]):
                self.assertGreaterEqual(sum(amplitude(block, 1000) > 1000 for block in section), 4)
