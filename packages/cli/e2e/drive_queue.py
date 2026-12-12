#!/usr/bin/env python3
"""Exercise the interactive queue through a real 60×20 PTY and a gated local SSE server."""

import errno
import fcntl
import http.server
import json
import os
import pathlib
import pty
import re
import select
import shutil
import socket
import struct
import subprocess
import tempfile
import termios
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass

from terminal_text import plain_terminal_text
from pty_fixture import response_json, response_messages, write_response_sse

CLI = pathlib.Path(__file__).resolve().parents[1] / "dist" / "index.js"
TIMEOUT = 10
FIRST = "queue first"
SECOND = "queue second"
THIRD = "queue third"
CANCEL = "cancel this turn"
AFTER_CANCEL = "send after resume"
RECOVERY = "recovery turn"
STOP = "stop this turn"
UNSENT = "leave this unsent"
AFTER_RESTART = "after restart"
FILE_NAME = "queue-proof.txt"
TOOL_ID = "queue_write"
FILE_CONTENT = "permission approved"
FIRST_REPLY = "First stream opened and finished."
SECOND_REPLY = "Second stream opened and finished."


def check(condition, message):
    if not condition:
        raise AssertionError(message)
    print("PASS " + message, flush=True)


def session_messages(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def user_messages(messages):
    return [message["content"] for message in messages if message["role"] == "user"]


def has_reply(messages, text):
    return any(message["role"] == "assistant" and message["content"] == text for message in messages)


def has_write_result(messages):
    return any(
        message["role"] == "tool" and message["tool_call_id"] == TOOL_ID and FILE_NAME in message["content"]
        for message in messages
    )


@dataclass
class Stream:
    release: threading.Event
    disconnected: threading.Event

    @classmethod
    def held(cls):
        return cls(threading.Event(), threading.Event())


@dataclass
class Request:
    user: str
    messages: list[dict]
    checkpoint: list[dict]


class Model:
    def __init__(self, sessions):
        self.sessions = sessions
        self.requests = []
        self.lock = threading.Lock()
        self.streams = {name: Stream.held() for name in (FIRST, SECOND, CANCEL, STOP)}

    def observed(self):
        with self.lock:
            return list(self.requests)

    def record(self, user, messages):
        files = list(self.sessions.glob("*.jsonl"))
        checkpoint = session_messages(files[0]) if len(files) == 1 else []
        with self.lock:
            self.requests.append(Request(user, messages, checkpoint))


class Handler(http.server.BaseHTTPRequestHandler):
    def event(self, event_type, data):
        self.wfile.write(("event: " + event_type + "\ndata: " + json.dumps(data) + "\n\n").encode())
        self.wfile.flush()

    def wait_for_release(self, stream):
        deadline = time.monotonic() + 3 * TIMEOUT
        while not stream.release.wait(0.05):
            if time.monotonic() >= deadline:
                raise TimeoutError("held SSE response was never released")
            ready, _, _ = select.select([self.connection], [], [], 0)
            if ready and not self.connection.recv(1, socket.MSG_PEEK):
                stream.disconnected.set()
                return False
        return True

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        request = json.loads(body)
        messages = response_messages(request)
        auxiliary = {
            "task classifier": "general",
            "Shenlan Auto permission assessor": '{"verdict":"ask"}',
        }
        for marker, outcome in auxiliary.items():
            if any(marker in str(message.get("content", "")) for message in messages if message["role"] == "system"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(response_json(outcome)).encode())
                return

        user = user_messages(messages)[-1]
        self.server.model.record(user, messages)
        stream = self.server.model.streams.get(user)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        try:
            if user == SECOND and messages[-1]["role"] != "tool":
                write_response_sse(self.wfile, tool={
                    "id": TOOL_ID,
                    "function": {
                        "name": "write",
                        "arguments": json.dumps({"file_path": FILE_NAME, "content": FILE_CONTENT}),
                    },
                }, usage={"input_tokens": 20, "output_tokens": 5})
            elif stream:
                prefix = {
                    FIRST: "First stream opened",
                    SECOND: "Second stream opened",
                    CANCEL: "Esc stream opened",
                    STOP: "Stop stream opened",
                }[user]
                response_id = "resp_held"
                output_id = "msg_held"
                self.event("response.output_item.added", {"type": "response.output_item.added", "output_index": 0,
                    "item": {"id": output_id, "type": "message", "role": "assistant", "content": []}})
                self.event("response.output_text.delta", {"type": "response.output_text.delta", "delta": prefix})
                if not self.wait_for_release(stream):
                    return
                self.event("response.output_text.delta", {"type": "response.output_text.delta", "delta": " and finished."})
                self.event("response.completed", {"type": "response.completed", "response": {
                    "id": response_id, "status": "completed", "model": "fixture-model",
                    "output": [{"id": output_id, "type": "message", "role": "assistant", "content": [
                        {"type": "output_text", "text": prefix + " and finished."},
                    ]}],
                    "usage": {"input_tokens": 20, "output_tokens": 5},
                }})
            else:
                reply = {
                    THIRD: "Third finished.",
                    RECOVERY: "Recovery finished.",
                    AFTER_CANCEL: "Resumed queue finished.",
                    AFTER_RESTART: "Fresh input finished.",
                }.get(user, "Unexpected request.")
                write_response_sse(self.wfile, reply, usage={"input_tokens": 20, "output_tokens": 5})
        except (BrokenPipeError, ConnectionResetError):
            if stream:
                stream.disconnected.set()

    def log_message(self, *_args):
        pass


class Terminal:
    def __init__(self, node, work, home, port, args):
        self.master, slave = pty.openpty()
        self.raw = bytearray()
        self.closed = False
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 20, 60, 0, 0))
            self.process = subprocess.Popen(
                [node, str(CLI), *args],
                cwd=work,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                start_new_session=True,
                env={
                    "PATH": os.environ["PATH"],
                    "HOME": str(home),
                    "XDG_DATA_HOME": str(home / "data"),
                    "XDG_CONFIG_HOME": str(home / "config"),
                    "TERM": "xterm-256color",
                    "LANG": "en_US.UTF-8",
                    "SHENLAN_TERMINAL_BACKGROUND": "dark",
                    "SHENLAN_BASE_URL": f"http://127.0.0.1:{port}",
                    "SHENLAN_API_KEY": "test-key",
                },
            )
        except BaseException:
            os.close(self.master)
            raise
        finally:
            os.close(slave)

    def pump(self, timeout):
        ready, _, _ = select.select([self.master], [], [], timeout)
        if not ready:
            return
        try:
            data = os.read(self.master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:  # Linux PTY EOF
                raise
            data = b""
        self.raw.extend(data)
        self.closed = not data

    def visible(self, start=0):
        return plain_terminal_text(self.raw[start:])

    def until(self, condition, message):
        deadline = time.monotonic() + TIMEOUT
        while not condition():
            if self.closed or time.monotonic() >= deadline:
                raise AssertionError(message)
            self.pump(0.05)

    def wait_for(self, marker, start=0):
        self.until(lambda: marker in self.visible(start), f"terminal did not show {marker!r}")

    def pump_for(self, seconds):
        deadline = time.monotonic() + seconds
        while not self.closed and time.monotonic() < deadline:
            self.pump(0.05)

    def send(self, raw):
        os.write(self.master, raw)

    def submit(self, text, enters=b"\r"):
        start = len(self.raw)
        self.send(text.encode("utf-8"))
        # Wait for the input echo so the separately delivered Enter is a key event.
        self.wait_for(text + "█", start)
        start = len(self.raw)
        self.send(enters)
        return start

    def exit(self):
        self.submit("/exit")
        self.until(lambda: self.closed, "terminal did not close after /exit")
        check(self.process.wait(timeout=TIMEOUT) == 0, "clean /exit")
        check(
            not any(seq in self.raw for seq in (b"\x1b[2J", b"\x1b[3J")),
            "narrow PTY did not clear the screen or scrollback",
        )

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=TIMEOUT)
        os.close(self.master)


@contextmanager
def captured_terminal(capture, *args):
    terminal = Terminal(*args)
    try:
        terminal.wait_for("█")
        yield terminal
    finally:
        terminal.close()
        capture.write_bytes(terminal.raw)


def exercise_queue(terminal, model, work, sessions):
    terminal.submit(FIRST)
    terminal.wait_for("First stream opened")
    start = terminal.submit(SECOND, enters=b"\r\r")
    terminal.wait_for("待发送 1 条", start)
    terminal.wait_for(f"待发送 · {SECOND}", start)
    start = terminal.submit(THIRD, enters=b"\r\r")
    terminal.wait_for("待发送 2 条", start)
    terminal.wait_for(f"待发送 · {THIRD}", start)
    check(
        f"待发送 · {SECOND}" in terminal.visible(start),
        "queued message previews are visible before the first response finishes",
    )
    start = terminal.submit("/queue")
    terminal.wait_for(f"2. {THIRD}", start)
    listing = terminal.visible(start)
    check(0 <= listing.find(f"1. {SECOND}") < listing.find(f"2. {THIRD}"), "/queue shows both pending messages in FIFO order")
    check(
        [request.user for request in model.observed()] == [FIRST]
        and not model.streams[FIRST].disconnected.is_set(),
        "the first connection stays open while both pending messages wait",
    )

    start = terminal.submit("/skills")
    terminal.wait_for("已安装 Skills", start)
    model.streams[FIRST].release.set()
    terminal.wait_for(FIRST_REPLY, start)
    terminal.pump_for(0.3)
    check([request.user for request in model.observed()] == [FIRST], "an open management panel holds the pending turns")
    terminal.send(b"\x1b")
    terminal.wait_for("要创建这个文件吗？")
    check(
        [request.user for request in model.observed()] == [FIRST, SECOND],
        "permission modal blocks the third turn",
    )
    # Enter belongs to the permission modal, even if something was typed there.
    terminal.send(b"ignored modal input")
    terminal.send(b"\r")
    terminal.wait_for("Second stream opened")
    check(
        (work / FILE_NAME).read_text(encoding="utf-8") == FILE_CONTENT,
        "Enter approved the write and the tool continuation ran",
    )
    check(
        [request.user for request in model.observed()] == [FIRST, SECOND, SECOND],
        "approval does not release the pending message",
    )
    model.streams[SECOND].release.set()
    terminal.wait_for("Third finished.")
    first, second, continuation, third = model.observed()
    check(
        [user_messages(request.messages) for request in (first, second, continuation, third)]
        == [[FIRST], [FIRST, SECOND], [FIRST, SECOND], [FIRST, SECOND, THIRD]],
        "rapid Enter and queue draining send each user turn once and in order",
    )
    check(
        has_reply(second.messages, FIRST_REPLY) and has_reply(second.checkpoint, FIRST_REPLY)
        and has_reply(third.messages, SECOND_REPLY) and has_reply(third.checkpoint, SECOND_REPLY),
        "each next turn receives the complete previous answer after its checkpoint",
    )
    check(
        has_write_result(third.messages) and has_write_result(third.checkpoint),
        "the completed tool result is available to the next queued turn and in its checkpoint",
    )

    terminal.submit(CANCEL)
    terminal.wait_for("Esc stream opened")
    start = terminal.submit(AFTER_CANCEL)
    terminal.wait_for("待发送 1 条", start)
    start = len(terminal.raw)
    terminal.send(b"\x1b")
    terminal.wait_for("待发1暂停", start)
    terminal.wait_for(f"待发送 · {AFTER_CANCEL}", start)
    terminal.wait_for("已停止", start)
    stopped = re.search(r"已停止[^\n]*\n.*?❯\s*█", terminal.visible(start), re.S)
    check(
        stopped is not None and stopped.group().count("\n") <= 3,
        "the Esc stop notice stays next to the input",
    )
    terminal.until(model.streams[CANCEL].disconnected.is_set, "Esc did not close the active model connection")
    terminal.submit(RECOVERY)
    terminal.wait_for("Recovery finished.")
    check(
        [request.user for request in model.observed()][4:] == [CANCEL, RECOVERY],
        "Esc stops the live connection and lets a recovery message run ahead of the paused queue",
    )
    terminal.submit("/queue resume")
    terminal.wait_for("Resumed queue finished.")
    check(
        user_messages(model.observed()[-1].messages)[-2:] == [RECOVERY, AFTER_CANCEL],
        "/queue resume sends the preserved message after recovery",
    )

    terminal.submit(STOP)
    terminal.wait_for("Stop stream opened")
    exercise_preview_limits(terminal)
    start = terminal.submit(UNSENT)
    terminal.wait_for("待发送 1 条", start)
    start = terminal.submit("/stop")
    terminal.wait_for("待发1暂停", start)
    terminal.until(model.streams[STOP].disconnected.is_set, "/stop did not close the active model connection")
    terminal.exit()
    check("有 1 条消息未发送。" in terminal.visible(), "normal exit reports one unsent message")
    match = re.search(r"shenlan --resume ([0-9a-f-]{36})", terminal.visible())
    check(match is not None, "normal exit prints a resume command")
    session_id = match.group(1)
    check(
        UNSENT not in user_messages(session_messages(sessions / f"{session_id}.jsonl")),
        "unsent input never reaches the session file",
    )
    return session_id


def exercise_preview_limits(terminal):
    for number in range(1, 4):
        start = terminal.submit(f"preview {number}")
        terminal.wait_for(f"待发送 · preview {number}", start)

    body = "multiline body"
    pasted = f"{'测试' * 32}\n{body}"
    start = len(terminal.raw)
    terminal.send(b"\x1b[200~" + pasted.encode("utf-8") + b"\x1b[201~")
    terminal.wait_for(body + "█", start)
    start = len(terminal.raw)
    terminal.send(b"\r")
    terminal.wait_for("待发送 4 条", start)
    preview = terminal.visible(start)
    check(
        re.search(r"待发送 · (?:测试)+测?…", preview) is not None
        and body not in preview
        and all(f"待发送 · preview {number}" in preview for number in (2, 3))
        and "待发送 · preview 1" not in preview,
        "the three newest previews fit the terminal even with a long multiline CJK message",
    )

    start = terminal.submit("/queue clear")
    terminal.wait_for("已清除待发消息。", start)
    terminal.wait_for("❯ █", start)
    cleared = terminal.visible(start)
    check(
        "待发送 ·" not in cleared[cleared.index("已清除待发消息。"):],
        "clearing the queue removes the previews",
    )


def exercise_restart(terminal, model, session_id):
    terminal.wait_for(f"已恢复会话 {session_id}")
    start = terminal.submit("/queue")
    terminal.wait_for("队列为空", start)
    terminal.submit(AFTER_RESTART)
    terminal.wait_for("Fresh input finished.")
    check(
        [request.user for request in model.observed()]
        == [FIRST, SECOND, SECOND, THIRD, CANCEL, RECOVERY, AFTER_CANCEL, STOP, AFTER_RESTART]
        and user_messages(model.observed()[-1].messages)
        == [FIRST, SECOND, THIRD, CANCEL, RECOVERY, AFTER_CANCEL, STOP, AFTER_RESTART],
        "restart restores session history with an empty queue and never sends discarded input",
    )
    terminal.exit()


def main():
    node = shutil.which("node")
    if not node or not CLI.is_file():
        raise SystemExit("This driver requires Node.js and a built CLI (npm run build).")
    scratch = os.environ.get("SHENLAN_E2E_SCRATCH")
    root = pathlib.Path(tempfile.mkdtemp(prefix="shenlan-queue-", dir=scratch))
    print(f"Queue PTY capture directory {root}", flush=True)
    work = root / "work"
    home = root / "home"
    sessions = home / "data" / "shenlan" / "sessions"
    work.mkdir()
    config_dir = home / ".shenlan"
    config_dir.mkdir(parents=True)
    settings = {
        "language": "zh-CN",
        "balanceCheck": {"enabled": False},
        "updateCheck": {"enabled": False},
        "context": {"taskIsolation": {"enabled": False}},
    }
    (config_dir / "config.json").write_text(json.dumps(settings), encoding="utf-8")

    model = Model(sessions)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.model = model
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_port
        try:
            with captured_terminal(root / "typescript-queue", node, work, home, port, []) as terminal:
                session_id = exercise_queue(terminal, model, work, sessions)
            with captured_terminal(
                root / "typescript-queue-resume", node, work, home, port, ["--resume", session_id],
            ) as terminal:
                exercise_restart(terminal, model, session_id)
        finally:
            for stream in model.streams.values():
                stream.release.set()
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
