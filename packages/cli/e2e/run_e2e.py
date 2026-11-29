#!/usr/bin/env python3
"""E2E PTY 回归 runner。

依次运行 packages/cli/e2e/drive_*.py（每个脚本自带本地 mock LLM 与断言，
失败时退出码非 0），随后运行真机脚本（LIVE_SCRIPTS，默认 SKIP），最后打印汇总。

退出码三态：0=PASS，77=SKIP（不翻转总体 exit code），其他=FAIL。

前提：
  - 已执行 npm run build（dist/index.js 存在）
  - drive_*.py 需要 macOS / Linux（使用 pty.fork，Windows 不支持）；
    LIVE_SCRIPTS 是普通 node 脚本，Windows 也能跑
  - 固定本地端口 9910/9912/9924 空闲；其他 mock 驱动动态分配端口
  - 运行环境允许绑定 localhost 端口（沙箱/审批场景需要授权）
  - 真机脚本需 SHENLAN_E2E_LIVE=1 且有对应 provider key，否则 SKIP
"""
import json
import os
import pathlib
import tempfile
import signal
import time
import subprocess
import sys

E2E_DIR = pathlib.Path(__file__).resolve().parent
PROJECT_ROOT = E2E_DIR.parent.parent.parent
CLI = PROJECT_ROOT / "packages" / "cli" / "dist" / "index.js"
PER_SCRIPT_TIMEOUT = 420
SKIP_CODE = 77

# 真机脚本（打真端点、消耗真实 token）：默认 SKIP，需 SHENLAN_E2E_LIVE=1 才实跑
LIVE_SCRIPTS: list[tuple[str, str]] = [
    ("model_compatibility.mjs", "node"),
    ("vision_e2e.mjs", "node"),
]


def descendant_pids(parent: int) -> set[int]:
    """Snapshot descendants before terminating a driver, including PTY sessions."""
    if os.name == "nt":
        return set()  # Mock PTY drivers are POSIX-only.
    listing = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, encoding="utf-8", check=True, timeout=3)
    pairs = [tuple(map(int, line.split())) for line in listing.stdout.splitlines() if line.strip()]
    descendants: set[int] = set()
    frontier = {parent}
    while frontier:
        frontier = {pid for pid, ppid in pairs if ppid in frontier and pid not in descendants}
        descendants.update(frontier)
    return descendants


def terminate_descendants(pids: set[int]) -> None:
    signals = [signal.SIGTERM]
    sigkill = getattr(signal, "SIGKILL", None)
    if sigkill is not None:
        signals.append(sigkill)
    for signum in signals:
        for pid in pids:
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                pass
        if pids and signum == signal.SIGTERM:
            time.sleep(0.1)


def run_script(
    name: str,
    command: list[str],
    scratch: pathlib.Path,
    env: dict[str, str] | None = None,
) -> tuple[str, int, str]:
    """Persist evidence before reporting a bounded subprocess result."""
    print("\n===== %s =====" % name, flush=True)
    log_path = scratch / (name + ".log")
    code = 1
    with log_path.open("w", encoding="utf-8") as log:
        try:
            child = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env=env)
        except OSError as error:
            log.write("Runner failed: %s\n" % error)
        else:
            try:
                code = child.wait(timeout=PER_SCRIPT_TIMEOUT)
            except subprocess.TimeoutExpired:
                # Drivers handle TERM by saving terminal/request evidence and reaping PTYs.
                descendants: set[int] = set()
                try:
                    descendants = descendant_pids(child.pid)
                except (OSError, subprocess.SubprocessError) as error:
                    log.write("Descendant cleanup discovery failed: %s\n" % error)
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
                terminate_descendants(descendants)
                log.write("TIMEOUT after %ss\n" % PER_SCRIPT_TIMEOUT)
                code = -1
    output = log_path.read_text(encoding="utf-8", errors="replace")
    sys.stdout.write(output)
    sys.stdout.flush()
    reason = ""
    if code == SKIP_CODE:
        reason = next((line[len("SKIP:"):].strip() for line in output.splitlines() if line.startswith("SKIP:")), "skipped")
        if len(reason) > 48:
            reason = reason[:47] + "…"
    return name, code, reason


def main() -> int:
    if not CLI.exists():
        print("Missing CLI build: %s; run npm run build first." % CLI)
        return 1
    drivers = sorted(E2E_DIR.glob("drive_*.py"))
    if not drivers:
        print("No drive_*.py scripts found")
        return 1
    # Preserve an explicitly supplied scratch; otherwise every aggregate run is fresh.
    scratch = pathlib.Path(os.environ.get("SHENLAN_E2E_SCRATCH") or tempfile.mkdtemp(prefix="shenlan-e2e-"))
    scratch.mkdir(parents=True, exist_ok=True)
    os.environ["SHENLAN_E2E_SCRATCH"] = str(scratch.resolve())
    os.environ["PYTHONUNBUFFERED"] = "1"
    print("E2E evidence: %s" % scratch.resolve(), flush=True)
    results: list[tuple[str, int, str]] = []

    def record(result: tuple[str, int, str]) -> None:
        results.append(result)
        (scratch / "results.json").write_text(json.dumps([
            {"name": name, "exit_code": code, "reason": reason}
            for name, code, reason in results
        ], indent=2) + "\n", encoding="utf-8")

    driver_env = os.environ.copy()
    # PTY drivers require a real interactive Ink mode, including under GitHub Actions.
    driver_env["CI"] = "false"
    driver_env["CONTINUOUS_INTEGRATION"] = "false"
    for driver in drivers:
        result = run_script(driver.name, [sys.executable, str(driver)], scratch, driver_env)
        record(result)
        if driver_env.get("GITHUB_ACTIONS") == "true" and result[1] not in (0, SKIP_CODE):
            print(
                "::error file=packages/cli/e2e/%s,title=PTY regression failed::%s exited with code %s"
                % (driver.name, driver.name, result[1]),
                flush=True,
            )
    for name, executable in LIVE_SCRIPTS:
        script = E2E_DIR / name
        if not script.exists():
            record((name, 1, "script missing"))
        else:
            record(run_script(name, [executable, str(script)], scratch))

    print("\n===== E2E 汇总 =====")
    ok = True
    for name, code, reason in results:
        if code == 0:
            status = "PASS"
        elif code == SKIP_CODE:
            # SKIP 不翻转总体 exit code，但必须单独成行显式可见
            status = "SKIP(%s)" % (reason or "skipped")
        else:
            status = "FAIL(%d)" % code
            ok = False
        print("  %-28s %s" % (name, status))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
