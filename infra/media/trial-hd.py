"""Prepare a high-quality excerpt from its licensed original and its approved soundtrack."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("original", type=Path)
parser.add_argument("published", type=Path, help="approved edit with the same timing and soundtrack")
parser.add_argument("output", type=Path)
parser.add_argument("--start", type=float, required=True)
parser.add_argument("--seconds", type=float, required=True)
args = parser.parse_args()
if args.start < 0 or not 0 < args.seconds <= 60:
    parser.error("Expected a non-negative source offset and a duration up to 60 seconds")
# Preserve the native pixel dimensions and frame cadence. Copy the approved audio packets.
with tempfile.TemporaryDirectory(dir=args.output.parent) as directory:
    film = Path(directory) / "master.mp4"
    subprocess.run([os.getenv("FFMPEG", "ffmpeg"), "-nostdin", "-loglevel", "error", "-threads", "2",
                    "-ss", str(args.start), "-i", args.original, "-i", args.published,
                    "-t", str(args.seconds), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264",
                    "-threads", "3", "-preset", "fast", "-crf", "20", "-maxrate", "3500k",
                    "-bufsize", "3800k", "-pix_fmt", "yuv420p", "-c:a", "copy", "-map_metadata",
                    "-1", "-movflags", "+faststart", film], check=True)
    if film.stat().st_size > 7 * 1024**2:
        raise SystemExit("Excerpt exceeds the upload limit")
    film.replace(args.output)
