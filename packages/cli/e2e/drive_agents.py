#!/usr/bin/env python3
"""Exercise live input routing and Agents panel navigation in a narrow PTY."""
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import tempfile
import threading
import time

from pty_fixture import (
    clean_text,
    configure_child,
    prepare_fixture,
    record_request,
    register_cleanup,
    response_json,
    response_messages,
    wait_exit,
    wait_for,
    write_response_sse,
)


MAIN = "cursor1X2"
FOLLOWUPS = ["related first", "uncertain second", "related latest"]
CHILD = "independent research"
OVERFLOW = "overflow request"
SUMMARY = "Child findings for the main agent"
CONTINUATION_REPLY = "Automatic continuation received."
LATE = "Late manual task"
STOP_MAIN = "stop main turn"
CLEAR_MAIN = "clear main turn"
STOP_INPUT = "测试" * 28 + "\nmultiline body"
CLEAR_INPUT = "clear this pending input"
CLI = Path(__file__).resolve().parents[1] / "dist" / "index.js"


def users(messages):
    return [message["content"] for message in messages if message["role"] == "user"]


def main():
    root = Path(tempfile.mkdtemp(prefix="shenlan-agents-", dir=os.environ.get("SHENLAN_E2E_SCRATCH")))
    print("Agents PTY capture directory", root, flush=True)
    home, work = root / "home", root / "work"
    prepare_fixture(home, work, {"language": "en", "agent": {"maxBackground": 1}, "routing": {"policy": "manual"}})
    (work / "fixture.txt").write_text("Local fixture text.\n", encoding="utf-8")
    release_main, release_child = threading.Event(), threading.Event()
    main_started, child_started = threading.Event(), threading.Event()
    classification_gates = {
        value: threading.Event() for value in [*FOLLOWUPS[:2], CHILD, OVERFLOW, STOP_INPUT, CLEAR_INPUT]
    }
    main_gates = {value: threading.Event() for value in [STOP_MAIN, CLEAR_MAIN]}
    release_late, late_started = threading.Event(), threading.Event()
    lock = threading.Lock()
    classifications, main_requests, child_requests = [], [], []

    class Handler(http.server.BaseHTTPRequestHandler):
        def reply(self, content):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(response_json(content)).encode())

        def stream(self, *, content=None, tool=None):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            write_response_sse(self.wfile, content, tool=tool, usage={"input_tokens": 20, "output_tokens": 5})

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            record_request(root / "requests.jsonl", raw)
            request = json.loads(raw)
            messages = response_messages(request)
            if "task relevance classifier" in messages[0]["content"]:
                value = json.loads(messages[-1]["content"])["untrusted_data"]["input"]
                with lock:
                    classifications.append(value)
                gate = classification_gates.get(value)
                if gate is not None and not gate.wait(10):
                    return
                verdicts = {CHILD: "unrelated", OVERFLOW: "unrelated", FOLLOWUPS[1]: "uncertain"}
                try:
                    self.reply(verdicts.get(value, "related"))
                except (BrokenPipeError, ConnectionResetError):
                    pass  # Stop and clear abort an outstanding classifier request.
                return
            if not request.get("stream"):
                self.reply("general")
                return

            inputs = users(messages)
            if inputs and inputs[0].startswith("Complete this subtask independently"):
                with lock:
                    child_requests.append(inputs[0])
                if CHILD in inputs[0]:
                    child_started.set()
                    if release_child.wait(20):
                        self.stream(content=SUMMARY)
                elif LATE in inputs[0]:
                    late_started.set()
                    if release_late.wait(20):
                        try:
                            self.stream(content="Late manual result")
                        except BrokenPipeError:
                            pass  # /clear cancels the request before the mock finishes.
                else:
                    self.stream(content="Manual task result")
                return

            with lock:
                main_requests.append(messages)
            if inputs == [MAIN] and not any(message["role"] == "tool" for message in messages):
                main_started.set()
                if release_main.wait(20):
                    self.stream(tool={
                        "index": 0, "id": "read-fixture", "type": "function",
                        "function": {"name": "read", "arguments": json.dumps({"file_path": "fixture.txt"})},
                    })
            elif inputs[-1] in main_gates:
                main_gates[inputs[-1]].wait(20)
            elif any(isinstance(item, str) and SUMMARY in item for item in inputs):
                self.stream(content=CONTINUATION_REPLY)
            elif inputs[-1] == OVERFLOW:
                self.stream(content="Fallback request received.")
            else:
                self.stream(content="Followups received.")

        def log_message(self, *_args):
            pass

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        pid, fd = pty.fork()
        if pid == 0:
            configure_child(home, work, server.server_port, rows=16, columns=50)
            os.environ.pop("NO_COLOR", None)
            os.environ["FORCE_COLOR"] = "1"
            node = shutil.which("node")
            os.execv(node, [node, str(CLI)])

        output = bytearray()
        register_cleanup(lambda: (pid, fd, output), root / "terminal-output")

        def drain(duration):
            deadline = time.monotonic() + duration
            while time.monotonic() < deadline:
                readable, _, _ = select.select([fd], [], [], max(0, deadline - time.monotonic()))
                if readable:
                    try:
                        chunk = os.read(fd, 65536)
                    except OSError:
                        return False
                    if not chunk:
                        return False
                    output.extend(chunk)
            return True

        def send(data):
            os.write(fd, data)
            drain(0.15)

        def submit(value):
            send(value.encode())
            send(b"\r")

        def expect(label, predicate):
            assert wait_for(predicate, drain, timeout=8), label
            print("PASS:", label, flush=True)

        def shown(text, start=0):
            return text in clean_text(output[start:])

        def raw_frame():
            # Ink brackets each synchronized redraw. Ignore an incomplete redraw.
            complete = output.rsplit(b"\x1b[?2026l", 2)
            if len(complete) < 2:
                return b""
            return complete[-2].rsplit(b"\x1b[?2026h", 1)[-1]

        def frame():
            return clean_text(raw_frame())

        def footer_has_color(label, foreground):
            footer = next((line for line in reversed(raw_frame().splitlines()) if clean_text(line).strip()), b"")
            return f"\x1b[{foreground}m{label}\x1b[39m".encode() in footer

        def status_line():
            labels = ("← for agents", "← 查看 Agents", "← Agents")
            return next(
                (line.strip() for line in frame().splitlines() if line.strip().startswith(labels)),
                "",
            )

        def delivered_once():
            sessions = list((home / ".local/share/shenlan/sessions").glob("*.jsonl"))
            if len(sessions) != 1:
                return False
            checkpoint = [json.loads(line) for line in sessions[0].read_text(encoding="utf-8").splitlines()]
            transcript = clean_text(output).splitlines()
            transcript_users = [
                transcript[index + 1].strip()[2:]
                for index, line in enumerate(transcript[:-1])
                if "━━ #" in line and transcript[index + 1].strip().startswith("❯ ")
            ]
            return (
                any(msg["role"] == "assistant" and msg["content"] == CONTINUATION_REPLY for msg in checkpoint)
                and [item for item in users(checkpoint) if item in FOLLOWUPS] == FOLLOWUPS
                and all(transcript_users.count(value) == 1 for value in FOLLOWUPS)
            )

        try:
            expect("CLI starts", lambda: shown("❯"))
            expect("empty input shows the English Agents shortcut first", lambda: status_line().startswith("← for agents"))
            expect("empty input shows the Agents shortcut and green Auto",
                   lambda: bool(status_line()) and footer_has_color("AUTO", 32))
            send(b"\x1b[Z")
            expect("Shift+Tab enters yellow Plan",
                   lambda: bool(status_line()) and footer_has_color("PLAN", 33))
            send(b"draft")
            expect("typing hides the Agents shortcut and keeps Plan yellow",
                   lambda: "draft" in frame() and not status_line() and footer_has_color("PLAN", 33))
            for _ in "draft":
                send(b"\x7f")
            expect("clearing the draft restores the Agents shortcut first and keeps Plan yellow",
                   lambda: "❯ █" in frame() and status_line().startswith("← for agents")
                   and footer_has_color("PLAN", 33))
            send(b"\x1b[Z")
            expect("Shift+Tab enters red Bypass",
                   lambda: bool(status_line()) and footer_has_color("BYPASS", 31))
            send(b"\x1b[Z")
            expect("Shift+Tab cycles back to green Auto",
                   lambda: bool(status_line()) and footer_has_color("AUTO", 32))
            start = len(output)
            send(b"\x1b[D")
            expect("empty Left opens Agents", lambda: shown("No agent tasks yet.", start))
            start = len(output)
            send(b"\x1b")
            expect("Escape restores the input", lambda: shown("❯", start))

            send(b"cursor12")
            send(b"\x1b[D")
            send(b"X")
            send(b"\r")
            expect("Left moves the cursor in a nonempty input", main_started.is_set)

            start = len(output)
            submit(FOLLOWUPS[0])
            expect("the classifier is holding the first followup", lambda: classifications == FOLLOWUPS[:1])
            expect("Enter echoes the followup while both requests are held",
                   lambda: shown("Pending · " + FOLLOWUPS[0], start))
            assert not classification_gates[FOLLOWUPS[0]].is_set() and not release_main.is_set()
            assert [users(messages) for messages in main_requests] == [[MAIN]]
            classification_gates[FOLLOWUPS[0]].set()

            submit(FOLLOWUPS[1])
            expect("the ready and unclassified followups share the same preview",
                   lambda: classifications == FOLLOWUPS[:2]
                   and all("Pending · " + value in frame() for value in FOLLOWUPS[:2]))
            classification_gates[FOLLOWUPS[1]].set()
            submit(CHILD)
            expect("independent input is pending before auto assignment", lambda: "Pending · " + CHILD in frame())
            classification_gates[CHILD].set()
            expect("background status replaces the pending preview",
                   lambda: child_started.is_set() and "bg: " + CHILD in frame() and "Pending · " + CHILD not in frame())
            submit(FOLLOWUPS[-1])
            submit(OVERFLOW)
            expect("the overflow request is pending after the latest followup is classified",
                   lambda: classifications == [*FOLLOWUPS[:2], CHILD, FOLLOWUPS[-1], OVERFLOW]
                   and "Pending · " + OVERFLOW in frame())
            classification_gates[OVERFLOW].set()
            expect("capacity fallback replaces Pending with Queued",
                   lambda: "Queued · " + OVERFLOW[:12] in frame() and "Pending · " + OVERFLOW[:12] not in frame())
            expect("the shared preview fits three rows and includes the latest followup",
                   lambda: "Pending · " + FOLLOWUPS[-1] in frame()
                   and frame().count("Pending · ") == 2 and frame().count("Queued · ") == 1)

            start = len(output)
            send(b"\x1b[D")
            expect("panel shows the running auto task and hides previews",
                   lambda: shown("Running · Auto · " + CHILD, start) and " · " + FOLLOWUPS[-1] not in frame())
            release_main.set()
            expect("followups reach the next model call in order",
                   lambda: len(main_requests) >= 2 and users(main_requests[1]) == [MAIN, *FOLLOWUPS])
            request = main_requests[1]
            first_followup = next(index for index, message in enumerate(request) if message["content"] == FOLLOWUPS[0])
            assert request[first_followup - 1]["role"] == "tool", "Tool response must precede followups"
            expect("main turn finishes", lambda: shown("Followups received."))

            send(b"\x1b")
            expect("at capacity the original request goes through the ordinary queue",
                   lambda: shown("Fallback request received.") and "Pending · " not in frame() and "Queued · " not in frame())
            release_child.set()
            expect("late child result resumes the main agent without more typing",
                   lambda: shown(CONTINUATION_REPLY))
            continuation = users(main_requests[-1])
            results = [item for item in continuation if isinstance(item, str) and "[background task" in item]
            assert len(results) == 1 and CHILD in results[0] and SUMMARY in results[0], results
            assert [item for item in continuation if item in FOLLOWUPS] == FOLLOWUPS, continuation
            assert len(child_requests) == 1, child_requests
            expect("each followup enters persisted history and the transcript once", delivered_once)

            start = len(output)
            submit("/agents")
            expect("bare /agents opens the panel with status and summary",
                   lambda: shown("Completed · Auto · " + CHILD, start) and shown(SUMMARY, start))
            send(b"\x1b")

            send(b"\x1b[200~/agents 1. First manual task\n2. Second manual task\x1b[201~")
            send(b"\r")
            expect("/agents with subtasks sends both tasks", lambda: len(child_requests) == 3)
            expect("manual results are shown", lambda: shown("2/2 sub-tasks completed"))
            start = len(output)
            send(b"\x1b[D")
            expect("panel includes /agents tasks", lambda: shown("Completed · /agents", start))
            send(b"\x1b")

            send(b"\x1b[200~/agents 1. Late manual task\n2. Other manual task\x1b[201~")
            send(b"\r")
            expect("a manual task is still running", late_started.is_set)
            start = len(output)
            submit("/clear")
            release_late.set()
            send(b"\x1b[D")
            expect("clear discards task history", lambda: shown("No agent tasks yet.", start))
            send(b"\x1b")
            assert not shown("sub-tasks completed", start), "Stale aggregate was printed after /clear"

            submit("/config set language zh-CN --global")
            expect("language switch localizes the empty-input Agents shortcut first",
                   lambda: status_line().startswith("← 查看 Agents"))
            submit(STOP_MAIN)
            expect("main request is held for stop", lambda: users(main_requests[-1])[-1] == STOP_MAIN)
            send(b"\x1b[200~" + STOP_INPUT.encode() + b"\x1b[201~")
            send(b"\r")
            expect("the Chinese pending label truncates multiline CJK input",
                   lambda: STOP_INPUT in classifications and "multiline body" not in frame()
                   and re.search(r"待处理 · (?:测试)+测?…", frame()))
            submit("/stop")
            expect("stop transfers the followup to the compact paused queue status",
                   lambda: "待处理 · " not in frame() and status_line().startswith("← Agents")
                   and "待发1暂停" in status_line())
            classification_gates[STOP_INPUT].set()
            submit("/queue clear")
            expect("queue clear removes the stopped followup",
                   lambda: "已清除待发消息。" in frame() and "待发送 · " not in frame())

            submit(CLEAR_MAIN)
            expect("main request is held for clear", lambda: users(main_requests[-1])[-1] == CLEAR_MAIN)
            submit(CLEAR_INPUT)
            pending_preview = "待处理 · " + CLEAR_INPUT[:12]
            expect("the followup is still pending before clear",
                   lambda: CLEAR_INPUT in classifications and pending_preview in frame())
            start = len(output)
            submit("/clear")
            classification_gates[CLEAR_INPUT].set()
            expect("context clear removes the pending followup",
                   lambda: shown("❯ █", start) and pending_preview not in frame())
            assert all(CLEAR_INPUT not in users(messages) and STOP_INPUT not in users(messages) for messages in main_requests)
            submit("/quit")
            assert wait_exit(pid, drain) == 0, "CLI did not exit cleanly"
            assert b"\x1b[2J" not in output and b"\x1b[3J" not in output, "Terminal scrollback was cleared"
            print("PASS: clean exit and native scrollback preserved", flush=True)
        finally:
            for gate in [*classification_gates.values(), *main_gates.values()]:
                gate.set()
            release_main.set()
            release_child.set()
            release_late.set()
            server.shutdown()


if __name__ == "__main__":
    main()
