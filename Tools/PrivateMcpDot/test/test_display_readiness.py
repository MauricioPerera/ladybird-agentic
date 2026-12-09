"""Xvfb's own displayfd event gates the display service readiness notification."""

import array
import configparser
import os
import shlex
import signal
import socket
import subprocess
import tempfile
import unittest

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class DisplayReadinessTests(unittest.TestCase):
    def script(self, root, fake=None):
        display = ":" + str(20000 + os.getpid() % 20000)
        self.assertFalse(Path("/tmp/.X11-unix/X" + display[1:]).exists(), "Test display already occupied")
        authority = root / "Xauthority"
        source = (ROOT / "start-display").read_text().replace("export DISPLAY=:89", "export DISPLAY=" + display)
        source = source.replace("/run/ladybird-private-ui/Xauthority", str(authority))
        if fake:
            source = source.replace("/usr/bin/Xvfb", shlex.quote(str(fake)))
        script = root / "start-display"
        script.write_text(source)
        return script, display, authority

    def stop(self, process):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
        return process.communicate(timeout=5)

    def test_real_xvfb_is_ready_before_systemd_notification_without_scanning(self):
        with tempfile.TemporaryDirectory(prefix="ladybird-display-ready-") as temporary:
            root = Path(temporary)
            script, display, authority = self.script(root)
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as listener:
                address = str(root / "notify.sock")
                listener.bind(address)
                listener.settimeout(5)
                environment = dict(os.environ, NOTIFY_SOCKET=address, XAUTHORITY=str(authority))
                process = subprocess.Popen(
                    ["bash", str(script)],
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    start_new_session=True,
                )
                try:
                    ready = barrier = False
                    for _ in range(8):
                        payload, controls, _flags, _sender = listener.recvmsg(4096, socket.CMSG_SPACE(32))
                        ready |= b"READY=1" in payload
                        barrier |= b"BARRIER=1" in payload
                        # Complete systemd-notify's real barrier protocol. This
                        # fixture does not replace the notifier or the X server.
                        for level, kind, data in controls:
                            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                                descriptors = array.array("i")
                                descriptors.frombytes(data[: len(data) - len(data) % descriptors.itemsize])
                                for descriptor in descriptors:
                                    os.close(descriptor)
                        if ready and barrier:
                            break
                    self.assertTrue(ready)
                    self.assertTrue(barrier)
                    result = subprocess.run(
                        ["xdpyinfo", "-display", display],
                        env=environment,
                        capture_output=True,
                        timeout=5,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr.decode())
                    self.assertIn(b"1440x900 pixels", result.stdout)
                finally:
                    self.stop(process)

    def test_failed_or_wrong_display_cannot_announce_readiness(self):
        for wrong in (False, True):
            with self.subTest(wrong_display=wrong), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                fake = root / "fake-xvfb"
                fake.write_text("#!/bin/bash\n" + ("printf 'wrong\\n' >&3\n" if wrong else "") + "exit 7\n")
                fake.chmod(0o755)
                script, _display, _authority = self.script(root, fake)
                with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as listener:
                    address = str(root / "notify.sock")
                    listener.bind(address)
                    listener.settimeout(0.25)
                    process = subprocess.Popen(
                        ["bash", str(script)],
                        env=dict(os.environ, NOTIFY_SOCKET=address),
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        start_new_session=True,
                    )
                    try:
                        process.communicate(timeout=5)
                        self.assertEqual(process.returncode, 7)
                        with self.assertRaises(TimeoutError):
                            listener.recv(4096)
                    finally:
                        self.stop(process)

    def test_service_accepts_its_readiness_helper_without_granting_browser_permissions(self):
        unit = configparser.ConfigParser(interpolation=None)
        unit.read(ROOT / "systemd/ladybird-private-display.service")
        self.assertEqual(unit["Service"]["Type"], "notify")
        self.assertEqual(unit["Service"].get("NotifyAccess"), "all")
        self.assertEqual(unit["Service"]["User"], "ladybird-ui")


if __name__ == "__main__":
    unittest.main()
