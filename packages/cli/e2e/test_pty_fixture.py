"""Behavioral regressions for PTY fixture isolation and failure cleanup."""
import json
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from pty_fixture import configure_child, prepare_fixture, wait_for, wait_exit


class FixtureTests(unittest.TestCase):
    def test_child_does_not_inherit_provider_credentials_or_config(self):
        with tempfile.TemporaryDirectory() as directory:
            home = pathlib.Path(directory) / "home"
            work = pathlib.Path(directory) / "work"
            prepare_fixture(home, work)
            config = json.loads((home / ".shenlan/config.json").read_text(encoding="utf-8"))
            self.assertEqual(config["language"], "zh-CN")
            original = os.getcwd()
            try:
                with patch.dict(os.environ, {"OPENAI_API_KEY": "secret", "SHENLAN_CONFIG_DIR": "/real/config"}), patch("fcntl.ioctl"):
                    configure_child(home, work, 1234)
                    self.assertNotIn("OPENAI_API_KEY", os.environ)
                    self.assertEqual(os.environ["SHENLAN_CONFIG_DIR"], str(home / ".shenlan"))
                    self.assertEqual(os.environ["SHENLAN_BASE_URL"], "http://127.0.0.1:1234")
            finally:
                os.chdir(original)

    def test_eof_does_not_hide_marker_received_by_last_drain(self):
        output = []

        def drain(_timeout):
            output.append("done")
            return False

        self.assertTrue(wait_for(lambda: "done" in output, drain))
        self.assertFalse(wait_for(lambda: False, lambda _timeout: False))

    def test_exception_preserves_capture_and_reaps_child(self):
        with tempfile.TemporaryDirectory() as directory:
            script = """
import os, pathlib, pty, time
from pty_fixture import register_cleanup
pid, fd = pty.fork()
if pid == 0:
    time.sleep(120)
    os._exit(0)
pathlib.Path('pid').write_text(str(pid), encoding='utf-8')
register_cleanup(lambda: (pid, fd, b'failure evidence'), 'capture')
raise RuntimeError('expected failure')
"""
            env = dict(os.environ, PYTHONPATH=str(pathlib.Path(__file__).parent))
            result = subprocess.run([sys.executable, "-c", script], cwd=directory, env=env, capture_output=True, timeout=8)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual((pathlib.Path(directory) / "capture").read_bytes(), b"failure evidence")
            pid = int((pathlib.Path(directory) / "pid").read_text(encoding="utf-8"))
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_exit_wait_preserves_failure_and_signal_status(self):
        for expected in (7, -signal.SIGKILL):
            with self.subTest(expected=expected):
                pid = os.fork()
                if pid == 0:
                    if expected < 0:
                        os.kill(os.getpid(), signal.SIGKILL)
                    os._exit(expected)
                self.assertEqual(wait_exit(pid, lambda _timeout: False), expected)


if __name__ == "__main__":
    unittest.main()
