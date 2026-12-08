"""Repeatable local decoding check. Both fixtures are synthetic speech."""
import os
import sys
from pathlib import Path
root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root))
from services.worker.transcribe import draft

english=draft((root/"tests/fixtures/good-morning.s16le").read_bytes(),"en")
assert english=="good morning welcome home",english
print("Offline English fixture:",english)
if Path(os.environ.get("GH_VOICE_CN_MODEL",root/".tools/models/vosk-model-small-cn-0.22")).is_dir():
    chinese=draft((root/"tests/fixtures/zaoshanghao.s16le").read_bytes(),"zh")
    assert chinese=="早上好欢迎回家",chinese
    print("Offline Mandarin fixture:",chinese)
else:print("Mandarin model absent. Human transcription is required. Install with ./infra/voice-model.")
