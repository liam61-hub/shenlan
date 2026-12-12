#!/usr/bin/env python3
"""Verify project Shell permissions and compact scrollback in a 60×20 PTY."""

import http.server
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import threading
from pty_fixture import response_json, response_messages, write_response_sse

from drive_queue import CLI, Handler, Stream, captured_terminal, check

PROMPT = "要运行这条命令吗？"
READ = "git status --short --branch && pwd"
FAIL = "grep definitely-absent tracked.txt && pwd"
MIXED = "pwd && node -v"
PULL = "git pull --ff-only"
REMOTE_CHAIN = "git status --short --branch && git log -1 --oneline && git remote -v"
COMMANDS = {
    "spacing": [READ, FAIL, MIXED], "actualread": [REMOTE_CHAIN], "actualconfirm": [PULL + " 2>&1"],
    "exact": [PULL], "newpull": [PULL], "deny": [PULL],
    "prefix": ["npm test -- first"], "newtest": ["npm test -- second"],
    "changedargs": [PULL + " --quiet"], "changedcwd": ["npm test -- second"],
    "revoked": ["npm test -- second"], "risk": ["chmod 777 nonexistent-fixture.txt"],
    "scopefirst": ["npm test -- scoped"], "scopefresh": ["npm test -- scoped"],
}
MODES = (("auto", None), ("bypass", "BYPASS"), ("plan", "PLAN"))
for mode, _ in MODES:
    COMMANDS[mode + "read"] = [READ, FAIL]
    COMMANDS[mode + "mixed"] = [MIXED]


class GrantHandler(Handler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = response_messages(body)
        self.send_response(200)
        if not body.get("stream"):
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(response_json("general")).encode())
            return
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        last_user = max(i for i, message in enumerate(messages) if message["role"] == "user")
        key = messages[last_user]["content"].split()[-1]
        results = [m["content"] for m in messages[last_user + 1:] if m["role"] == "tool"]
        assert all("submittedAt" not in message for message in messages)
        if key in ("actualconfirm", "exact"):
            shell = next(tool for tool in body["tools"] if tool["name"] == "shell")
            assert "Omit 2>&1" in shell["description"] and "git pull --ff-only" in shell["description"]
        self.server.results[key] = results
        commands = COMMANDS.get(key, [])
        try:
            if len(results) < len(commands):
                args = {"command": commands[len(results)]}
                if key in ("changedcwd", "scopefirst"):
                    args["cwd"] = "subdir"
                write_response_sse(self.wfile, tool={
                    "id": f"{key}-{len(results)}",
                    "function": {"name": "shell", "arguments": json.dumps(args)},
                })
            else:
                content = ""
                if key == "stop":
                    self.wfile.write(("event: response.output_text.delta\ndata: " + json.dumps({
                        "type": "response.output_text.delta", "delta": "Hold this stream",
                    }) + "\n\n").encode())
                    self.wfile.flush()
                    if not self.wait_for_release(self.server.hold):
                        return
                    content += "Hold this stream"
                if key == "spacing":
                    content += "First paragraph.\n\n\nSecond paragraph.\n```js\nalpha\n\nbeta\n```\n"
                content += f"DONE {key}"
                if key == "stop":
                    data = {
                        "type": "response.completed",
                        "response": {
                            "id": "resp_fixture", "status": "completed", "model": "fixture-model",
                            "output": [{"type": "message", "role": "assistant", "content": [
                                {"type": "output_text", "text": content},
                            ]}],
                        },
                    }
                    self.wfile.write(("event: response.completed\ndata: " + json.dumps(data) + "\n\n").encode())
                else:
                    write_response_sse(self.wfile, content)
        except (BrokenPipeError, ConnectionResetError):
            if key == "stop":
                self.server.hold.disconnected.set()


def git(work, *args):
    return subprocess.check_output(["git", "-C", work, *args], text=True, stderr=subprocess.STDOUT).strip()


def update_source(source, label):
    (source / "tracked.txt").write_text(label + "\n", encoding="utf-8")
    git(source, "add", ".")
    git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "-c", f"core.hooksPath={os.devnull}", "commit", "-m", label)
    git(source, "push", "origin", "HEAD")
    return git(source, "rev-parse", "HEAD")


def fixture(root):
    work = root / "nginx-rs"
    origin = root / "origin.git"
    source = root / "source"
    git(root, "init", "--bare", "--initial-branch=main", origin)
    git(root, "clone", origin, source)
    (source / "subdir").mkdir()
    (source / "subdir" / "marker.txt").write_text("marker\n", encoding="utf-8")
    (source / "package.json").write_text(json.dumps({"scripts": {"test": "node test.cjs"}}), encoding="utf-8")
    (source / "test.cjs").write_text("console.log('tested ' + process.argv.at(-1))\n", encoding="utf-8")
    update_source(source, "initial")
    git(root, "clone", origin, work)
    return work, source


def invoke(terminal, key):
    return terminal.submit("请执行 " + key)


def done(terminal, key, start):
    terminal.wait_for("DONE " + key, start)


def approve(terminal, start, key):
    terminal.wait_for(PROMPT, start)
    terminal.send(key)


def deny_with_feedback(terminal, start):
    approve(terminal, start, b"\x1b")
    terminal.wait_for("请说明应如何调整", start)
    terminal.send(b"try a read-only query")
    terminal.wait_for("try a read-only query", start)
    terminal.send(b"\r")


def assert_paragraphs(text):
    lines = [line.strip() for line in text.splitlines()]
    for before, after in (("First paragraph.", "Second paragraph."), ("alpha", "beta")):
        first = next(i for i, line in enumerate(lines) if before in line)
        following = next(i for i, line in enumerate(lines[first + 1:], first + 1) if after in line)
        check(following == first + 2 and lines[first + 1] == "",
              f"{before} is followed by exactly one blank row")


def exercise_modes(terminal, server, work):
    for mode, label in MODES:
        if label:
            start = len(terminal.raw)
            terminal.send(b"\x1b[Z")
            terminal.wait_for(label, start)
        read_key = mode + "read"
        start = invoke(terminal, read_key)
        done(terminal, read_key, start)
        read, failed = server.results[read_key]
        check(PROMPT not in terminal.visible(start) and str(work) in read, f"{mode} runs the read-only chain without a prompt")
        check("exited with code 1" in failed and str(work) not in failed, f"{mode} stops after a failed read")

        mixed_key = mode + "mixed"
        start = invoke(terminal, mixed_key)
        if mode == "auto":
            deny_with_feedback(terminal, start)
        done(terminal, mixed_key, start)
        if mode == "plan":
            terminal.wait_for("要实施这个计划吗？", start)
            terminal.send(b"\r")
            terminal.wait_for("继续留在计划模式", start)
        expected = {"auto": "User feedback:", "plan": "Use read, search, glob, or web_fetch", "bypass": str(work)}
        check(expected[mode] in server.results[mixed_key][0], f"{mode} applies its policy to the entire mixed command")

        if mode == "bypass":
            start = invoke(terminal, "risk")
            done(terminal, "risk", start)
            check("HIGH RISK COMMAND BLOCKED" in server.results["risk"][0], "high-risk commands are blocked in Bypass")


def first_session(terminal, server, work, ahead):
    start = invoke(terminal, "spacing")
    terminal.wait_for(PROMPT, start)
    lines = terminal.visible(start).splitlines()
    title = next(i for i, line in enumerate(lines) if PROMPT in line)
    last_tool = max(
        i for i, line in enumerate(lines[:title])
        if any(marker in line for marker in ("↳", "⎿", "⏺ Bash"))
    )
    footer = max(
        i for i, line in enumerate(lines[:title])
        if line.strip().startswith(("← 查看 Agents", "← Agents"))
    )
    check(last_tool < footer < title and title - footer <= 2,
          "the confirmation stays beside the live footer with the prior tool result visible")
    deny_with_feedback(terminal, start)
    done(terminal, "spacing", start)
    assert_paragraphs(terminal.visible(start))

    start = invoke(terminal, "exact")
    terminal.wait_for("  │ " + PROMPT, start)
    terminal.wait_for("当前项目记住此命令  [r]", start)
    check("  │   $ git pull --ff-only" in terminal.visible(start),
          "the narrow confirmation groups the title, command and project shortcut")
    terminal.send(b"r")
    terminal.wait_for("工作目录", start)
    terminal.wait_for('"pull" "--ff-only"', start)
    terminal.send(b"\r")
    done(terminal, "exact", start)
    check(git(work, "rev-parse", "HEAD") == ahead, "the first exact approval really fast-forwards Git")

    start = invoke(terminal, "prefix")
    approve(terminal, start, b"f")
    for count in (3, 2, 1):
        terminal.wait_for(f"参数 {count}/3", start)
        if count > 1:
            terminal.send(b"\x1b[D")
    terminal.wait_for('"test" <可追加参数>', start)
    terminal.send(b"\r")
    done(terminal, "prefix", start)
    check("tested first" in server.results["prefix"][0], "the selected npm test prefix runs the initial command")

    start = invoke(terminal, "stop")
    terminal.wait_for("Hold this stream", start)
    start = len(terminal.raw)
    terminal.send(b"\x1b")
    terminal.wait_for("已停止", start)
    terminal.wait_for("█", start)
    lines = terminal.visible(start).splitlines()
    stopped = next(i for i, line in enumerate(lines) if "已停止" in line)
    cursor = next(i for i, line in enumerate(lines[stopped + 1:], stopped + 1) if "█" in line)
    check(cursor - stopped <= 2, "Esc renders one Stopped line next to the input")
    terminal.exit()
    return re.search(r"shenlan --resume ([0-9a-f-]{36})", terminal.visible()).group(1)


def next_session(terminal, server, work, ahead):
    start = invoke(terminal, "newpull")
    done(terminal, "newpull", start)
    check(PROMPT not in terminal.visible(start) and git(work, "rev-parse", "HEAD") == ahead,
          "a new session reuses the exact grant and fast-forwards Git again")
    start = invoke(terminal, "newtest")
    done(terminal, "newtest", start)
    check(PROMPT not in terminal.visible(start) and "tested second" in server.results["newtest"][0],
          "a new session reuses the prefix with new trailing arguments")
    for key in ("changedargs", "changedcwd"):
        start = invoke(terminal, key)
        deny_with_feedback(terminal, start)
        done(terminal, key, start)
        check("User feedback:" in server.results[key][0], f"{key} returns to manual confirmation")
    start = terminal.submit("/permissions")
    terminal.wait_for("/permissions inspect|revoke", start)
    prefix_id = re.search(r"([0-9a-f-]{36})\s+project allow\s+shell-prefix", terminal.visible(start)).group(1)
    start = len(terminal.raw)
    terminal.send(("/permissions revoke " + prefix_id).encode())
    terminal.wait_for(prefix_id + "█", start)
    terminal.send(b"\r")
    terminal.wait_for("已撤销", start)
    start = invoke(terminal, "revoked")
    deny_with_feedback(terminal, start)
    done(terminal, "revoked", start)
    check("User feedback:" in server.results["revoked"][0], "revocation takes effect before the next call")
    terminal.exit()


def exercise_grants(root, node, work, source, home, server):
    args = (node, work, home, server.server_port)
    ahead = update_source(source, "first update")
    with captured_terminal(root / "grants-first", *args, []) as terminal:
        session_id = first_session(terminal, server, work, ahead)
    ahead = update_source(source, "second update")
    with captured_terminal(root / "grants-fresh", *args, []) as terminal:
        next_session(terminal, server, work, ahead)
    with captured_terminal(root / "grants-resume", *args, ["--resume", session_id]) as terminal:
        history = terminal.visible()
        check(history.count("First paragraph.") == 1, "resumed native scrollback contains the paragraph once")
        assert_paragraphs(history)
        lines = history.splitlines()
        user = next(i for i, line in enumerate(lines) if "❯ 请执行 exact" in line)
        check(re.search(r"─.*\d\d-\d\d \d\d:\d\d.*─", lines[user - 1]) and not lines[user - 2].strip(),
              "a restored turn starts with one blank row and its divider touches the user message")
        terminal.exit()

    audit_path = work / ".shenlan" / "audit.jsonl"
    audit = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines()]
    check({"shell-read-only", "shell-manual", "scoped-rule-allow"} <= {event["rule"] for event in audit},
          "audit distinguishes the three approval paths")
    saved = [event for event in audit if event["rule"] == "scoped-rule-allow" and event.get("grantId")]
    check(len(saved) == 2 and all(event["permissionRuleId"] == event["grantId"] and event["args"] == "{}" for event in saved),
          "saved grant audit entries include grant IDs and redact command arguments")

    with captured_terminal(root / "grants-scope-first", *args, []) as terminal:
        start = invoke(terminal, "scopefirst")
        approve(terminal, start, b"r")
        terminal.wait_for('"test" "--" "scoped"', start)
        terminal.send(b"\r")
        done(terminal, "scopefirst", start)
        terminal.exit()
    with captured_terminal(root / "grants-scope-fresh", node, work / "subdir", home, server.server_port, []) as terminal:
        start = invoke(terminal, "scopefresh")
        done(terminal, "scopefresh", start)
        check(PROMPT not in terminal.visible(start) and "tested scoped" in server.results["scopefresh"][0],
              "launching from a subdirectory reuses the grant for the same project and tool cwd")
        terminal.exit()


def main():
    node = shutil.which("node")
    if not node or not CLI.is_file():
        raise SystemExit("Run npm run build before the PTY driver.")
    root = pathlib.Path(tempfile.mkdtemp(prefix="shenlan-shell-grants-", dir=os.environ.get("SHENLAN_E2E_SCRATCH"))).resolve()
    print(f"Shell grant PTY capture directory {root}", flush=True)
    work, source = fixture(root)
    home = root / "home"
    config = home / ".shenlan" / "config.json"
    config.parent.mkdir(parents=True)
    settings = {"language": "zh-CN", "balanceCheck": {"enabled": False}, "updateCheck": {"enabled": False}}
    config.write_text(json.dumps(settings), encoding="utf-8")

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), GrantHandler) as server:
        server.results = {}
        server.hold = Stream.held()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            exercise_grants(root, node, work, source, home, server)
            with captured_terminal(root / "grants-modes", node, work, home, server.server_port, []) as terminal:
                exercise_modes(terminal, server, work)
                terminal.exit()

            inspect = os.environ.get("SHENLAN_E2E_INSPECT_WORKDIR")
            if inspect:
                actual = pathlib.Path(inspect).resolve()
                with captured_terminal(root / "grants-real-checkout", node, actual, home, server.server_port, []) as terminal:
                    start = invoke(terminal, "actualread")
                    done(terminal, "actualread", start)
                    check(PROMPT not in terminal.visible(start) and " (fetch)" in server.results["actualread"][0],
                          "the reported status, log, and remote chain runs without approval in the requested checkout")
                    start = invoke(terminal, "actualconfirm")
                    terminal.wait_for(PROMPT, start)
                    check("当前项目记住此命令" not in terminal.visible(start), "a pull with shell redirection cannot be saved")
                    deny_with_feedback(terminal, start)
                    done(terminal, "actualconfirm", start)
                    check("User feedback:" in server.results["actualconfirm"][0],
                          "the compiled CLI renders a Chinese confirmation in the requested checkout")
                    terminal.exit()

            settings["permissions"] = {"mode": "default", "allow": [], "deny": ["shell"]}
            config.write_text(json.dumps(settings), encoding="utf-8")
            with captured_terminal(root / "grants-deny", node, work, home, server.server_port, []) as terminal:
                start = invoke(terminal, "deny")
                done(terminal, "deny", start)
                check(PROMPT not in terminal.visible(start) and "denied by policy" in server.results["deny"][0],
                      "explicit deny takes precedence over an existing grant")
                terminal.exit()
        finally:
            server.hold.release.set()
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
