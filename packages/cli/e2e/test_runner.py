"""Runner evidence and exit-contract regressions; no provider or PTY required."""
import importlib.util
import json
import os
import pathlib
import sys
import subprocess
import time
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("e2e_runner", pathlib.Path(__file__).with_name("run_e2e.py"))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class RunnerTests(unittest.TestCase):
    def test_records_output_and_exact_exit_codes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            for code in (0, 77, 3):
                result = runner.run_script(
                    f"fixture-{code}", [sys.executable, "-c", f"print('evidence'); raise SystemExit({code})"], root,
                )
                self.assertEqual(result[1], code)
                self.assertIn("evidence", (root / f"fixture-{code}.log").read_text(encoding="utf-8"))

    def test_timeout_is_failure_with_partial_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            with patch.object(runner, "PER_SCRIPT_TIMEOUT", 0.2):
                result = runner.run_script(
                    "hung", [sys.executable, "-u", "-c", "import time; print('started'); time.sleep(30)"], root,
                )
            self.assertEqual(result[1], -1)
            self.assertIn("started", (root / "hung.log").read_text(encoding="utf-8"))
            self.assertIn("TIMEOUT", (root / "hung.log").read_text(encoding="utf-8"))

    @unittest.skipIf(os.name == "nt", "PTY drivers require POSIX")
    def test_timeout_reclaims_descendants_in_separate_sessions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            pid_path = root / "descendant.pid"
            program = (
                "import subprocess,sys,pathlib,time; "
                "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(30)'], start_new_session=True); "
                f"pathlib.Path({str(pid_path)!r}).write_text(str(child.pid)); "
                "time.sleep(30)"
            )
            with patch.object(runner, "PER_SCRIPT_TIMEOUT", 0.5):
                result = runner.run_script("descendants", [sys.executable, "-c", program], root)
            self.assertEqual(result[1], -1)
            pid = int(pid_path.read_text(encoding="utf-8"))
            try:
                deadline = time.monotonic() + 2
                while time.monotonic() < deadline:
                    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
                    if not state or state.startswith("Z"):
                        break
                    time.sleep(0.05)
                self.assertTrue(not state or state.startswith("Z"), state)
            finally:
                try:
                    os.kill(pid, 15)
                except ProcessLookupError:
                    pass

    def test_missing_runner_is_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            result = runner.run_script("missing", [str(pathlib.Path(directory) / "absent")], pathlib.Path(directory))
            self.assertEqual(result[1], 1)

    def test_summary_preserves_skip_and_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            cli = root / "cli.js"
            cli.touch()
            (root / "drive_fixture.py").touch()
            with patch.object(runner, "CLI", cli), patch.object(runner, "E2E_DIR", root), patch.object(runner, "LIVE_SCRIPTS", [("live.mjs", "node")]), patch.dict(os.environ, {"SHENLAN_E2E_SCRATCH": directory}), patch.object(runner, "run_script", side_effect=[("drive_fixture.py", 2, ""), ("live.mjs", 77, "disabled")]):
                (root / "live.mjs").touch()
                self.assertEqual(runner.main(), 1)
            records = json.loads((root / "results.json").read_text(encoding="utf-8"))
            self.assertEqual([record["exit_code"] for record in records], [2, 77])


if __name__ == "__main__":
    unittest.main()
