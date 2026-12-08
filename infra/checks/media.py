"""Decode every local fixture/receipt and check public image/movie metadata."""
import os,re,sys,subprocess
from pathlib import Path
from PIL import Image
import imageio_ffmpeg
root=Path(os.getenv("GH_MEDIA_DIR",".local/media"));files=list(root.glob("*.mp4"))
assert files,"Generate media fixtures first"
for p in files:
    run=subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(),"-hide_banner","-i",str(p),"-frames:v","1","-f","null","-"],capture_output=True,text=True,check=True)
    assert not re.search(r"(?im)^\s*(location|gps|com.apple.quicktime.location)\s*:",run.stderr),p
    if p.stem.endswith(("-landscape","-portrait")):assert "Duration: 00:00:24." in run.stderr
for p in root.glob("*.png"):
    with Image.open(p) as image: assert not image.getexif() and not any("gps" in k.lower() for k in image.info)
print(f"Decoded {len(files)} movies. Receipt durations and media location checks passed.")
