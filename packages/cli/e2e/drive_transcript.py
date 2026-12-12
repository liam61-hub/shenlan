#!/usr/bin/env python3
"""Validate live Markdown, scrollback, and session replay in the CLI's PTY."""
import fcntl
import http.server
import json
import os
import pathlib
import pty
import re
import select
import shutil
import struct
import tempfile
import termios
import threading

from pty_fixture import (
    clean_text, configure_child, prepare_fixture, register_cleanup,
    response_json, response_messages, wait_exit, wait_for,
)

HERE = pathlib.Path(__file__).resolve().parent
CLI = HERE.parent / "dist" / "index.js"
SAMPLE = json.loads((HERE / "transcript-sample.json").read_text(encoding="utf-8"))
SOURCE = "".join(SAMPLE)
STOPPED = "Interrupt this preview"
PARTIAL = "~~~ts\n" + "const waiting = 1;\n" * 28 + "const interruptedTail = 'held';"
NODE = shutil.which("node")
SYNC_FRAME = "\x1b[?2026h"
SYNC_FRAME_END = "\x1b[?2026l"

# Ink writes Static and the dynamic frame separately. Capture those write
# boundaries and the PTY dimensions alongside the actual terminal bytes.
PRELOAD = """
import { appendFileSync } from 'node:fs';
const stdout = process.stdout;
const write = stdout.write;
stdout.write = function (chunk, ...args) {
  appendFileSync(process.env.SHENLAN_TRANSCRIPT_TRACE, JSON.stringify({
    columns: stdout.columns, rows: stdout.rows, text: chunk.toString(),
  }) + '\\n');
  return write.call(this, chunk, ...args);
};
"""


class Fixture:
    def __init__(self, root):
        self.root = root
        self.gates = {index: threading.Event() for index in (0, 6, 9, 11)}
        self.stop_gate = threading.Event()
        self.request_count = 0
        self.work = root / "work"
        self.home = root / "home"
        prepare_fixture(self.home, self.work, {"language": "en"})
        (self.root / "trace.mjs").write_text(PRELOAD, encoding="utf-8")
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def event(self, kind, value):
                value["type"] = kind
                self.wfile.write(f"event: {kind}\ndata: {json.dumps(value, ensure_ascii=False)}\n\n".encode())
                self.wfile.flush()

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                messages = response_messages(request)
                if not request.get("stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(response_json("related")).encode())
                    return
                fixture.request_count += 1
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                try:
                    if any(message["content"] == STOPPED for message in messages):
                        self.event("response.output_text.delta", {"delta": PARTIAL})
                        fixture.stop_gate.wait(10)
                        return
                    for index, chunk in enumerate(SAMPLE):
                        self.event("response.output_text.delta", {"delta": chunk})
                        if index in fixture.gates and not fixture.gates[index].wait(10):
                            return
                    self.event("response.completed", {"response": response_json(SOURCE)})
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def log_message(self, *_args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        for gate in self.gates.values():
            gate.set()
        self.stop_gate.set()
        self.server.shutdown()
        self.server.server_close()


class Terminal:
    def __init__(self, fixture, columns, rows, light, session=None):
        label = "resume" if session else "live"
        self.trace = fixture.root / f"{label}.jsonl"
        self.output = bytearray()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            configure_child(fixture.home, fixture.work, fixture.server.server_port, rows, columns)
            os.environ["FORCE_COLOR"] = "1"
            os.environ["SHENLAN_TRANSCRIPT_TRACE"] = str(self.trace)
            args = ["--resume", session] if session else []
            os.execv(NODE, [NODE, "--import", str(fixture.root / "trace.mjs"), str(CLI), *args])
        register_cleanup(lambda: (self.pid, self.fd, self.output), fixture.root / f"{label}.pty")
        self.expect("terminal background probe", lambda: b"\x1b]11;?\x07" in self.output)
        rgb = "ffff/ffff/ffff" if light else "1010/1010/1010"
        os.write(self.fd, f"\x1b]11;rgb:{rgb}\x07".encode())
        self.expect("input ready", lambda: "❯" in clean_text(self.output))

    def records(self):
        lines = self.trace.read_text(encoding="utf-8").split("\n")
        return [json.loads(line) for line in lines[:-1]]

    def drain(self, seconds):
        if not select.select([self.fd], [], [], seconds)[0]:
            return True
        try:
            data = os.read(self.fd, 65536)
        except OSError:
            return False
        self.output.extend(data)
        return bool(data)

    def expect(self, label, test):
        assert wait_for(test, self.drain, timeout=8), label
        print("PASS", label, flush=True)

    def submit(self, text):
        suffix = text.rsplit(" ", 1)[-1]
        os.write(self.fd, b"\x1b[200~" + text.encode() + b"\x1b[201~")
        self.expect("draft receives the paste", lambda: suffix in self.preview())
        before_submit = len(self.output)
        os.write(self.fd, b"\r")
        return before_submit

    def resize(self, columns, rows):
        before = len(self.frames())
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        self.expect(f"dynamic redraw at {columns}×{rows}", lambda: any(
            frame["rows"] == rows and frame["columns"] == columns for frame in self.frames()[before:]
        ))

    def frames(self):
        return [frame for frame in self.synchronized_frames() if "❯" in frame["text"]]

    def preview(self):
        frames = self.frames()
        return plain(frames[-1]["text"]) if frames else ""

    def static(self):
        return "".join(
            record["text"] for record in self.records()
            if "❯" not in record["text"] or "━━ #" in record["text"]
        )

    def synchronized_frames(self):
        frames = []
        current = None
        for record in self.records():
            text = record["text"]
            while text:
                if current is None:
                    start = text.find(SYNC_FRAME)
                    if start < 0:
                        break
                    text = text[start + len(SYNC_FRAME):]
                    current = {"columns": record["columns"], "rows": record["rows"], "text": ""}

                end = text.find(SYNC_FRAME_END)
                if end < 0:
                    current["text"] += text
                    break
                current["text"] += text[:end]
                frames.append(current)
                current = None
                text = text[end + len(SYNC_FRAME_END):]
        return frames

    def exit(self):
        self.submit("/exit")
        assert wait_exit(self.pid, self.drain) == 0, "CLI should exit cleanly"
        while self.drain(0.05):
            if re.search(rb"--resume [a-f0-9-]{36}", self.output):
                break
        session = re.search(rb"--resume ([a-f0-9-]{36})", self.output)
        assert session, "CLI should provide a resume ID"
        return session[1].decode()

    def check_frames(self):
        frames = self.frames()
        oversized = [
            (frame["columns"], frame["rows"], frame["text"].count("\n"), plain(frame["text"])[:240])
            for frame in frames if frame["text"].count("\n") >= frame["rows"]
        ]
        assert frames and not oversized, f"Ink dynamic frame must stay below PTY rows: {oversized!r}"
        assert not re.search(rb"\x1b\[(?:[23]J|\?1049h)", self.output), "PTY screen/scrollback cleared"
        print("PASS frame height and native scrollback", flush=True)


def plain(text):
    return clean_text(text.encode()).replace("\r", "")


def assistant_sample(terminal):
    content = plain(terminal.static())
    start = content.index("Paragraph starts")
    end = content.index("Final line without newline") + len("Final line without newline")
    return content[start:end]


def verify(columns, rows, light, directory):
    fixture = Fixture(directory)
    try:
        terminal = Terminal(fixture, columns, rows, light)
        user_message_start = terminal.submit("Render the transcript fixture " + ("中文👩🏽‍💻" * 30) + " end-of-user-message")
        terminal.expect("user content after 120 characters survives submission",
                        lambda: "end-of-user-message" in clean_text(terminal.output[user_message_start:]))
        terminal.expect("paragraph before newline", lambda: "Paragraph starts" in terminal.preview())
        fixture.gates[0].set()
        terminal.expect("table row before table closes", lambda: "pipe|label" in terminal.preview())
        assert "pipe|label" not in plain(terminal.static()), "Unfinished table is still dynamic"
        fixture.gates[6].set()
        terminal.expect("code before closing fence", lambda: "transcriptMarker" in terminal.preview())
        assert "transcriptMarker" not in plain(terminal.static()), "Unfinished fence is still dynamic"
        terminal.resize(100 if columns == 50 else 50, 30 if rows == 16 else 16)
        terminal.resize(columns, rows)
        fixture.gates[9].set()
        terminal.expect("final line visible before completion", lambda: "Final line without newline" in terminal.preview())
        fixture.gates[11].set()
        terminal.expect("final line enters static history", lambda: "Final line without newline" in plain(terminal.static()))
        raw = terminal.static()
        assert f"\x1b[{34 if light else 36}m\x1b[1mField notes" in raw, "Heading color must match the terminal"
        for marker in ("Paragraph starts", "pipe|label", "transcriptMarker", "Final line without newline"):
            assert plain(raw).count(marker) == 1, f"{marker!r} entered scrollback more than once"
        live_sample = assistant_sample(terminal)

        terminal.submit(STOPPED)
        terminal.expect("tall open code shows the latest line", lambda: "interruptedTail" in terminal.preview())
        if rows == 30:
            terminal.resize(50, 16)
            terminal.resize(columns, rows)
        if light:
            terminal.submit("/stop")
        else:
            os.write(terminal.fd, b"\x1b")
        terminal.expect("interrupted code enters static history", lambda: "interruptedTail" in plain(terminal.static()))
        assert plain(terminal.static()).count("interruptedTail") == 1, "Interrupted tail was duplicated"
        session = terminal.exit()
        terminal.check_frames()

        files = list(fixture.home.rglob(f"{session}.jsonl"))
        assert len(files) == 1, "Original session file was not saved"
        messages = [json.loads(line) for line in files[0].read_text(encoding="utf-8").splitlines()]
        assert [message["content"] for message in messages if message.get("role") == "assistant"] == [SOURCE, PARTIAL]
        request_count = fixture.request_count
        resumed = Terminal(fixture, columns, rows, light, session)
        assert assistant_sample(resumed) == live_sample, "Restored Markdown layout differs from live history"
        assert "interruptedTail" in plain(resumed.static()), "Restored session lost interrupted code"
        assert fixture.request_count == request_count, "Rendering history sent a provider request"
        resumed.exit()
        resumed.check_frames()
        print(f"PASS transcript at {columns}×{rows} ({'light' if light else 'dark'})", flush=True)
    finally:
        fixture.close()


if __name__ == "__main__":
    scratch = pathlib.Path(os.environ.get("SHENLAN_E2E_SCRATCH", tempfile.gettempdir()))
    scratch.mkdir(parents=True, exist_ok=True)
    for width, height in ((50, 16), (100, 30)):
        for light_background in (False, True):
            case = pathlib.Path(tempfile.mkdtemp(prefix="transcript-", dir=scratch))
            print("Capture:", case, flush=True)
            verify(width, height, light_background, case)
