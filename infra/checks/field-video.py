"""Exercise the real CLI in disposable storage. No network or camera access."""
from pathlib import Path
import subprocess
import sys
import tempfile

import av
import imageio_ffmpeg

WORKER = Path(__file__).resolve().parents[2] / "services/worker/field_video.py"
SECRET = "unpublishable-camera-name"


def run():
    with tempfile.TemporaryDirectory(prefix="gh-private-field-") as d:
        root = Path(d)
        good, output = root / "private.mp4", root / "processed.mp4"

        def ff(path, *args):
            subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error", "-nostdin",
                            *map(str, args), str(path)], check=True)

        def check(source, ms, ok=False):
            result = subprocess.run([sys.executable, "-B", str(WORKER), str(source), str(output), str(ms)],
                                    capture_output=True, timeout=75)
            assert not result.stdout and not result.stderr
            assert (result.returncode == 0) == ok, (source.name, ms, result.returncode)
            assert output.exists() == ok
            if ok:
                assert SECRET.encode() not in output.read_bytes()
                with av.open(str(output)) as verified:
                    assert len(verified.streams) == len(verified.streams.video) == 1
                    track = verified.streams.video[0]
                    assert track.codec_context.name == "h264"
                    assert abs(track.duration * track.time_base * 1000 - ms) < 1
                    assert not {"title", "location", "comment"}.intersection(verified.metadata)
                    assert all(SECRET not in str(m) for m in (verified.metadata, track.metadata))
                    assert sum(1 for _ in verified.decode(video=0)) == ms * 12 // 1000
                output.unlink()

        ff(good, "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=12:duration=3",
           "-c:v", "libx264", "-metadata", "title=" + SECRET, "-metadata", "location=+12.123-023.123/",
           "-metadata:s:v", "handler_name=" + SECRET, "-movflags", "+faststart")
        check(good, 3000, True)
        for duration in (2999, 60001, 3500, "3000.0"):
            check(good, duration)
        long = root / "long.mp4"
        ff(long, "-f", "lavfi", "-i", "testsrc2=size=64x96:rate=12:duration=60", "-c:v", "libx264")
        check(long, 60000, True)
        silent_audio = root / "audio.mp4"
        ff(silent_audio, "-i", good, "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", 3,
           "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac")
        check(silent_audio, 3000)
        two = root / "two.mp4"
        ff(two, "-i", good, "-map", "0:v", "-map", "0:v", "-c", "copy")
        check(two, 3000)
        for name, video in [("blank", "color=black:size=160x96:rate=12:duration=3"),
                            ("giant", "testsrc2=size=2048x64:rate=12:duration=3"),
                            ("low", "testsrc2=size=160x96:rate=1:duration=3")]:
            p = root / (name + ".mp4")
            ff(p, "-f", "lavfi", "-i", video, "-c:v", "libx264")
            check(p, 3000)
        jump = root / "gap.mp4"
        ff(jump, "-i", good, "-vf", "select='not(between(n,10,15))'", "-fps_mode", "vfr", "-c:v", "libx264")
        check(jump, 3000)
        raw = good.read_bytes()
        bad = root / "untrusted.mp4"
        url = b"url \x00\x00\x00\x01"
        assert url in raw
        pos = raw.index(b"mdat") + 4
        # Keep the tables intact while corrupting the first compressed sample.
        for content in (b"#EXTM3U\n#EXTINF:3,\nfile:///none\n", raw[:200], raw[:-13],
                        raw.replace(url, b"url \x00\x00\x00\x00"),
                        raw.replace(url, b"urn \x00\x00\x00\x01"),
                        raw[:pos] + b"\xff" * 128 + raw[pos + 128:]):
            bad.write_bytes(content)
            check(bad, 3000)
        with bad.open("wb") as f:
            f.truncate(64 * 1024 * 1024 + 1)
        check(bad, 3000)
        link = root / "external.mp4"
        link.symlink_to(good)
        check(link, 3000)
        output.write_bytes(b"prior")
        result = subprocess.run([sys.executable, "-B", str(WORKER), str(good), str(output), "3000"],
                                capture_output=True, timeout=75)
        assert result.returncode != 0 and output.read_bytes() == b"prior"
        assert not result.stdout and not result.stderr
    print("Field video validation passed: single silent H.264 track, bounded decode, private metadata removed")


if __name__ == "__main__":
    run()
