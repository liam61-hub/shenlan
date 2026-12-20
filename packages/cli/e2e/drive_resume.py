#!/usr/bin/env python3
"""会话持久化 + 挂起/信号端到端验证（shenlan 防“无声挂起/丢会话”加固）：

仓库内 E2E 回归脚本（沉淀自 /private/tmp/shenlan-pty-check）。
  1. /exit → 输出含 `shenlan --resume <id>`，sessions 目录存在 <id>.jsonl 且含消息
  2. New sessions, --continue, and --resume send the Shenlan identity and progress instructions in their first request.
  3. SIGTSTP stops the process; SIGCONT restores input and shows the resume notice.
  4. External signals and fatal JavaScript errors report a safe exit reason and save the session.
  5. /clear 不发任何清屏/清滚动区序列（\\x1b[2J、\\x1b[3J 均不出现），
     旧内容保留在屏幕/滚动区可上滑查看
"""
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
from urllib.parse import quote

from pty_fixture import prepare_fixture, configure_child, register_cleanup, record_request, clean_text, wait_for, wait_exit as child_exit, fixture_messages, response_json, write_fixture_sse

PORT = 0
# scratch 目录可用环境变量覆盖（默认 /private/tmp/shenlan-pty-check）
SCRATCH = os.environ.get("SHENLAN_E2E_SCRATCH", "/private/tmp/shenlan-pty-check")
WORK = SCRATCH + "/work6"
HOME = SCRATCH + "/home6"
SESSIONS = HOME + "/.local/share/shenlan/sessions"
CAPTURE = SCRATCH + "/typescript-resume"
# 从脚本位置推导项目根（packages/cli/e2e → 仓库根）
PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent.parent
CLI = str(PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js")

os.makedirs(WORK, exist_ok=True)
os.makedirs(HOME, exist_ok=True)
prepare_fixture(HOME, WORK, {"language": "en", "balanceCheck": {"enabled": False}})

LEGACY_IDENTITY = "You are shenlan（深蓝）, a professional AI coding assistant running as a CLI agent."
CURRENT_IDENTITY = (
    "You are Shenlan, a professional AI coding assistant running as a CLI agent. "
    "Use Shenlan as your name in all languages. Reply in the language of the user's latest message."
)
PROGRESS_SECTION = "\n\n## Progress Updates\n"

requests = []
lock = threading.Lock()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        record_request(pathlib.Path(SCRATCH) / "resume-requests.jsonl", body)
        # 路由分类器调用（非流式、system 提示含 "task classifier"）：不消耗脚本序号，
        # 直接回枚举值 —— 否则 mock 脚本会与真实请求序列错位（每个用户轮次都会多一次分类调用）。
        if b"task relevance classifier" in body or b"task classifier" in body:
            content = "related" if b"task relevance classifier" in body else "general"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(response_json(content)).encode())
            return
        try:
            parsed = json.loads(body)
        except Exception:
            parsed = {}
        parsed["messages"] = fixture_messages(parsed)
        with lock:
            requests.append(parsed)
            request_number = len(requests)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        delta = {"choices": [{"delta": {"content": "这是 mock 回复。 [%d]" % request_number}}]}
        write_fixture_sse(self.wfile, delta, usage={"input_tokens": 5, "output_tokens": 5})

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


server = Server(("127.0.0.1", PORT), Handler)
PORT = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()


def spawn(args, node_args=()):
    pid, fd = pty.fork()
    if pid == 0:
        configure_child(HOME, WORK, PORT)
        node = shutil.which("node")
        os.execv(node, [node, *node_args, CLI, *args])
    return pid, fd


def drain(fd, out, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.3)
        if not r:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        out += chunk
    return True


def send(fd, text):
    os.write(fd, text.encode("utf-8"))
    time.sleep(0.4)
    os.write(fd, b"\r")


def wait_for_output(fd, out, marker, timeout=10):
    deadline = time.monotonic() + timeout
    while marker not in out and time.monotonic() < deadline:
        if not drain(fd, out, 0.2):
            break
    return marker in out


def wait_still(fd, out, quiet=4.0, cap=60):
    """连续 quiet 秒无新输出视为静止（上限 cap 秒）"""
    deadline = time.time() + cap
    while time.time() < deadline:
        before = len(out)
        if not drain(fd, out, quiet):
            return False
        if len(out) == before:
            return True
    return True

def send_turn(fd, out, text):
    with lock:
        expected = len(requests) + 1
    offset = len(out)
    send(fd, text)
    received = wait_for(
        lambda: len(requests) >= expected and
        "这是 mock 回复。 [%d]" % expected in clean_text(out[offset:]),
        lambda timeout: drain(fd, out, timeout),
    )
    check("completed new turn: " + text, received)
    return received


def wait_ready(fd, out):
    check("input ready", wait_for(lambda: "❯" in clean_text(out), lambda timeout: drain(fd, out, timeout)))


def ps_state(pid):
    return os.popen("ps -o stat= -p %d" % pid).read().strip()


def wait_exit(pid, fd, out, timeout=10):
    code = child_exit(pid, lambda timeout: drain(fd, out, timeout), timeout)
    if code is None:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    drain(fd, out, 0.1)
    os.close(fd)
    return code is not None, code


fails = []


def request_messages(index):
    with lock:
        return requests[index]["messages"] if index < len(requests) else []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print("%-5s %s %s" % (status, name, detail))
    if not cond:
        fails.append(name)


def resume_id_from(out):
    m = re.search(rb"shenlan --resume ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", out)
    return m.group(1).decode() if m else None


def jsonl_messages(sid):
    path = os.path.join(SESSIONS, sid + ".jsonl")
    if not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        lines = [l for l in f.read().splitlines() if l.strip()]
    return [json.loads(l) for l in lines]


all_out = bytearray()
register_cleanup(lambda: (pid, fd, all_out + out), CAPTURE)

# ============ Phase 1: /exit → 落盘 + resume 提示 ============
pid, fd = spawn([])
out = bytearray()
wait_ready(fd, out)
send_turn(fd, out, "第一轮对话")
first_system = next((m["content"] for m in request_messages(0) if m["role"] == "system"), "")
check("p1 first request uses the Shenlan identity", first_system.startswith(CURRENT_IDENTITY))
check("p1 first request includes progress instructions once", first_system.count(PROGRESS_SECTION) == 1)
send(fd, "/exit")
exited, code = wait_exit(pid, fd, out)
check("p1 exit code", exited and code == 0, "code=%s" % code)
check("p1 normal exit has no reason notice", b"Shenlan stopped (" not in out)
text = out.decode("utf-8", errors="replace")
sid1 = resume_id_from(out)
check("p1 resume hint printed", sid1 is not None, "sid=%s" % sid1)
if sid1 is None:
    raise AssertionError("Missing persisted session identity")
msgs1 = jsonl_messages(sid1) if sid1 else None
check(
    "p1 jsonl persisted",
    msgs1 is not None and any("第一轮对话" in str(m.get("content", "")) for m in msgs1),
    "msgs=%s" % (len(msgs1) if msgs1 else 0),
)
saved_system = next((m["content"] for m in msgs1 or [] if m.get("role") == "system"), "")
check("p1 saved system prompt excludes request-only instructions", bool(saved_system) and PROGRESS_SECTION not in saved_system)
all_out += out

# ============ Phase 2: Restore a saved session with the legacy built-in prompt ============
legacy_prompt = LEGACY_IDENTITY + (
    " You operate in a terminal environment with real-time tool execution visibility."
    " Your capabilities span file operations, code search, shell commands, project analysis, and web research."
    "\n\n## Project Instructions\nKeep 深蓝 in project documentation."
    "\n\n<!-- shenlan:memory:start -->\nSaved note about 深蓝.\n<!-- shenlan:memory:end -->"
)
legacy_messages = [
    {"role": "system", "content": legacy_prompt},
    {"role": "user", "content": "第一轮对话：深蓝"},
    {"role": "assistant", "content": "我是深蓝。"},
]
source_session = pathlib.Path(SESSIONS, sid1 + ".jsonl")
legacy_jsonl = "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in legacy_messages)
source_session.write_text(legacy_jsonl, encoding="utf-8")
for args, banner in ((["--continue"], "Continued session"), (["--resume", sid1], "Resumed session")):
    flag = args[0]
    with lock:
        base_req_count = len(requests)
    pid, fd = spawn(args)
    out = bytearray()
    wait_ready(fd, out)
    check(f"p2 {flag} banner selects the legacy session", f"{banner} {sid1}" in clean_text(out))
    send_turn(fd, out, "第二轮追问")
    restored = request_messages(base_req_count)
    restored_system = restored[0]["content"] if restored else ""
    check(f"p2 {flag} upgrades the identity and preserves the rest of the saved prompt",
          restored_system.partition(PROGRESS_SECTION)[0] == legacy_prompt.replace(LEGACY_IDENTITY, CURRENT_IDENTITY, 1))
    check(f"p2 {flag} includes progress instructions once", restored_system.count(PROGRESS_SECTION) == 1)
    check(f"p2 {flag} preserves historical user and assistant text",
          [(m["role"], m["content"]) for m in restored[1:3]] ==
          [(m["role"], m["content"]) for m in legacy_messages[1:]])
    send(fd, "/quit")
    exited, code = wait_exit(pid, fd, out)
    check(f"p2 {flag} exit code", exited and code == 0, f"code={code}")
    sid2 = resume_id_from(out)
    check(f"p2 {flag} new session id", sid2 is not None and sid2 != sid1, f"sid2={sid2}")
    check(f"p2 {flag} keeps the source session file", source_session.read_text(encoding="utf-8") == legacy_jsonl)
    all_out += out

# ============ Phase 3: SIGTSTP / SIGCONT / SIGTERM ============
pid, fd = spawn([])
out = bytearray()
wait_ready(fd, out)
send_turn(fd, out, "信号测试")
check("p3 running before signals", "T" not in ps_state(pid), "stat=%s" % ps_state(pid))

os.kill(pid, signal.SIGTSTP)
wait_for(lambda: "T" in ps_state(pid), lambda timeout: drain(fd, out, timeout))
st = ps_state(pid)
check("p3 stopped by SIGTSTP", "T" in st, "stat=%s" % st)

os.kill(pid, signal.SIGCONT)
wait_for(lambda: "Resumed after being suspended" in clean_text(out), lambda timeout: drain(fd, out, timeout))
st = ps_state(pid)
check("p3 resumed by SIGCONT", "T" not in st, "stat=%s" % st)
check("p3 resumed notice", "Resumed after being suspended" in clean_text(out))

check("p3 input works after resume", send_turn(fd, out, "挂起后继续"))

os.kill(pid, signal.SIGTERM)
exited, code = wait_exit(pid, fd, out)
check("p3 SIGTERM exit code", exited and code == 0, "code=%s" % code)
check("p3 SIGTERM exit reason", b"Shenlan stopped (SIGTERM)." in out)
sid3 = resume_id_from(out)
check("p3 SIGTERM resume hint", sid3 is not None, "sid3=%s" % sid3)
msgs3 = jsonl_messages(sid3) if sid3 else None
check(
    "p3 SIGTERM jsonl persisted",
    msgs3 is not None and any("挂起后继续" in str(m.get("content", "")) for m in msgs3),
    "msgs=%s" % (len(msgs3) if msgs3 else 0),
)
all_out += out

# ============ Phase 4: External exit causes and session recovery ============
def check_external_exit(label, trigger_exit, expected_code, node_args=()):
    pid, fd = spawn([], node_args)
    out = bytearray()
    exited = False
    wait_exit_called = False
    try:
        if wait_for_output(fd, out, "█".encode()):
            send(fd, "中断测试")
        ready = wait_for_output(fd, out, "这是 mock 回复。".encode())
        check(f"p4 {label} ready to receive the signal", ready)
        if not ready:
            return out

        trigger_exit(pid)
        wait_exit_called = True
        exited, code = wait_exit(pid, fd, out)
        check(f"p4 {label} exit code", exited and code == expected_code, f"code={code}")
        reason = f"{label} (Error)" if node_args else label
        check(f"p4 {label} exit reason", f"Shenlan stopped ({reason}).".encode() in out)
        sid = resume_id_from(out)
        check(f"p4 {label} resume hint", sid is not None, f"sid={sid}")
        msgs = jsonl_messages(sid) if sid else None
        check(
            f"p4 {label} jsonl persisted",
            msgs is not None and any("中断测试" in str(m.get("content", "")) for m in msgs),
            f"msgs={len(msgs) if msgs else 0}",
        )
    finally:
        if not wait_exit_called:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                os.waitpid(pid, 0)
            except ChildProcessError:
                pass
            os.close(fd)
        all_out.extend(out)
    return out


for exit_signal in (signal.SIGINT, signal.SIGHUP):
    check_external_exit(exit_signal.name, lambda pid: os.kill(pid, exit_signal), 0)

for label, javascript in (
    ("uncaught exception", "throw new Error('private-exit-details')"),
    ("unhandled rejection", "Promise.reject(new Error('private-exit-details'))"),
):
    trigger = pathlib.Path(tempfile.mkdtemp(prefix="fatal-exit-", dir=SCRATCH)) / "trigger"
    preload = "".join((
        "import { existsSync } from 'node:fs';",
        f"const trigger = {json.dumps(str(trigger))};",
        "const timer = setInterval(() => { if (!existsSync(trigger)) return;",
        f"clearInterval(timer); {javascript}; }}, 20);",
        "timer.unref();",
    ))
    out = check_external_exit(label, lambda _pid: trigger.touch(exist_ok=False), 1, (
        "--import", f"data:text/javascript,{quote(preload)}",
    ))
    check(f"p4 {label} omits raw exception details", b"private-exit-details" not in out)

# ============ Phase 5: /clear 后落盘重置，旧消息不残留 ============
pid, fd = spawn([])
out = bytearray()
wait_ready(fd, out)
send_turn(fd, out, "将被清除的消息")
send(fd, "/clear")
check("clear notice", wait_for(lambda: "Context cleared" in clean_text(out), lambda timeout: drain(fd, out, timeout)))
send_turn(fd, out, "清除后的消息")
send(fd, "/exit")
exited, code = wait_exit(pid, fd, out)
check("p5 exit code", exited and code == 0, "code=%s" % code)
sid5 = resume_id_from(out)
check("p5 resume hint printed", sid5 is not None, "sid5=%s" % sid5)
msgs5 = jsonl_messages(sid5) if sid5 else None
contents5 = " ".join(str(m.get("content", "")) for m in (msgs5 or []))
check(
    "p5 cleared msg removed from jsonl",
    msgs5 is not None and "将被清除的消息" not in contents5 and "清除后的消息" in contents5,
    "msgs=%s" % (len(msgs5) if msgs5 else 0),
)
all_out += out
out = bytearray()

# ============ 回归：无任何清屏/清滚动区序列 ============
# /clear 不发清屏序列（xterm.js 系终端的 2J 会直接删除缓冲内容，丢历史），
# 旧内容保留在屏幕/滚动区；全程 2J（Ink 帧溢出等）与 3J（清滚动区）均不允许。
j2_count = all_out.count(b"\x1b[2J")
j3_count = all_out.count(b"\x1b[3J")
check("no screen-clear sequence (2J)", j2_count == 0, "count=%s" % j2_count)
check("no scrollback-clear sequence (3J)", j3_count == 0, "count=%s" % j3_count)

server.shutdown()
with open(CAPTURE, "wb") as f:
    f.write(all_out)

print("captured bytes:", len(all_out))
print("RESULT:", "PASS" if not fails else "FAIL %s" % fails)
raise SystemExit(1 if fails else 0)
