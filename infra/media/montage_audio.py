"""Keep the field recording up to the first picture cut, then join the score."""
from pathlib import Path
import subprocess


def score_tail(ffmpeg, source, output):
    score = Path(__file__).resolve().parents[2] / "services/api/media/presets/preset-tide.m4a"
    graph = ("[0:a]atrim=end=4.8,asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo[a];"
             "[1:a]atrim=end=7.4,asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,"
             "volume=3dB,afade=t=in:d=0.12,afade=t=out:st=7.05:d=0.35[b];[a][b]concat=n=2:v=0:a=1[out]")
    subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                    "-i", source, "-i", score, "-filter_complex", graph, "-map", "0:v:0",
                    "-map", "[out]", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
                    "-movflags", "+faststart", output], check=True)
