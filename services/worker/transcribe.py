"""Offline draft transcription. Other languages stay in human review."""
import base64
import json
import sys
import os
from pathlib import Path

def draft(pcm, language):
    if language == "zh":
        model = Path(os.environ.get("GH_VOICE_CN_MODEL", ".tools/models/vosk-model-small-cn-0.22"))
        if not model.is_dir():
            return ""
        from vosk import KaldiRecognizer, Model, SetLogLevel
        SetLogLevel(-1)
        recognizer = KaldiRecognizer(Model(str(model)), 16000)
        segments = []
        for i in range(0, len(pcm), 8000):
            if recognizer.AcceptWaveform(pcm[i:i+8000]):
                segments.append(json.loads(recognizer.Result()).get("text", ""))
        segments.append(json.loads(recognizer.FinalResult()).get("text", ""))
        return "".join(segments).replace(" ", "")[:600]
    if language != "en":
        return ""
    from pocketsphinx import Decoder
    decoder = Decoder(samprate=16000, loglevel="ERROR")
    decoder.start_utt()
    decoder.process_raw(pcm, full_utt=True)
    decoder.end_utt()
    hyp = decoder.hyp()
    return hyp.hypstr.strip()[:600] if hyp else ""

if __name__ == "__main__":
    req = json.load(sys.stdin)
    print(draft(base64.b64decode(req["pcm"], validate=True), req["language"]))
