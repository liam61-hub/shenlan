#!/usr/bin/env python3
"""Verify idle Enter submits immediately without a task-relevance request."""
import http.server
import json
import os
import pathlib
import pty
import re
import select
import shutil
import signal
import socketserver
import tempfile
import threading
import time
from pty_fixture import response_json, response_messages, write_response_sse

SCRATCH = pathlib.Path(os.environ.get("SHENLAN_E2E_SCRATCH", tempfile.gettempdir()))
SCRATCH.mkdir(parents=True, exist_ok=True)
ROOT = pathlib.Path(tempfile.mkdtemp(prefix="task-isolation-", dir=SCRATCH))
WORK = ROOT / "work"
HOME = ROOT / "home"
CAPTURE = ROOT / "terminal-output"
PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent.parent
CLI = str(PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js")
WORK.mkdir(parents=True, exist_ok=True)
HOME.mkdir(parents=True, exist_ok=True)
(HOME / ".config" / "shenlan").mkdir(parents=True, exist_ok=True)
(HOME / ".config" / "shenlan" / "config.json").write_text(
    json.dumps({
        "language": "zh-CN",
        "updateCheck": {"enabled": False},
        "balanceCheck": {"enabled": False},
    }),
    encoding="utf-8",
)

requests = []
lock = threading.Lock()


def reply_text(request):
    messages = response_messages(request)
    user_text = " ".join(str(item.get("content", "")) for item in messages if item.get("role") == "user")
    return "reply for " + (user_text[-40:] or "empty")


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(length))
        with lock:
            requests.append(body)
        messages = response_messages(body)
        system = messages[0].get("content", "") if messages else ""
        if "task relevance classifier" in system:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(response_json("related")).encode())
            return
        if "task classifier" in system:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(response_json("general")).encode())
            return
        answer_text = reply_text(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        write_response_sse(self.wfile, answer_text, usage={"input_tokens": 20, "output_tokens": 5})

    def log_message(self, *_args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


server = Server(("127.0.0.1", 0), Handler)
port = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()
pid, fd = pty.fork()
if pid == 0:
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(HOME),
        "XDG_CONFIG_HOME": str(HOME / ".config"),
        "XDG_DATA_HOME": str(HOME / ".local" / "share"),
        "TERM": "xterm-256color",
        "SHENLAN_TERMINAL_BACKGROUND": "dark",
        "SHENLAN_CONFIG_DIR": str(HOME / ".config" / "shenlan"),
        "SHENLAN_COST_LEDGER": str(HOME / "ledger.json"),
        "SHENLAN_BASE_URL": "http://127.0.0.1:%d" % port,
        "SHENLAN_API_KEY": "fixture-key",
        "NO_UPDATE_NOTIFIER": "1",
    }
    os.chdir(WORK)
    import fcntl
    import termios
    import struct
    fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack("HHHH", 16, 48, 0, 0))
    node = shutil.which("node")
    os.execve(node, [node, CLI], env)

output = bytearray()
child_exited = threading.Event()
exit_code = None


def reap_child():
    global exit_code
    try:
        _, status = os.waitpid(pid, 0)
        exit_code = os.waitstatus_to_exitcode(status)
    finally:
        child_exited.set()


threading.Thread(target=reap_child, daemon=True).start()


def drain(timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if not ready:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        output.extend(chunk)
    return True


def clean_output():
    return re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]", b"", bytes(output)).decode("utf-8", errors="replace")


def wait_for(text, timeout=12):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if text in clean_output():
            return True
        if not drain(0.2):
            return False
    return text in clean_output()


def is_relevance(request):
    messages = response_messages(request)
    return bool(messages and "task relevance classifier" in messages[0].get("content", ""))


def is_stream(request):
    return bool(request.get("stream"))


def matching_requests(predicate):
    with lock:
        return [request for request in requests if predicate(request)]


def wait_for_count(predicate, expected, timeout=12):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if len(matching_requests(predicate)) >= expected:
            return True
        if not drain(0.2):
            return False
    return len(matching_requests(predicate)) >= expected


def wait_for_normalized(text, timeout=12):
    expected = re.sub(r"\s+", " ", text)
    deadline = time.time() + timeout
    while time.time() < deadline:
        normalized = re.sub(r"\s+", " ", re.sub(r"(?m)^[ \t]*│ ?", "", clean_output()))
        if expected in normalized:
            return True
        if not drain(0.2):
            return False
    return expected in clean_output()


def send(text):
    time.sleep(0.2)
    os.write(fd, text.encode("utf-8"))
    time.sleep(0.15)
    os.write(fd, b"\r")


failures = []


def check(name, condition, detail=""):
    print("%s %s %s" % ("PASS" if condition else "FAIL", name, detail), flush=True)
    if not condition:
        failures.append(name)


drain(3)
send("first task history")
check("first task completes", wait_for("reply for first task history"))
check("first idle submit skips task relevance preflight", len(matching_requests(is_relevance)) == 0)
check("first user task request reaches the model", wait_for_count(is_stream, 1))

send("related continuation")
check("second idle Enter reaches the model directly", wait_for_count(is_stream, 2))
check("second idle submit still skips task relevance preflight", len(matching_requests(is_relevance)) == 0)
related_body = matching_requests(is_stream)[-1]
related_serialized = json.dumps(related_body, ensure_ascii=False)
check("second request retains existing conversation context", "first task history" in related_serialized and "related continuation" in related_serialized)
check("second task completes", wait_for_normalized(reply_text(related_body)))

send("fresh independent task")
check("third idle Enter reaches the model directly", wait_for_count(is_stream, 3))
check("third idle submit skips task relevance preflight", len(matching_requests(is_relevance)) == 0)
fresh_body = matching_requests(is_stream)[-1]
fresh_serialized = json.dumps(fresh_body, ensure_ascii=False)
check("third request keeps the ongoing conversation", all(text in fresh_serialized for text in ("first task history", "related continuation", "fresh independent task")))
check("third task completes", wait_for_normalized(reply_text(fresh_body)))

send("/exit")
deadline = time.monotonic() + 10
while not child_exited.is_set() and time.monotonic() < deadline:
    if not drain(0.2):
        child_exited.wait(max(0, deadline - time.monotonic()))
        break
drain(0.2)
check("clean exit", exit_code == 0, "code=%s" % exit_code)
if not child_exited.is_set():
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    child_exited.wait(2)
os.close(fd)
CAPTURE.write_bytes(output)
server.shutdown()
print("requests:", len(requests))
print("RESULT:", "PASS" if not failures else "FAIL %s" % failures)
raise SystemExit(0 if not failures else 1)
