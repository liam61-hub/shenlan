#!/usr/bin/env python3
"""Verify that a real background installer resumes an idle CLI without new input."""
import http.server
import json
import os
import pathlib
import pty
import select
import shutil
import tempfile
import threading

from pty_fixture import (
    configure_child, prepare_fixture, record_request, register_cleanup,
    response_json, response_messages, wait_exit, wait_for, write_response_sse,
)
from terminal_text import plain_terminal_text


def tool_call(call_id, name, **args):
    return {"id": call_id, "function": {
        "name": name, "arguments": json.dumps(args),
    }}


def main():
    scratch = os.environ.get("SHENLAN_E2E_SCRATCH")
    root = pathlib.Path(tempfile.mkdtemp(prefix="shenlan-background-install-", dir=scratch))
    home, work = root / "home", root / "work"
    prepare_fixture(home, work, {
        "language": "en",
        "model": {"baseUrl": "", "apiKey": "", "model": "gpt-6.2-sol", "maxTokens": 8192},
    })
    (work / "installer.mjs").write_text("""
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const deadline = Date.now() + 20_000;
while (!existsSync('allow-install') && Date.now() < deadline) await delay(40);
if (!existsSync('allow-install')) process.exit(2);
writeFileSync('installed-version', '1.2.3');
""", encoding="utf-8")
    requests = root / "requests.jsonl"
    seen = {"wake": 0, "verified": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            record_request(requests, body)
            request = json.loads(body)
            if not request.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(response_json("general")).encode("utf-8"))
                return

            messages = response_messages(request)
            outputs = {msg["tool_call_id"]: msg["content"] for msg in messages if msg["role"] == "tool"}
            event = next((msg["content"] for msg in messages if "Runtime event for the existing request" in (msg.get("content") or "")), "")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if "1.2.3" in outputs.get("verify-version", ""):
                seen["verified"] += 1
                write_response_sse(self.wfile, "Fixture installation verified at version 1.2.3.")
            elif "completed (exit 0)" in event and "verify" in event:
                seen["wake"] += 1
                write_response_sse(self.wfile, tool=tool_call("verify-version", "read", file_path="installed-version"))
            elif "still running in the background" in outputs.get("install-fixture", ""):
                write_response_sse(self.wfile, "Fixture installation is running in the background.")
            else:
                write_response_sse(self.wfile, tool=tool_call(
                    "install-fixture", "shell", command="node installer.mjs", timeout=100, notify_on_completion=True,
                ))

        def log_message(self, *_args):
            pass

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        pid, fd = pty.fork()
        if pid == 0:
            cli = pathlib.Path(__file__).resolve().parents[1] / "dist" / "index.js"
            configure_child(home, work, server.server_address[1], rows=24, columns=100)
            node = shutil.which("node")
            os.execv(node, [node, str(cli)])

        capture = bytearray()
        register_cleanup(lambda: (pid, fd, capture), root / "typescript")

        def drain(timeout):
            if not select.select([fd], [], [], timeout)[0]:
                return True
            try:
                data = os.read(fd, 65536)
            except OSError:
                return False
            capture.extend(data)
            return bool(data)

        def wait_text(text):
            return wait_for(lambda: text in plain_terminal_text(capture), drain)

        try:
            assert wait_text("❯"), f"Shenlan did not start. See {root}"
            os.write(fd, b"Install the fixture tool\r")
            assert wait_text("Would you like to run the following command?"), f"Expected installer approval. See {root}"
            os.write(fd, b"y")
            assert wait_text("Fixture installation is running in the background."), f"The installer did not detach. See {root}"
            assert not (work / "installed-version").exists(), "The installer finished before the release gate"
            assert seen == {"wake": 0, "verified": 0}, "Verification began before installer completion"
            (work / "allow-install").touch()
            assert wait_text("Fixture installation verified at version 1.2.3."), f"The idle session did not verify the completed install. See {root}"
            assert seen == {"wake": 1, "verified": 1}, "Expected exactly one wake-up and verification"
            assert (work / "installed-version").read_text(encoding="utf-8") == "1.2.3"
            os.write(fd, b"/quit\r")
            assert wait_exit(pid, drain) == 0, f"The CLI did not exit cleanly. See {root}"
            print("Background install PTY passed: asynchronous completion woke the idle session and verified the installed version.")
        finally:
            server.shutdown()


if __name__ == "__main__":
    main()
