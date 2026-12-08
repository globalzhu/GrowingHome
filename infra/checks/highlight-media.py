"""End-to-end offline checks for review signals and public, silent portrait exports."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import av
import numpy as np
from PIL import Image

WORKER = Path(__file__).resolve().parents[2] / "services" / "worker"
ACTIVITY = "fdc4490c-bf33-4b90-aa72-8bbf631abe37"
RECEIPT = "7a97a928-56c1-48a7-8c04-50aed02b3739"
SPONSOR = "PRIVATE-SPONSOR-DO-NOT-SHARE"


def signals(classify):
    # A translated rectangle has constant width. A temporary expansion returns
    # to the original size on both sides, unlike a permanent camera zoom.
    frames = np.zeros((60, 69, 130), dtype=np.uint8)
    frames[:, 10:49, 50:80] = 220
    assert classify([]) == classify(frames[:23]) == classify(frames) == {}
    moved = frames.copy()
    moved[14:36:2] = np.roll(frames[14:36:2], 24, axis=2)
    stretched = frames.copy()
    stretched[18:40, 10:49, 33:97] = 220
    for sequence, kind in [(moved, "activity"), (stretched, "stretch")]:
        result = classify(sequence)
        assert set(result) == {kind} and 0 < result[kind] <= 1, result
    stretched[40:, 10:49, 33:97] = 220
    assert "stretch" not in classify(stretched)


def run_worker(payload):
    result = subprocess.run(
        [sys.executable, str(WORKER / "highlights.py")],
        input=json.dumps(payload), text=True, capture_output=True, timeout=60,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


def private_receipt(media, root):
    # A plain dark source makes actual white sponsor text detectable without OCR.
    source = root / "solid.mp4"
    scene = Image.new("RGB", (480, 270), "#235237")
    scene.paste(media.frame("clover", 0).crop((10, 10, 178, 42)), (10, 10))
    scene.save(root / "badge.png")
    media.ff("-loop", 1, "-framerate", 12, "-i", root / "badge.png", "-t", 2,
             "-an", "-pix_fmt", "yuv420p", "-c:v", "libx264", source)
    capture = io.StringIO()
    with contextlib.redirect_stdout(capture):
        media.clip("fixture", "clover", [SPONSOR], source.name)
    original = root / json.loads(capture.getvalue())["media"]["landscape"]
    # Include an explicit silent AAC track and an identifying metadata field.
    # Verifying that a silent source stays silent wouldn't test track removal.
    tagged = root / "private-landscape.mp4"
    media.ff("-i", original, "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono",
             "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac",
             "-metadata", "title=" + SPONSOR, "-t", 24, tagged)
    with av.open(str(tagged)) as video:
        assert video.streams.audio and video.metadata["title"] == SPONSOR
        rgb = next(video.decode(video=0)).to_ndarray(format="rgb24")
        assert (rgb[231:265, 122:334].min(axis=2) > 190).sum() > 80
        assert (rgb[12:41, 122:174].min(axis=2) > 190).sum() > 80
    return tagged.name


def check_export(directory, seconds):
    assert {p.name for p in directory.iterdir()} == {"main.mp4", "low.mp4", "poster.png"}
    for name, size in [("main.mp4", (432, 768)), ("low.mp4", (216, 384))]:
        path = directory / name
        assert SPONSOR.encode() not in path.read_bytes()
        with av.open(str(path)) as video:
            assert len(video.streams) == len(video.streams.video) == 1, path
            stream = video.streams.video[0]
            assert stream.codec_context.name == "h264"
            assert (stream.width, stream.height) == size
            assert stream.duration * stream.time_base == seconds, path
            assert stream.average_rate == 12
            count = 0
            for frame in video.decode(video=0):
                assert frame.pts * frame.time_base * 12 == count
                if seconds == 24:
                    # The only bright element permitted is the DEMO badge in
                    # the upper safe area. Scan every decoded frame, including the blurred fill.
                    pixels = frame.to_ndarray(format="gray")
                    scale = 432 // size[0]
                    assert pixels[118//scale:150//scale,132//scale:300//scale].max() > 190
                    pixels[112//scale:156//scale,126//scale:306//scale] = 0
                    assert pixels.max() < 160, (path, count)
                count += 1
            assert count == seconds * 12
    with Image.open(directory / "poster.png") as poster:
        assert poster.size == (432, 768) and poster.format == "PNG"
        assert not poster.getexif()
        assert not any("gps" in key.lower() for key in poster.info)
        gray = np.asarray(poster.convert("L"))
        assert gray[118:150, 132:300].max() > 190, "Demo badge missing"
        if seconds == 24:
            assert gray[156:].max() < 160


def reject_invalid(render, root):
    for change in [
        {"id": "../" + "a" * 33}, {"pet": "../clover"},
        {"receipt": None}, {"receipt": "../private-landscape.mp4"},
        {"receipt": "/tmp/private-landscape.mp4"}, {"receipt": "x-portrait.mp4"},
        {"receipt": "x-landscape.mp4?token=secret"}, {"receipt": "x-landscape.mp4\n"},
    ]:
        args = dict(id=RECEIPT, pet="clover", kind="receipt", receipt="private-landscape.mp4")
        try:
            render(**(args | change))
        except ValueError:
            continue
        raise AssertionError(change)
    assert not (root / "highlights").exists(), "Rejected input created an output directory"


def main():
    with tempfile.TemporaryDirectory(prefix="gh-highlight-") as directory:
        root = Path(directory)
        os.environ["GH_MEDIA_DIR"] = str(root)
        sys.path.insert(0, str(WORKER))
        import media
        import highlights

        assert media.ROOT == highlights.ROOT == root
        signals(highlights.classify)
        reject_invalid(highlights.render, root)
        assert json.loads(run_worker({"scan": True})) == []
        media.fixture()
        found = json.loads(run_worker({"scan": True}))
        assert {s["pet"] for s in found if s["kind"] == "activity"} == {"clover", "pip", "moss"}, found
        for row in found:
            path = root / (row["pet"] + "-wide.mp4")
            assert row["digest"] == hashlib.sha256(path.read_bytes()).hexdigest()
            assert 0 < row["score"] <= 1 and row["kind"] in {"activity", "stretch"}
        run_worker(dict(id=ACTIVITY, pet="pip", kind="activity"))
        check_export(root / "highlights" / ACTIVITY, 12)
        receipt = private_receipt(media, root)
        run_worker(dict(id=RECEIPT, pet="clover", kind="receipt", receipt=receipt))
        check_export(root / "highlights" / RECEIPT, 24)
    print("Highlight media passed: signals, camera hashes, 12/24s H.264 variants, silent tracks removed, private captions excluded, posters and path validation.")


if __name__ == "__main__":
    main()
