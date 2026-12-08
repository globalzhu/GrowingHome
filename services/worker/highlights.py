"""Local, silent portrait exports. Only the three built-in demo cameras are scanned."""
import hashlib
import json
import re
import sys
import tempfile
from pathlib import Path

import av
import numpy as np
from media import ROOT, ff


def classify(frames):
    """Rank frame motion and flag temporary silhouette expansion for human review."""
    frames = np.asarray(frames, dtype=np.int16)
    if len(frames) < 24:
        return {}
    motion = (np.abs(np.diff(frames, axis=0)) > 14).mean(axis=(1, 2))
    baseline = max(float(np.quantile(motion, .25)), .0005)
    peak = float(np.quantile(motion, .92))
    found = {}
    if peak > .002 and peak >= 1.7 * baseline:
        found["activity"] = round(min(.99, peak / baseline / 6), 3)
    # Static camera only. Require contraction on both sides of a sustained change.
    # Grayscale boundary estimates are review hints, never a posture diagnosis.
    edges = (np.abs(np.diff(frames, axis=2)) > 24).sum(axis=1) >= 3
    widths = edges.shape[1] - edges.argmax(1) - edges[:, ::-1].argmax(1)
    widths[~edges.any(axis=1)] = 0
    base = max(float(np.median(widths[:8])), float(np.median(widths[-8:])))
    longest = np.convolve(widths[8:-8], np.ones(6) / 6, mode="valid").max()
    if base >= 12 and longest > base * 1.32:
        found["stretch"] = round(min(.95, float(longest / base) / 2), 3)
    return found


def scan():
    for pet in ("clover", "pip", "moss"):
        path = ROOT / f"{pet}-wide.mp4"
        if not path.is_file():
            continue
        with av.open(str(path)) as video:
            frames = [f.to_ndarray(format="gray")[80:218:2, 100:360:2] for f in video.decode(video=0)]
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        for kind, score in classify(frames).items():
            yield dict(pet=pet, kind=kind, score=score, digest=digest)


def render(id, pet, kind, receipt=None):
    if not re.fullmatch("[a-f0-9-]{36}", id) or pet not in {"moss", "clover", "pip"}:
        raise ValueError("Invalid local camera")
    if kind == "receipt":
        if not re.fullmatch(r"[a-zA-Z0-9-]+-landscape\.mp4", receipt or ""):
            raise ValueError("Missing public video")
        source = ROOT / receipt
        # Exclude the source badge (rows 0–41) and stop at row 204, above
        # the 64px sponsor banner. Both the foreground and blur use this crop.
        crop = "crop=216:162:120:42,scale=432:324"
    else:
        source = ROOT / (pet + ("-feeder.mp4" if kind == "meal" else "-wide.mp4"))
        # Add one complete DEMO badge later, never a partial copy in the scene.
        crop = "crop=216:228:120:42,scale=432:456"
    dest = ROOT / "highlights" / id
    dest.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=dest) as temp:
        tmp = Path(temp)
        filters = (
            f"[0:v]{crop},setsar=1,split=2[fg][bg];"
            "[bg]scale=432:768:force_original_aspect_ratio=increase,crop=432:768,setsar=1,boxblur=20:2[back];"
            "[back][fg]overlay=(W-w)/2:(H-h)/2[scene];"
            "[1:v]crop=168:32:10:10[badge];[scene][badge]overlay=132:118[out]"
        )
        ff("-stream_loop", "-1", "-i", source, "-i", ROOT / f"{pet}-wide.mp4",
           "-filter_complex", filters, "-map", "[out]", "-t", 24 if kind == "receipt" else 12,
           "-an", "-map_metadata", "-1", "-pix_fmt", "yuv420p", "-c:v", "libx264",
           "-crf", 19, "-g", 24, "-movflags", "+faststart", tmp / "main.mp4")
        ff("-i", tmp / "main.mp4", "-vf", "scale=216:384", "-an", "-c:v", "libx264",
           "-crf", 30, "-g", 24, "-movflags", "+faststart", tmp / "low.mp4")
        ff("-ss", 1, "-i", tmp / "main.mp4", "-frames:v", 1, tmp / "poster.png")
        for name in ("main.mp4", "low.mp4", "poster.png"):
            (tmp / name).replace(dest / name)


if __name__ == "__main__":
    data = json.load(sys.stdin)
    if data.get("scan"):
        print(json.dumps(list(scan())))
    else:
        render(**data)
