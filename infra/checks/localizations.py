"""Check iOS string table parity, duplicate keys and format argument types."""
from pathlib import Path
import json
import re
import subprocess

ROOT = Path(__file__).resolve().parents[2] / "apps/ios/GrowingHome"


def tables(lang):
    result = {}
    for file in (ROOT / f"{lang}.lproj").glob("*.strings"):
        doc = json.loads(subprocess.check_output(["plutil", "-convert", "json", "-o", "-", str(file)]))
        keys = re.findall(r'^\s*"((?:[^"\\]|\\.)*)"\s*=', file.read_text(), re.M)
        assert len(keys) == len(doc), f"Duplicate or missing key in {file}"
        for key, value in doc.items():
            assert value.strip(), f"Empty translation {file} {key}"
            tokens = re.findall(r'%(?:\d+\$)?[-+ #0]*\d*(?:\.\d+)?(?:l{1,2}|z)?[diufg@sc]', value.replace("%%", ""))
            result[file.name, key] = tokens
    return result


en, zh = tables("en"), tables("zh-Hans")
assert en and en.keys() == zh.keys(), en.keys() ^ zh.keys()
for key in en:
    assert en[key] == zh[key], (key, en[key], zh[key])
print(f"iOS localization parity: {len(en)} strings in {len(set(k[0] for k in en))} tables for en and zh-Hans.")
