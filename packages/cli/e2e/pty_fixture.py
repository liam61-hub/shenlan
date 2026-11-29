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
        "TERM": "xterm-256color",
    })
    os.chdir(work)
    fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def record_request(path, body):
    """Persist fixture-only payloads before responding, including auxiliary calls."""
    with _request_lock:
        with pathlib.Path(path).open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(json.loads(body), ensure_ascii=False) + "\n")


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
