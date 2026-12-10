"""Render Sunloaf's original, loopable album scores (NumPy and FFmpeg)."""
import os
from pathlib import Path
import subprocess
import numpy as np

root = Path(__file__).resolve().parents[2]
out = root / "services/api/media/presets"
rate, seconds = 44100, 24
# Four six-second bars. Notes are MIDI pitches, from bass to melody.
scores = {
    "willow": [(48, 55, 64, 67), (45, 52, 60, 64), (53, 60, 64, 69), (43, 55, 62, 67)],
    "tide": [(50, 57, 65, 69), (46, 53, 62, 65), (53, 60, 65, 69), (48, 55, 64, 67)],
    "dusk": [(53, 60, 64, 69), (50, 57, 65, 69), (46, 53, 62, 65), (48, 55, 62, 67)],
}

for name, chords in scores.items():
    mix = np.zeros(rate * seconds)
    def note(start, pitch, length, attack, amplitude, overtone):
        t = np.arange(round(length * rate)) / rate
        phase = 2 * np.pi * 440 * 2 ** ((pitch - 69) / 12) * t
        envelope = (1 - np.exp(-t / attack)) * np.exp(-2.4 * t / length)
        envelope *= np.minimum(1, (length - t) / 0.8)
        sound = amplitude * envelope * (np.sin(phase) + overtone * np.sin(2 * phase))
        mix[(round(start * rate) + np.arange(len(t))) % len(mix)] += sound
    for bar, chord in enumerate(chords):
        for i, pitch in enumerate(chord[:3]):
            note(bar * 6 + i * .12, pitch, 8.2, .75, .32, .09)
        for i, pitch in enumerate((chord[3], chord[2], chord[1] + 12)):
            note(bar * 6 + i * 2, pitch, 4.4, {"willow": .055, "tide": .27, "dusk": .65}[name],
                 .55, {"willow": .22, "tide": .13, "dusk": .07}[name])
    mix *= .075 / np.sqrt(np.mean(mix ** 2))
    subprocess.run([os.getenv("FFMPEG", "ffmpeg"), "-loglevel", "error", "-y", "-f", "f32le",
                    "-ar", str(rate), "-ac", "1", "-i", "-", "-c:a", "aac", "-b:a", "96k",
                    "-movflags", "+faststart", str(out / f"preset-{name}.m4a")],
                   input=mix.astype("<f4").tobytes(), check=True)
