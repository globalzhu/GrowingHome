"""Wire format shared by the local CLI, device simulator and meal cache."""
import base64
import hashlib
import hmac
import json
import re


def pack(payload, key):
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    return {
        "payload": base64.b64encode(raw).decode(),
        "sig": hmac.new(key.encode(), raw, hashlib.sha256).hexdigest(),
    }


def _object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return obj


def _invalid_number(_):
    raise ValueError("Invalid JSON number")


def unpack(envelope, key):
    """Authenticate the actual wire bytes, never a reserialized JSON object."""
    if not (
        isinstance(key, str) and key
        and isinstance(envelope, dict) and set(envelope) == {"payload", "sig"}
        and isinstance(envelope["payload"], str)
        and isinstance(envelope["sig"], str)
        and re.fullmatch(r"[0-9a-f]{64}", envelope["sig"])
    ):
        raise ValueError("Invalid signed envelope")
    raw = base64.b64decode(envelope["payload"], validate=True)
    if base64.b64encode(raw).decode() != envelope["payload"]:
        raise ValueError("Noncanonical envelope")
    expected = hmac.new(key.encode(), raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, envelope["sig"]):
        raise ValueError("Invalid signature")
    obj = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_constant=_invalid_number)
    if not isinstance(obj, dict):
        raise ValueError("Invalid message")
    return obj
