#!/usr/bin/env python3
"""Exercise the /model effort controls through a real PTY and isolated config."""
import http.server
import json
import os
import pathlib
import pty
import select
import shutil
import signal
import socketserver
import struct
import re
import tempfile
import termios
import threading
import time
from terminal_text import plain_terminal_text

from pty_fixture import prepare_fixture, configure_child, register_cleanup, wait_for, wait_exit

SCRATCH = pathlib.Path(os.environ.get("SHENLAN_E2E_SCRATCH", "/private/tmp/shenlan-model-effort"))
SCRATCH.mkdir(parents=True, exist_ok=True)
WORK_TEMP = tempfile.TemporaryDirectory(prefix="work-model-effort-", dir=SCRATCH)
HOME_TEMP = tempfile.TemporaryDirectory(prefix="home-model-effort-", dir=SCRATCH)
WORK = pathlib.Path(WORK_TEMP.name)
HOME = pathlib.Path(HOME_TEMP.name)
CAPTURE = SCRATCH / "typescript-model-effort"
PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent.parent
CLI = str(PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js")
CONFIG = HOME / ".shenlan" / "config.json"

prepare_fixture(HOME, WORK, {
    "language": "en",
    "model": {"baseUrl": "", "apiKey": "", "model": "gpt-6.2-astra", "maxTokens": 8192},
    "providerKeys": {"openai": "fixture-openai-key"},
    "modelEfforts": {"gpt-6.2-astra": "high"},
})


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.send_response(500)
        self.end_headers()

    def log_message(self, *_args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


server = Server(("127.0.0.1", 0), Handler)
PORT = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()

pid, fd = pty.fork()
if pid == 0:
    configure_child(str(HOME), str(WORK), PORT, rows=30, columns=120)
    for name in ("DEEPSEEK_API_KEY", "QWEN_API_KEY", "BAILIAN_API_KEY", "OPENAI_API_KEY", "GPT_API_KEY"):
        os.environ[name] = ""
    node = shutil.which("node")
    os.execv(node, [node, CLI])

out = bytearray()
register_cleanup(lambda: (pid, fd, out), str(CAPTURE))


def drain(timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if not ready:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        out.extend(chunk)
    return True


def wait_until(marker, timeout=10, since=0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if marker in plain_terminal_text(out[since:]):
            return True
        if not drain(0.3):
            return marker in plain_terminal_text(out[since:])
    return marker in plain_terminal_text(out[since:])


def wait_effort(value, since=0, timeout=10):
    pattern = re.compile(r"Effort:\s*" + re.escape(value) + r"\s*·\s*←/→ to adjust")
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pattern.search(plain_terminal_text(out[since:])):
            return True
        if not drain(0.3):
            break
    return pattern.search(plain_terminal_text(out[since:])) is not None


def enter_command(command):
    os.write(fd, command.encode("utf-8"))
    time.sleep(0.25)
    os.write(fd, b"\r")


def press(key):
    os.write(fd, key)
    time.sleep(0.5)


failures = []
checks = 0


def check(name, condition, detail=""):
    global checks
    checks += 1
    print("%-5s %s %s" % ("PASS" if condition else "FAIL", name, detail), flush=True)
    if not condition:
        failures.append(name)


check("input ready", wait_for(lambda: "❯" in plain_terminal_text(out), drain))
panel_start = len(out)
enter_command("/model")
check("model panel opens", wait_until("1. Default (automatic routing)", since=panel_start))
press(b"\x1b[B")
press(b"\x1b[B")
check("down selects Astra", wait_for(lambda: re.search(r"❯\s+3\.\s+gpt-6\.2-astra", plain_terminal_text(out)) is not None, drain))
check("persisted effort is shown on its own row", wait_effort("high"))
selected_line = next((line for line in plain_terminal_text(out).splitlines() if "gpt-6.2-astra" in line and "❯" in line), "")
check("effort is not appended to the model row", "Effort" not in selected_line and "effort" not in selected_line)
press(b"\x1b[C")
check("right changes effort draft", wait_effort("xhigh"))
press(b"\x1b[D")
check("left restores effort draft", wait_effort("high"))

# Left changes the draft from high to medium; Esc must leave persisted config alone.
press(b"\x1b[D")
check("left changes effort draft", wait_effort("medium"))
press(b"\x1b")
drain(0.5)
config = json.loads(CONFIG.read_text(encoding="utf-8"))
check("Esc discards draft", config.get("modelEfforts", {}).get("gpt-6.2-astra") == "high")

# Session-only applies the draft to runtime but does not write it. Enter then persists it.
session_panel_start = len(out)
enter_command("/model")
check("session-only model panel opens", wait_until("1. Default (automatic routing)", since=session_panel_start))
press(b"\x1b[B")
press(b"\x1b[B")
astra_pattern = re.compile(r"❯\s+3\.\s+gpt-6\.2-astra")
check(
    "Astra selected for session-only change",
    wait_for(lambda: astra_pattern.search(plain_terminal_text(out[session_panel_start:])) is not None, drain),
)
draft_start = len(out)
press(b"\x1b[D")
check("second draft is medium", wait_effort("medium", since=draft_start))
session_switch_start = len(out)
press(b"s")
check(
    "session-only switch completes",
    wait_until("switched to: gpt-6.2-astra (this session only)", since=session_switch_start),
)
config = json.loads(CONFIG.read_text(encoding="utf-8"))
check("s does not persist effort", config.get("modelEfforts", {}).get("gpt-6.2-astra") == "high")

save_panel_start = len(out)
enter_command("/model")
check("save model panel opens", wait_until("1. Default (automatic routing)", since=save_panel_start))
check(
    "Astra selected before saving",
    wait_for(lambda: astra_pattern.search(plain_terminal_text(out[save_panel_start:])) is not None, drain),
)
check("medium effort restored", wait_effort("medium", since=save_panel_start))
save_start = len(out)
press(b"\r")
check("Enter saves model", wait_until("switched to: gpt-6.2-astra (locked)", since=save_start))
config = json.loads(CONFIG.read_text(encoding="utf-8"))
check("Enter persists effort", config.get("modelEfforts", {}).get("gpt-6.2-astra") == "medium")

panel_start = len(out)
enter_command("/model")
check("reset model panel opens", wait_until("1. Default (automatic routing)", since=panel_start))
check(
    "Astra selected for effort reset",
    wait_for(lambda: astra_pattern.search(plain_terminal_text(out[panel_start:])) is not None, drain),
)
check("effort is restored", wait_effort("medium", since=panel_start))
change_start = len(out)
press(b"\x1b[D")
check("left reaches low effort", wait_effort("low", since=change_start))
change_start = len(out)
press(b"\x1b[D")
check("left reaches Default", wait_effort("Default", since=change_start))
save_start = len(out)
press(b"\r")
check("Enter saves Default", wait_until("switched to: gpt-6.2-astra (locked)", since=save_start))
config = json.loads(CONFIG.read_text(encoding="utf-8"))
check("Default removes persisted effort", "gpt-6.2-astra" not in config.get("modelEfforts", {}))

quit_start = len(out)
enter_command("/quit")
wait_until("Exit", since=quit_start)
code = wait_exit(pid, drain)
check("clean exit", code == 0, "code=%s" % code)
server.shutdown()
server.server_close()
print("model effort PTY: %d passed, %d failed" % (checks - len(failures), len(failures)), flush=True)
sys_code = 1 if failures else 0
raise SystemExit(sys_code)
