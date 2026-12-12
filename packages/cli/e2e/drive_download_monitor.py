#!/usr/bin/env python3
"""Exercise slow download progress, a user follow-up, waiting, and install verification."""
import http.server
import json
import os
import pathlib
import pty
import re
import select
import shutil
import tempfile
import threading
import time

from pty_fixture import (
    configure_child, prepare_fixture, record_request, register_cleanup,
    response_json, response_messages, wait_exit, wait_for, write_response_sse,
)
from terminal_text import plain_terminal_text


def tool_call(call_id, name, **args):
    return {"id": call_id, "function": {"name": name, "arguments": json.dumps(args)}}


def main():
    scratch = os.environ.get("SHENLAN_E2E_SCRATCH")
    root = pathlib.Path(tempfile.mkdtemp(prefix="shenlan-download-monitor-", dir=scratch))
    home, work = root / "home", root / "work"
    prepare_fixture(home, work, {
        "language": "en",
        "model": {"baseUrl": "", "apiKey": "", "model": "gpt-6.2-sol", "maxTokens": 8192},
    })
    (work / "installer.mjs").write_text("""
import { createWriteStream, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
writeFileSync('download.part', Buffer.alloc(1));
const response = await fetch(process.argv[2]);
if (!response.ok || !response.body) throw new Error(`download failed: ${response.status}`);
await pipeline(Readable.fromWeb(response.body), createWriteStream('download.part', { flags: 'a' }));
writeFileSync('installed-version', '1.2.3');
""", encoding="utf-8")
    requests = root / "requests.jsonl"
    release_download = threading.Event()
    download_requested = threading.Event()
    seen = {"slow-choice": 0, "progress": 0, "completion": 0, "verified": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/asset":
                self.send_error(404)
                return
            download_requested.set()
            self.send_response(200)
            self.send_header("Content-Length", "999")
            self.end_headers()
            try:
                for delay in (0, 10, 30, 30):
                    if delay:
                        time.sleep(delay)
                    self.wfile.write(b"x")
                    self.wfile.flush()
                if not release_download.wait(180):
                    return
                self.wfile.write(b"x" * 995)
                self.wfile.flush()
            except OSError:
                pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            record_request(requests, body)
            request = json.loads(body)
            if not request.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(response_json("related")).encode("utf-8"))
                return

            messages = response_messages(request)
            outputs = {msg["tool_call_id"]: msg["content"] for msg in messages if msg["role"] == "tool"}
            last_message = messages[-1] if messages else {}
            latest_content = last_message.get("content", "")
            latest_user = latest_content if last_message.get("role") == "user" else ""
            latest_tool_id = last_message.get("tool_call_id") if last_message.get("role") == "tool" else None
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if "1.2.3" in outputs.get("verify-version", ""):
                seen["verified"] += 1
                write_response_sse(self.wfile, "Fixture installation verified at version 1.2.3.")
            elif "completed (exit 0)" in latest_user and "verify" in latest_user:
                seen["completion"] += 1
                write_response_sse(self.wfile, tool=tool_call("verify-version", "read", file_path="installed-version"))
            elif "Download progress: slow" in latest_user and "Download choice for bg-" in latest_user:
                if "web_search or web_fetch" not in latest_user or "verify the vendor's official download page" not in latest_user:
                    raise AssertionError("The manual download route did not require vendor-site verification")
                seen["slow-choice"] += 1
                task_id = re.search(r"Download choice for (bg-[a-zA-Z0-9-]+):", latest_user)
                if not task_id:
                    raise AssertionError("The slow transfer choice did not identify its task")
                seen["task-id"] = task_id.group(1)
                write_response_sse(self.wfile, "Fixture download is slow. Reply `continue waiting %s` or `stop and download manually %s`." % (task_id.group(1), task_id.group(1)))
            elif "continue waiting" in latest_user.lower():
                task_id = seen.get("task-id", "")
                if task_id not in latest_user:
                    raise AssertionError("The continue choice omitted the background task id")
                write_response_sse(self.wfile, "I will keep the original installer running in the background.")
            elif latest_tool_id == "progress-check":
                progress = outputs["progress-check"]
                match = re.search(r"(\d+) / 1000 bytes", progress)
                if not match:
                    raise AssertionError("shell_status omitted measured file bytes: " + progress)
                seen["progress-bytes"] = int(match.group(1))
                write_response_sse(self.wfile, "The installer is still running. I can see %s of 1000 bytes. Continue waiting or stop it?" % match.group(1))
            elif "check the download progress" in latest_user.lower():
                seen["progress"] += 1
                install_output = outputs.get("install-fixture", "")
                task_id = re.search(r"still running in the background \(id: (bg-[^)]+)\)", install_output)
                if not task_id:
                    raise AssertionError("The background install id was missing: " + install_output)
                seen["task-id"] = task_id.group(1)
                write_response_sse(self.wfile, tool=tool_call("progress-check", "shell_status", id=task_id.group(1)))
            elif "still running in the background" in outputs.get("install-fixture", ""):
                write_response_sse(self.wfile, "Fixture installation is running. You can ask me for its progress.")
            else:
                write_response_sse(self.wfile, tool=tool_call(
                    "install-fixture", "shell",
                    command="node installer.mjs http://127.0.0.1:%d/asset" % self.server.server_address[1],
                    timeout=100, notify_on_completion=True,
                    download_progress={
                        "file_path": "download.part", "total_bytes": 1000,
                    },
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

        def wait_text(text, timeout=20):
            return wait_for(lambda: text in plain_terminal_text(capture), drain, timeout)

        try:
            assert wait_text("❯"), f"Shenlan did not start. See {root}"
            os.write(fd, b"Install the fixture tool\r")
            assert wait_text("Would you like to run the following command?"), f"Expected installer approval. See {root}"
            os.write(fd, b"y")
            assert wait_text("Fixture installation is running. You can ask me for its progress."), f"The installer did not detach. See {root}"
            assert download_requested.wait(10), f"The installer did not start its HTTP download. See {root}"
            assert wait_for(
                lambda: (work / "download.part").exists() and (work / "download.part").stat().st_size > 0,
                drain, 10,
            ), f"The installer did not create a partial download file. See {root}"
            os.write(fd, b"Check the download progress.\r")
            assert wait_text("The installer is still running. I can see"), f"The user progress query was not answered. See {root}"
            assert seen["progress-bytes"] > 0, "shell_status did not report the partial file size"
            assert not (work / "installed-version").exists(), "The installer finished before the release gate"
            assert wait_text("Fixture download is slow.", 150), f"Slow transfer did not ask the user what to do. See {root}"
            task_id = seen.get("task-id")
            assert task_id, "The slow transfer choice did not include a task id"
            os.write(fd, ("Continue waiting %s.\r" % task_id).encode())
            assert wait_text("I will keep the original installer running in the background."), f"The keep-waiting choice was not respected. See {root}"
            os.write(fd, b"Check the download progress.\r")
            assert wait_for(
                lambda: plain_terminal_text(capture).count("The installer is still running. I can see") >= 2,
                drain, 30,
            ), f"The background download did not answer a second progress query. See {root}"
            release_download.set()
            assert wait_text("Fixture installation verified at version 1.2.3.", 30), f"The idle session did not verify the completed install. See {root}"
            assert seen["slow-choice"] == 1 and seen["progress"] == 2, "Expected one slow prompt and two user progress queries"
            assert seen["completion"] == 1 and seen["verified"] == 1, "Expected one completion wake-up and install verification"
            assert (work / "download.part").stat().st_size == 1000
            assert (work / "installed-version").read_text(encoding="utf-8") == "1.2.3"
            os.write(fd, b"/quit\r")
            assert wait_exit(pid, drain) == 0, f"The CLI did not exit cleanly. See {root}"
            print("Download monitor PTY passed: slow transfer choice, live progress query, continued download, and unsolicited install verification.")
        finally:
            server.shutdown()


if __name__ == "__main__":
    main()
