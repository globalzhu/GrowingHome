"""Install the isolated test configuration into a temporary Xcode test manifest."""
import json
import os
import plistlib
import stat
import sys
import uuid
from pathlib import Path

source, dest, config = map(Path, sys.argv[1:])
if stat.S_IMODE(config.stat().st_mode) & 0o077:
    raise SystemExit("Fixture file must be private (chmod 600)")
data = json.loads(config.read_text())
value = str(uuid.UUID(data["fixture"]))
invite = data["invite"]
if not isinstance(invite, str) or not 1 <= len(invite) <= 32:
    raise SystemExit("Missing isolated invite")
p = plistlib.loads(source.read_bytes())
targets = ([t for c in p["TestConfigurations"] for t in c["TestTargets"]]
           if "TestConfigurations" in p else [t for k, t in p.items() if not k.startswith("__")])
if len(targets) != 1:
    raise SystemExit("Expected one UI test bundle")
targets[0].setdefault("EnvironmentVariables", {}).update(GH_TRIAL_FIXTURE=value, GH_TRIAL_INVITE=invite)
if phone_invite := data.get("phoneInvite"):
    if not isinstance(phone_invite, str) or not 1 <= len(phone_invite) <= 32 or phone_invite == invite:
        raise SystemExit("Invalid separate phone invitation")
    targets[0]["EnvironmentVariables"]["GH_TRIAL_PHONE_INVITE"] = phone_invite
if scale := data.get("scale"):
    for field in ("last", "next"):
        ident = scale[field]
        if not isinstance(ident, str) or not 1 <= len(ident) <= 80:
            raise SystemExit("Invalid scale fixture boundary")
        targets[0]["EnvironmentVariables"]["GH_TRIAL_SCALE_" + field.upper()] = ident
if port := os.environ.get("GH_TRIAL_LOCAL_PORT"):
    if not port.isdecimal() or not 1024 <= int(port) <= 65535:
        raise SystemExit("Invalid local fixture port")
    targets[0]["EnvironmentVariables"]["GH_TRIAL_LOCAL_PORT"] = port
for role in ("owner", "neutral"):
    if role in data:
        person = data[role]
        if not person["email"].endswith("@example.invalid"):
            raise SystemExit("Expected a disposable fixture account")
        for field in ("id", "email", "password"):
            targets[0]["EnvironmentVariables"][f"GH_TRIAL_{role.upper()}_{field.upper()}"] = person[field]
with open(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
    plistlib.dump(p, file)
