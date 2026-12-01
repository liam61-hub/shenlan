#!/usr/bin/env python3
"""Verify that changing config.language updates reports, slash help, and confirmations in-session."""
import http.server
import json
import os
import pathlib
import pty
import select
import shutil
import signal
import socketserver
import tempfile
import threading
import time

from pty_fixture import clean_text, configure_child, prepare_fixture, record_request, register_cleanup, wait_exit, wait_for

PORT = 0
SCRATCH = pathlib.Path(os.environ.get("SHENLAN_E2E_SCRATCH", "/private/tmp/shenlan-pty-check"))
SCRATCH.mkdir(parents=True, exist_ok=True)
RUN_ROOT = pathlib.Path(tempfile.mkdtemp(prefix="language-", dir=SCRATCH))
WORK = str(RUN_ROOT / "work-language")
HOME = str(RUN_ROOT / "home-language")
CAPTURE = str(RUN_ROOT / "typescript-language")
PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent.parent
CLI = str(PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js")
model_requests = 0

os.makedirs(WORK, exist_ok=True)
os.makedirs(HOME, exist_ok=True)
prepare_fixture(HOME, WORK, {"language": "en"})


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        global model_requests
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        record_request(RUN_ROOT / "language-requests.jsonl", body)
        if b"task classifier" in body:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "choices": [{"message": {"role": "assistant", "content": "general"}}],
            }).encode())
            return

        model_requests += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if model_requests == 1:
            delta = {"choices": [{"delta": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "index": 0,
                    "id": "c_language",
                    "type": "function",
                    "function": {
                        "name": "write",
                        "arguments": json.dumps({"file_path": "language-proof.txt", "content": "fixture"}),
                    },
                }],
            }}]}
        else:
            delta = {"choices": [{"delta": {"content": "fixture-language-complete"}}]}
        self.wfile.write(("data: " + json.dumps(delta) + "\n\n").encode())
        done = {"choices": [{"delta": {}, "finish_reason": "stop", "usage": {
            "prompt_tokens": 10, "completion_tokens": 5,
        }}]}
        self.wfile.write(("data: " + json.dumps(done) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def log_message(self, *_args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


server = Server(("127.0.0.1", PORT), Handler)
PORT = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()

pid, fd = pty.fork()
if pid == 0:
    configure_child(HOME, WORK, PORT, rows=24)
    node = shutil.which("node")
    os.execv(node, [node, CLI])

out = bytearray()
register_cleanup(lambda: (pid, fd, out), CAPTURE)


def drain(timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        readable, _, _ = select.select([fd], [], [], min(0.2, max(0, deadline - time.monotonic())))
        if not readable:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        out.extend(chunk)
    return True


def wait_marker(marker, start=0, timeout=12):
    return wait_for(lambda: marker in clean_text(out[start:]), drain, timeout)


def send(text):
    drain(0.15)
    os.write(fd, text.encode("utf-8"))
    time.sleep(0.25)
    os.write(fd, b"\r")


def close_suggestions():
    os.write(fd, b"\x1b")
    time.sleep(0.15)
    os.write(fd, b"\x7f")
    drain(0.4)


failures = []


def check(name, condition, detail=""):
    print("%-5s %s %s" % ("PASS" if condition else "FAIL", name, detail), flush=True)
    if not condition:
        failures.append(name)


drain(4)
check("input ready", wait_marker("❯"))

slash_start = len(out)
os.write(fd, b"/")
check("English slash descriptions", wait_marker("Manage MCP servers", slash_start))
close_suggestions()

requests_before_context = model_requests
context_start = len(out)
send("/context")
check("English context report", wait_marker("messages (auto-compaction threshold", context_start))
check("context does not call the model", model_requests == requests_before_context)

send("/config set language zh-CN --global")
check("language config written", wait_for(lambda: "language =" in clean_text(out), drain))

context_start = len(out)
send("/context")
check("Chinese context report takes effect immediately", wait_marker("条消息（自动压缩阈值", context_start))

slash_start = len(out)
os.write(fd, b"/")
check("Chinese slash descriptions take effect immediately", wait_marker("管理 MCP servers", slash_start))
close_suggestions()

prompt_start = len(out)
send("Please create a file to check the confirmation language")
check("Chinese confirmation uses configured language", wait_marker("要创建这个文件吗？", prompt_start))
os.write(fd, b"y")
check("approved mock task completes", wait_marker("fixture-language-complete", prompt_start))
check("mock file written", pathlib.Path(WORK, "language-proof.txt").read_text(encoding="utf-8") == "fixture")

config = json.loads(pathlib.Path(HOME, ".shenlan", "config.json").read_text(encoding="utf-8"))
check("language persisted", config.get("language") == "zh-CN")
check("no full-screen clear", b"\x1b[2J" not in out and b"\x1b[3J" not in out)

send("/exit")
code = wait_exit(pid, drain)
check("clean exit", code == 0, "code=%s" % code)
if code is None:
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)

server.shutdown()
pathlib.Path(CAPTURE).write_bytes(out)
print("model requests:", model_requests)
print("RESULT:", "PASS" if not failures else "FAIL %s" % failures)
raise SystemExit(0 if not failures else 1)
