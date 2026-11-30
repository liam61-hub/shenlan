#!/usr/bin/env python3
"""Interactive task isolation regression using a local mock model and PTY."""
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


def relevance_input(request):
    messages = request.get("messages", [])
    return json.loads(messages[-1]["content"]).get("untrusted_data", {}).get("input", "")


def reply_text(request):
    user_text = " ".join(str(item.get("content", "")) for item in request.get("messages", []) if item.get("role") == "user")
    return "reply for " + (user_text[-40:] or "empty")


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(length))
        with lock:
            requests.append(body)
        messages = body.get("messages", [])
        system = messages[0].get("content", "") if messages else ""
        if "task relevance classifier" in system:
            time.sleep(0.3)
            verdict = "related" if relevance_input(body) == "related continuation" else "unrelated"
            answer = {"choices": [{"message": {"role": "assistant", "content": verdict}, "finish_reason": "stop"}]}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            try:
                self.wfile.write(json.dumps(answer).encode())
            except OSError:
                pass
            return
        if "task classifier" in system:
            answer = {"choices": [{"message": {"role": "assistant", "content": "general"}, "finish_reason": "stop"}]}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(answer).encode())
            return
        if not body.get("stream"):
            answer = {"choices": [{"message": {"role": "assistant", "content": ""}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 10, "completion_tokens": 1}}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(answer).encode())
            return
        answer_text = reply_text(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for item in (
            {"choices": [{"delta": {"role": "assistant", "content": answer_text}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 20, "completion_tokens": 5}},
        ):
            self.wfile.write(("data: " + json.dumps(item) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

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


# Drain the PTY separately while one blocking wait collects the child's exit status.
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


def clean_output(start=0):
    return re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]", b"", bytes(output[start:])).decode("utf-8", errors="replace")


def normalized_output(start=0):
    # Wrapped prompts and saved notices repeat their display markers on each row.
    without_gutters = re.sub(r"(?m)^[ \t]*[│ℹ] ?", "", clean_output(start))
    return re.sub(r"\s+", " ", without_gutters)


def wait_for(text, timeout=12):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if text in clean_output():
            return True
        if not drain(0.2):
            return False
    return text in clean_output()


def count_requests(predicate):
    with lock:
        return sum(1 for request in requests if predicate(request))


def wait_for_count(predicate, expected, timeout=12):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if count_requests(predicate) >= expected:
            return True
        if not drain(0.2):
            return False
    return count_requests(predicate) >= expected


def wait_for_occurrences(text, expected, timeout=12):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if clean_output().count(text) >= expected:
            return True
        if not drain(0.2):
            return False
    return clean_output().count(text) >= expected


def wait_for_normalized(text, timeout=12):
    expected = re.sub(r"\s+", " ", text)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if expected in normalized_output():
            return True
        if not drain(0.2):
            return False
    return expected in normalized_output()


def wait_for_resume_id(prefix, start=0, timeout=12):
    # Narrow terminals may wrap both the command and the UUID.
    pattern = re.compile(re.escape(prefix) + r"\s*shenlan\s+--resume\s+([0-9a-f-](?:\s*[0-9a-f-]){35})(?![0-9a-f-])")
    deadline = time.monotonic() + timeout
    while True:
        match = pattern.search(normalized_output(start))
        if match:
            session_id = re.sub(r"\s+", "", match.group(1))
            if re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", session_id):
                return session_id
        if time.monotonic() >= deadline or not drain(0.2):
            return None


def send(text):
    # Let Ink finish the previous response/frame before the first byte is typed.
    time.sleep(0.2)
    os.write(fd, text.encode("utf-8"))
    time.sleep(0.15)
    os.write(fd, b"\r")


def check(name, condition, detail=""):
    print("%s %s %s" % ("PASS" if condition else "FAIL", name, detail), flush=True)
    if not condition:
        failures.append(name)


failures = []
drain(3)
send("first task history")
check("first task completes", wait_for("reply for first task history"))
check("no preflight on first task", sum("task relevance classifier" in str(r) for r in requests) == 0)

is_relevance = lambda request: "task relevance classifier" in str(request.get("messages", [{}])[0].get("content", ""))
is_stream = lambda request: bool(request.get("stream"))

# A normal related verdict must release the input lock before the next draft.
send("related continuation")
check("related input submits without isolation prompt", wait_for_count(is_relevance, 1) and wait_for_count(is_stream, 2))
related_body = next((r for r in reversed(requests) if is_stream(r)), {})
check("related turn completes with previous context", "first task history" in json.dumps(related_body) and wait_for_normalized(reply_text(related_body)))
check("related verdict does not show isolation prompt", "检测到新任务可能与当前会话无关" not in clean_output())

# A repeated Enter cannot duplicate the preflight; Ctrl+C aborts its bounded request and keeps the draft.
send("cancel draft task")
check("preflight starts once", wait_for_count(is_relevance, 2))
latest_relevance = next((r for r in reversed(requests) if is_relevance(r)), {})
check("related submission clears draft and unlocks next input", relevance_input(latest_relevance) == "cancel draft task")
os.write(fd, b"\r")
time.sleep(0.05)
os.write(fd, b"\x03")
time.sleep(0.25)
check("Ctrl+C cancels in-flight preflight and preserves draft", wait_for("cancel draft task"))
check("duplicate Enter does not start another preflight", count_requests(is_relevance) == 2)
before_streams = count_requests(is_stream)
check("preflight cancellation sends no user request", before_streams == 2)

# Retrying the retained draft reaches the prompt; Ctrl+C there also cancels submission.
os.write(fd, b"\r")
check("unrelated prompt appears", wait_for_count(is_relevance, 3) and wait_for_occurrences("检测到新任务可能与当前会话无关", 1))
old_id = wait_for_resume_id("恢复当前任务：")
check("old-session recovery command shown", old_id is not None)
os.write(fd, b"\x03")
time.sleep(0.25)
check("confirmation Ctrl+C preserves the pending draft", wait_for("cancel draft task"))
check("confirmation cancellation sends no user request", count_requests(is_stream) == before_streams)

# Escape keeps the old context and submits the pending input normally.
os.write(fd, b"\r")
check("prompt returns for retained draft", wait_for_count(is_relevance, 4) and wait_for_occurrences("检测到新任务可能与当前会话无关", 2))
os.write(fd, b"\x1b")
kept = wait_for_count(is_stream, before_streams + 1)
keep_body = next((r for r in reversed(requests) if r.get("stream")), {})
check("Escape keeps context and submits", kept and wait_for_normalized(reply_text(keep_body)))
check("kept request includes previous turn", "first task history" in json.dumps(keep_body, ensure_ascii=False))

# A failed checkpoint leaves the old session active and the draft available for retry.
session_dir = HOME / ".local" / "share" / "shenlan" / "sessions"
send("persist failure task")
check("save-failure prompt appears", wait_for_count(is_relevance, 5) and wait_for_occurrences("检测到新任务可能与当前会话无关", 3))
before_failed_isolation = count_requests(is_stream)
os.chmod(session_dir, 0o500)
try:
    os.write(fd, b"2")
    check("save failure is reported", wait_for("保存会话失败"))
    check("save failure does not submit", count_requests(is_stream) == before_failed_isolation)
finally:
    os.chmod(session_dir, 0o700)
os.write(fd, b"\r")
check("retained input can be retried", wait_for_count(is_relevance, 6) and wait_for_occurrences("检测到新任务可能与当前会话无关", 4))
os.write(fd, b"\x1b")
check("retry is submitted after storage recovers", wait_for_count(is_stream, before_failed_isolation + 1))
retry_body = next((r for r in reversed(requests) if r.get("stream")), {})
retry_serialized = json.dumps(retry_body, ensure_ascii=False)
check("retry request contains retained input and old context", "persist failure task" in retry_serialized and "first task history" in retry_serialized)

# Explicit isolation persists both sessions and sends the next request without old task messages.
send("fresh isolated task")
check("second unrelated prompt appears", wait_for_count(is_relevance, 7) and wait_for_occurrences("检测到新任务可能与当前会话无关", 5))
switch_start = len(output)
os.write(fd, b"2")
check("isolated task completes", wait_for_count(is_stream, before_failed_isolation + 2) and wait_for_normalized("reply for fresh isolated task"))
new_body = next((r for r in reversed(requests) if r.get("stream")), {})
serialized_new = json.dumps(new_body, ensure_ascii=False)
check("new request excludes old context", "first task history" not in serialized_new and "cancel draft task" not in serialized_new)
check("old task remains in terminal scrollback", "first task history" in clean_output())
saved_id = wait_for_resume_id("Previous task saved. Resume with:", switch_start)
check("resume path remains in terminal scrollback", old_id is not None and saved_id == old_id)
check("terminal history did not clear", b"\x1b[2J" not in output and b"\x1b[3J" not in output)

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

if old_id:
    old_path = session_dir / (old_id + ".jsonl")
    old_text = old_path.read_text(encoding="utf-8") if old_path.exists() else ""
    check("old session checkpoint remains resumable", "first task history" in old_text and "cancel draft task" in old_text and "persist failure task" in old_text)
    fresh_paths = [path for path in session_dir.glob("*.jsonl") if "fresh isolated task" in path.read_text(encoding="utf-8")]
    check("fresh session checkpoint contains only new task", len(fresh_paths) == 1 and "first task history" not in fresh_paths[0].read_text(encoding="utf-8") and "cancel draft task" not in fresh_paths[0].read_text(encoding="utf-8"))
    fresh_meta = fresh_paths[0].with_suffix(".meta.json") if fresh_paths else None
    meta_data = json.loads(fresh_meta.read_text(encoding="utf-8")) if fresh_meta and fresh_meta.exists() else {}
    check("fresh session retains project scope", meta_data.get("projectPath") == os.path.realpath(WORK))

CAPTURE.parent.mkdir(parents=True, exist_ok=True)
CAPTURE.write_bytes(output)
server.shutdown()
print("requests:", len(requests))
print("RESULT:", "PASS" if not failures else "FAIL %s" % failures)
raise SystemExit(0 if not failures else 1)
