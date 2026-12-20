#!/usr/bin/env python3
"""PTY 回归驱动 + 本地 mock LLM — 后台 Explore agent（background_agent）端到端（自包含）。

场景（§26.8 PTY e2e）：
  1. 启动 CLI（env 指向本地 mock，scratch 目录隔离，不碰真实配置）
  2. 提交任务 → mock 第一轮返回 background_agent 工具调用（goal=bg-probe）
  3. 后台子任务独立发起 LLM 请求（mock 按消息内容识别子任务并返回调研结论）
  4. 主循环收到调研结论和进展提示词，先输出一句进展，再调用工具继续工作
  5. 断言：进展先于最终答复可见、✓ bg 完成瞬态通知、无整屏清空序列、退出码 0

维护约定（README）：macOS / Linux 运行（pty.fork，Windows 不支持），
runner 自动纳入 drive_*.py；单跑：python3 packages/cli/e2e/drive_bg.py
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

from pty_fixture import prepare_fixture, configure_child, register_cleanup, record_request, clean_text, wait_for, wait_exit, fixture_messages, response_json, response_sse, write_fixture_sse

PORT = 0  # Let the OS reserve an available local port.
SCRATCH = os.environ.get("SHENLAN_E2E_SCRATCH", "/private/tmp/shenlan-pty-check")
WORK = SCRATCH + "/work-bg"
HOME = SCRATCH + "/home-bg"
CAPTURE = SCRATCH + "/typescript-bg"
PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent.parent
CLI = str(PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js")

os.makedirs(WORK, exist_ok=True)
os.makedirs(HOME, exist_ok=True)

prepare_fixture(HOME, WORK)
(pathlib.Path(WORK) / "plan.md").write_text("# Fixture plan\n", encoding="utf-8")

count = 0
lock = threading.Lock()

FINDING = "后台调研结论：Tavily 按月计费，基础版 ¥0 起"
PROGRESS = "免费档确认了，这下计划里的成本可以写实了，我先补上这条。"
FINAL_REPLY = "已结合后台调研结论作答。"
PROGRESS_CALL = "read_plan"
release_progress = threading.Event()
# 注入链路观测：主循环第 2 轮请求里应带上「[background task …]」注入（上下文变更，非终端渲染）
saw_injection = False
saw_progress_prompt = False


def bg_tool_delta():
    return {
        "choices": [{
            "delta": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "index": 0,
                    "id": "bg_call_1",
                    "type": "function",
                    "function": {
                        "name": "background_agent",
                        "arguments": json.dumps(
                            {"goal": "bg-probe", "task": "调研 Tavily 定价并给出结论"}
                        ),
                    },
                }],
            }
        }]
    }


def text_delta(content):
    return {"choices": [{"delta": {"content": content}}]}


class Handler(http.server.BaseHTTPRequestHandler):
    """按请求上下文区分子任务、调研交接和最终答复。"""

    def stream_progress(self):
        def send_event(event, data):
            self.wfile.write(("event: " + event + "\ndata: " + data + "\n\n").encode())
            self.wfile.flush()

        send_event(*response_sse(PROGRESS)[0])
        if not release_progress.wait(12):
            return
        tool = {
            "id": PROGRESS_CALL,
            "function": {
                "name": "read",
                "arguments": json.dumps({"file_path": "plan.md"}),
            },
        }
        for event, data in response_sse(tool=tool, usage={"input_tokens": 100, "output_tokens": 10}):
            if event == "response.completed":
                completed = json.loads(data)
                completed["response"]["output"][:0] = response_json(PROGRESS)["output"]
                data = json.dumps(completed)
            send_event(event, data)

    def do_POST(self):
        global count
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        record_request(SCRATCH + "/bg-payloads.jsonl", body)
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
        with lock:
            count += 1
        messages = fixture_messages(parsed)
        joined = json.dumps(messages, ensure_ascii=False)

        global saw_injection, saw_progress_prompt
        if "Complete this subtask independently" in joined:
            content = FINDING
        elif any(message.get("tool_call_id") == PROGRESS_CALL for message in messages):
            content = FINAL_REPLY
        elif "[background task" in joined:
            saw_injection = FINDING in joined and "bg-probe" in joined
            system_prompt = next((message.get("content", "") for message in messages if message.get("role") == "system"), "")
            saw_progress_prompt = system_prompt.count("## Progress Updates") == 1
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.stream_progress()
            return
        elif any(message.get("role") == "tool" for message in messages):
            content = "后台任务进行中。"
        else:
            content = None  # 工具调用轮

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        delta = text_delta(content) if content else bg_tool_delta()
        write_fixture_sse(self.wfile, delta, usage={"input_tokens": 100, "output_tokens": 10})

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


drain(5.0)  # 启动 + 渲染
send("派一个后台任务调研 Tavily 定价")
approved = wait_for(lambda: "要执行这个外部工具吗？" in clean_text(out), drain)
if approved:
    os.write(fd, b"y")
completed = wait_for(lambda: "✓ bg: bg-probe done" in clean_text(out), drain, 20)
# Background results are consumed before a later model request. The immediate
# foreground continuation may race the subtask; request another turn after done.
if completed and not wait_for(lambda: saw_injection, drain, timeout=1):
    wait_for(lambda: "后台任务进行中。" in clean_text(out), drain)
    send("请结合后台任务结论作答")
progress_before_tool = wait_for(lambda: PROGRESS in clean_text(out), drain)
progress_before_tool = progress_before_tool and FINAL_REPLY not in clean_text(out)
release_progress.set()
wait_for(lambda: FINAL_REPLY in clean_text(out), drain)

send("/quit")
exit_code = wait_exit(pid, drain)

server.shutdown()
bytes_out = bytes(out)
text = bytes_out.decode("utf-8", errors="replace")
with open(CAPTURE, "wb") as f:
    f.write(bytes_out)
print("captured bytes:", len(out))
print("requests:", count)

failed = []


def expect(cond, label):
    if cond:
        print("PASS:", label)
    else:
        print("FAIL:", label)
        failed.append(label)


# 至少 3 个请求：主循环派发轮 + 子任务轮 + 注入后的最终答复轮
expect(approved, "后台工具经过显式权限确认")
expect(count >= 3, "请求数 ≥ 3（实际 %d）" % count)
# 注入链路闭环：子任务调研结论注入主循环并被最终答复引用
expect(saw_injection, "后台调研结论已注入主循环（LLM 上下文含 [background task]）")
expect(saw_progress_prompt, "收到后台结果的模型请求包含一份进展提示词")
expect(progress_before_tool, "自然语言进展在下一次工具调用和最终答复之前显示")
expect(FINAL_REPLY in text, "注入后的最终答复已渲染")
# 完成瞬态通知（SET_NOTICE，渲染在输入框上方）
expect("✓ bg: bg-probe done" in text, "后台任务完成瞬态通知")
# 无整屏清空序列（动态区帧高回归的经典断言）
expect("\x1b[2J\x1b[3J\x1b[H" not in text, "无整屏清空序列")
# 退出码 0（/quit 正常退出）
expect(exit_code == 0, "退出码 0（实际 %d）" % exit_code)

if failed:
    print("\n%d assertion(s) failed" % len(failed))
    raise SystemExit(1)
print("\nALL PASS")
