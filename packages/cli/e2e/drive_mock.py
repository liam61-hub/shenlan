#!/usr/bin/env python3
"""PTY 回归驱动 + 本地 mock LLM（自包含，无需外部网络）。

仓库内 E2E 回归脚本（沉淀自 /private/tmp/shenlan-pty-check）。

场景（对齐计划 Test Plan）：
  1. 启动 CLI（env 指向本地 mock，HOME/工作目录用 scratch，不碰真实配置）
  2. 提交长任务"权益卡逻辑介绍一下" → mock 连续返回 35 轮工具调用（>30 轮不报错）
  3. Submit a follow-up and verify the first 37 requests retain the initial model.
  4. /quit 退出

输出：
  mock-requests.log      每个请求的 model（路由/粘性断言）
  typescript-mock        原始 PTY 字节（无 \\x1b[2J\\x1b[3J\\x1b[H 整屏清空断言）
"""
import http.server
import json
import os
import pathlib
import pty
import select
import shutil
import signal
import socketserver
import threading
import time

from pty_fixture import prepare_fixture, configure_child, register_cleanup, record_request, clean_text, wait_for, wait_exit

PORT = 0
# scratch 目录可用环境变量覆盖（默认 /private/tmp/shenlan-pty-check）
SCRATCH = os.environ.get("SHENLAN_E2E_SCRATCH", "/private/tmp/shenlan-pty-check")
WORK = SCRATCH + "/work2"
HOME = SCRATCH + "/home2"
LOG = SCRATCH + "/mock-requests.log"
CAPTURE = SCRATCH + "/typescript-mock"
TOOL_ROUNDS = 35
# 从脚本位置推导项目根（packages/cli/e2e → 仓库根）
PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent.parent
CLI = str(PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js")

os.makedirs(WORK, exist_ok=True)
os.makedirs(HOME, exist_ok=True)
try:
    os.remove(LOG)
except FileNotFoundError:
    pass

prepare_fixture(HOME, WORK)

count = 0
lock = threading.Lock()


def noop_tool_delta():
    n = count
    call_id = "call_%d" % n
    args = json.dumps({"file_path": "f%d.txt" % n})
    return {
        "choices": [{
            "delta": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "index": 0,
                    "id": call_id,
                    "type": "function",
                    "function": {"name": "noop_tool", "arguments": args},
                }],
            }
        }]
    }


def write_tool_delta():
    return {
        "choices": [{
            "delta": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "index": 0,
                    "id": "w_%d" % count,
                    "type": "function",
                    "function": {
                        "name": "write",
                        "arguments": json.dumps({"file_path": "perm.txt", "content": "hi"}),
                    },
                }],
            }
        }]
    }


def text_delta(content="任务完成，这是最终答案。"):
    return {"choices": [{"delta": {"content": content}}]}


# 请求脚本：35 轮 noop 工具 → 两条最终答案 → /compact 摘要请求（chat 解析失败降级）→
# 权限阶段 A（write 弹确认）→ 最终答案 → 权限阶段 B（write，bypass 不弹）→ 最终答案
script = (
    [noop_tool_delta] * TOOL_ROUNDS
    + [text_delta, text_delta, text_delta]
    + [write_tool_delta, text_delta, write_tool_delta, text_delta]
)


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        global count
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        record_request(SCRATCH + "/mock-payloads.jsonl", body)
        # 路由分类器调用（非流式、system 提示含 "task classifier"）：不消耗脚本序号，
        # 直接回枚举值 —— 否则 mock 脚本会与真实请求序列错位（每个用户轮次都会多一次分类调用）。
        if b"task relevance classifier" in body or b"task classifier" in body:
            content = "related" if b"task relevance classifier" in body else "general"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"choices": [{"message": {"role": "assistant", "content": content, "finish_reason": "stop"}}]}).encode())
            return
        try:
            parsed = json.loads(body)
        except Exception:
            parsed = {}
        with lock:
            count += 1
            n = count
        model = parsed.get("model", "unknown")
        with open(LOG, "a") as f:
            f.write("%d\t%s\n" % (n, model))

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        fn = script[n - 1] if n <= len(script) else (lambda: text_delta("（结束）"))
        delta = fn()
        self.wfile.write(("data: " + json.dumps(delta) + "\n\n").encode())
        done = {
            "choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 10},
        }
        self.wfile.write(("data: " + json.dumps(done) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def log_message(self, *args):
        pass


server = socketserver.ThreadingTCPServer(("127.0.0.1", PORT), Handler)
PORT = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()

pid, fd = pty.fork()
if pid == 0:
    configure_child(HOME, WORK, PORT)
    node = shutil.which("node")
    os.execv(node, [node, CLI])

out = bytearray()
register_cleanup(lambda: (pid, fd, out), CAPTURE)


def drain(timeout):
    global out
    deadline = time.time() + timeout
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.5)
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


def send(text):
    drain(0.2)
    os.write(fd, text.encode("utf-8"))
    time.sleep(0.4)
    os.write(fd, b"\r")


failed = []


def expect(cond, label):
    print(("PASS:" if cond else "FAIL:"), label, flush=True)
    if not cond:
        failed.append(label)


def wait_text(text, offset=0, timeout=20):
    return wait_for(lambda: text in clean_text(out[offset:]), drain, timeout)


expect(wait_text("❯"), "input ready")
send("权益卡逻辑介绍一下")
expect(wait_text("任务完成，这是最终答案。", timeout=60), "35 tool rounds completed")

before = len(out)
send("你好")
expect(wait_text("任务完成，这是最终答案。", before), "follow-up completed")

# 斜杠命令端到端验证：/context 构成 → /compact 压缩（LLM 摘要走 mock 会失败降级规则）→ /model 切换
send("/context")
drain(2.0)
send("/compact")
expect(wait_text("上下文已压缩"), "compact completed")
send("/model deepseek-v4-pro")
expect(wait_text("已切换到：deepseek-v4-pro"), "model command completed")
send("/model")
drain(0.5)
# /model opens an interactive selector; close it before submitting another task.
os.write(fd, b"\x1b")
drain(0.3)

# ---- 权限模式端到端验证 ----
# 阶段 A：default 模式 → write 工具应弹出确认
before = len(out)
send("写个文件")
expect(wait_text("要创建这个文件吗？"), "default mode requests write confirmation")
os.write(fd, b"y")  # Yes, proceed
expect(wait_for(lambda: count >= 40 and pathlib.Path(WORK, "perm.txt").exists(), drain) and wait_text("任务完成，这是最终答案。", before), "approved write completed")
expect(pathlib.Path(WORK, "perm.txt").read_text(encoding="utf-8") == "hi", "approved file content")

# Shift+Tab x3: default -> acceptEdits -> plan -> bypassPermissions.
os.write(fd, b"\x1b[Z")
time.sleep(0.5)
os.write(fd, b"\x1b[Z")
time.sleep(0.5)
os.write(fd, b"\x1b[Z")
expect(wait_text("BYPASS"), "bypass mode selected")

# 阶段 B：bypass 模式 → write 工具不再弹确认
before = len(out)
send("再写一个文件")
expect(wait_for(lambda: count >= 42, drain) and wait_text("任务完成，这是最终答案。", before), "bypass write finishes without approval")
expect("要修改这些文件吗？" not in clean_text(out[before:]), "bypass write does not prompt")

send("/quit")
exit_code = wait_exit(pid, drain)

server.shutdown()
bytes_out = bytes(out)
text = bytes_out.decode("utf-8", errors="replace")
with open(CAPTURE, "wb") as f:
    f.write(bytes_out)
print("captured bytes:", len(out))
print("requests:", count)

# 请求数：35 轮 noop + 3 文本 + 2 次 write 权限阶段 + /compact 等，合计应 ≥ 40
expect(count >= 40, "请求数 ≥ 40（实际 %d）" % count)
# The mock classifier returns general: start with Flash and retain it until /model.
try:
    with open(LOG) as f:
        models = [line.split("\t")[1].strip() for line in f if "\t" in line]
    expect(len(models) >= 37, "模型日志行数 ≥ 37（实际 %d）" % len(models))
    expect(bool(models) and models[0] == "deepseek-v4-flash", "general classification selects Flash")
    expect(bool(models) and all(m == models[0] for m in models[:37]), "first 37 requests retain the initial model")
except FileNotFoundError:
    expect(False, "mock-requests.log 存在")

# 无整屏清空序列（Ink 动态帧越界的经典回归）
expect("\x1b[2J\x1b[3J\x1b[H" not in text, "无整屏清空序列")
# 退出码 0（/quit 正常退出）
expect(exit_code == 0, "退出码 0（实际 %d）" % exit_code)

print("failed:", failed)
if failed:
    raise SystemExit(1)
