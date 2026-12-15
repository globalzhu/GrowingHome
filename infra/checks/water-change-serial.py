"""Pipe the real wire codec through a native controller. No physical ports."""
import json
from pathlib import Path
from subprocess import PIPE, Popen
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "edge/gateway"))
from water_change import checked_reply, command, read_report, write_command


with Popen([sys.argv[1]], stdin=PIPE, stdout=PIPE) as board:
    for pins in sys.stdin:
        board.stdin.write(pins.encode())
        board.stdin.flush()
        state = read_report(board.stdout.readline())
        assert state and not (state["drain"] and state["fill"])
        print(json.dumps(state), flush=True)
        answer = json.loads(sys.stdin.readline())
        if answer == "disconnect":
            board.stdin.write(b"\n")
        else:
            cmd = (command(state, "arm") if answer == "local_arm" else
                   checked_reply(answer, {"enabled": True, "state": state}, state))
            assert cmd
            write_command(board.stdin, cmd)
        board.stdin.flush()
