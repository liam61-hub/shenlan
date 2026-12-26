"""Isolated local fixtures and failure evidence for mock PTY drivers."""
import atexit
import fcntl
import json
import os
import pathlib
import re
import signal
import struct
import termios
import threading
import time

_request_lock = threading.Lock()


def prepare_fixture(home, work, config=None):
    """Create explicit config without consulting the developer's configuration."""
    home = pathlib.Path(home)
    pathlib.Path(work).mkdir(parents=True, exist_ok=True)
    config_dir = home / ".shenlan"
    config_dir.mkdir(parents=True, exist_ok=True)
    defaults = {
        "language": "zh-CN",
        "updateCheck": {"enabled": False},
        "notifications": {"enabled": False},
        "costGuardrails": {"balanceCheckBeforeStart": False},
    }
    defaults.update(config or {})
    path = config_dir / "config.json"
    if not path.exists():
        path.write_text(json.dumps(defaults), encoding="utf-8")


def configure_child(home, work, port, rows=24, columns=80):
    """Keep provider credentials, persisted config and ledger inside the fixture."""
    for key in list(os.environ):
        if key.startswith("SHENLAN_") or key.endswith("_API_KEY") or key.endswith("_BASE_URL"):
            del os.environ[key]
    os.environ.update({
        "HOME": str(home),
        "XDG_DATA_HOME": str(pathlib.Path(home) / ".local" / "share"),
        "XDG_CONFIG_HOME": str(pathlib.Path(home) / ".config"),
        "SHENLAN_CONFIG_DIR": str(pathlib.Path(home) / ".shenlan"),
        "SHENLAN_COST_LEDGER": str(pathlib.Path(home) / "ledger.json"),
        "SHENLAN_BASE_URL": "http://127.0.0.1:%d" % port,
        "SHENLAN_API_KEY": "fixture-key",
        "NO_UPDATE_NOTIFIER": "1",
        "SHENLAN_NO_NOTIFICATIONS": "1",
        "TERM": "xterm-256color",
    })
    os.chdir(work)
    fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def record_request(path, body):
    """Persist fixture-only payloads before responding, including auxiliary calls."""
    with _request_lock:
        with pathlib.Path(path).open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(json.loads(body), ensure_ascii=False) + "\n")


def response_messages(request):
    """Convert the Responses input used by the CLI into familiar fixture messages."""
    messages = []
    for item in request.get("input", []):
        if not isinstance(item, dict):
            continue
        kind = item.get("type")
        if kind == "function_call":
            messages.append({
                "role": "assistant",
                "tool_calls": [{
                    "id": item.get("call_id", ""),
                    "type": "function",
                    "function": {"name": item.get("name", ""), "arguments": item.get("arguments", "{}")},
                }],
                "content": None,
            })
        elif kind == "function_call_output":
            messages.append({
                "role": "tool",
                "tool_call_id": item.get("call_id", ""),
                "content": item.get("output", ""),
            })
        elif item.get("role") in ("system", "user", "assistant"):
            content = item.get("content", "")
            if isinstance(content, list):
                content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
            messages.append({"role": item["role"], "content": content})
    return messages


def fixture_messages(request):
    """Expose either supported request protocol as the same fixture message list."""
    messages = request.get("messages")
    if isinstance(messages, list):
        return messages
    converted = response_messages(request)
    instructions = request.get("instructions")
    if isinstance(instructions, str) and instructions:
        return [{"role": "system", "content": instructions}, *converted]
    return converted


def response_json(content, *, usage=None, model="fixture-model"):
    """Build a completed Responses API JSON payload for a local mock endpoint."""
    value = {
        "id": "resp_fixture",
        "status": "completed",
        "model": model,
        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": content}]}],
    }
    if usage is not None:
        value["usage"] = usage
    return value


def response_sse(content=None, *, tool=None, usage=None, model="fixture-model"):
    """Yield semantic Responses SSE records for text or one or more function calls."""
    events = []
    output = []
    if tool:
        text = content or ""
        if text:
            events.append(("response.output_text.delta", {"type": "response.output_text.delta", "delta": text}))
            output.append({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]})
        calls = tool if isinstance(tool, list) else [tool]
        for index, call in enumerate(calls):
            call_id = call.get("id", "fixture_call_%d" % index)
            function = call.get("function", {})
            name = function.get("name", "")
            arguments = function.get("arguments", "{}")
            item_id = "fc_fixture_%d" % index
            item = {"id": item_id, "type": "function_call", "call_id": call_id, "name": name, "arguments": ""}
            events.append(("response.output_item.added", {
                "type": "response.output_item.added", "output_index": len(output), "item": item,
            }))
            events.append(("response.function_call_arguments.delta", {
                "type": "response.function_call_arguments.delta", "item_id": item_id, "call_id": call_id, "delta": arguments,
            }))
            output.append({"id": item_id, "type": "function_call", "call_id": call_id, "name": name, "arguments": arguments})
    else:
        text = content or ""
        if text:
            events.append(("response.output_text.delta", {"type": "response.output_text.delta", "delta": text}))
        output = [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}]
    response = {"id": "resp_fixture", "status": "completed", "model": model, "output": output}
    if usage is not None:
        response["usage"] = usage
    events.append(("response.completed", {"type": "response.completed", "response": response}))
    return [(event, json.dumps(data, ensure_ascii=False)) for event, data in events]


def write_response_sse(stream, content=None, *, tool=None, usage=None, model="fixture-model"):
    for event, data in response_sse(content, tool=tool, usage=usage, model=model):
        stream.write(("event: " + event + "\ndata: " + data + "\n\n").encode())
        stream.flush()


def write_fixture_sse(stream, chat_delta, *, usage=None, model="fixture-model"):
    """Translate a compact Chat Completions fixture delta to Responses SSE."""
    choices = chat_delta.get("choices") or []
    delta = choices[0].get("delta", {}) if choices else {}
    calls = delta.get("tool_calls") or []
    tools = [
        {"id": call.get("id", "fixture_call_%d" % index), "function": call.get("function", {})}
        for index, call in enumerate(calls)
    ]
    write_response_sse(stream, content=delta.get("content") or "", tool=tools or None, usage=usage, model=model)


def clean_text(output):
    return re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", bytes(output).decode("utf-8", errors="replace"))


def wait_for(predicate, drain, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        if not drain(min(0.15, max(0, deadline - time.monotonic()))):
            return bool(predicate())
    return bool(predicate())


def wait_exit(pid, drain, timeout=10):
    """Return the actual exit status; PTY EOF alone does not imply exit 0."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        waited, status = os.waitpid(pid, os.WNOHANG)
        if waited:
            return os.waitstatus_to_exitcode(status)
        drain(0.1)
    return None


def register_cleanup(state, capture):
    """Save evidence and reap the current PTY child on assertions or runner timeout.

    state returns (pid, fd, output); callable lookup also supports restarted sessions.
    Normal driver shutdown may already have reaped the child.
    """
    owner = os.getpid()

    def cleanup():
        if os.getpid() != owner:
            return
        pid, fd, output = state()
        try:
            pathlib.Path(capture).write_bytes(bytes(output))
        except OSError as error:
            # Evidence failure must remain visible and must never prevent reaping.
            import sys
            print("Cannot save PTY capture: %s" % error, file=sys.stderr)
        try:
            waited, _ = os.waitpid(pid, os.WNOHANG)
            if waited == 0:
                os.kill(pid, signal.SIGTERM)
                deadline = time.monotonic() + 2
                while time.monotonic() < deadline:
                    waited, _ = os.waitpid(pid, os.WNOHANG)
                    if waited:
                        break
                    time.sleep(0.02)
                if not waited:
                    os.kill(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)
        except (ChildProcessError, ProcessLookupError):
            pass
        try:
            os.close(fd)
        except OSError:
            pass

    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    atexit.register(cleanup)
    signal.signal(signal.SIGTERM, terminate)
