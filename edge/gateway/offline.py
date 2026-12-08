"""One disconnected simulator tick using only the authenticated local meal cache."""
import json
import os
import sys
import time

from fleet_state import integer
from schedule import run_offline


def main():
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict) or not set(request) <= {"fault", "now_ms"}:
            return []
        now = request.get("now_ms", int(time.time() * 1000))
        if not integer(now):
            return []
        result = run_offline(os.environ["GH_GATEWAY_JOURNAL"], os.environ["GH_GATEWAY_KEY"],
                             os.environ["GH_SITE_ID"], os.environ["GH_GATEWAY_ID"],
                             request.get("fault"), now)
        return [{"command_id": cid, **ack} for cid, ack in result]
    except (ValueError, KeyError, RecursionError):
        return []


if __name__ == "__main__":
    print(json.dumps({"results": main()}, separators=(",", ":")))
