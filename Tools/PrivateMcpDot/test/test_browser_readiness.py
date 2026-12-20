"""The native listener, rather than its private D-Bus daemon, owns readiness."""

import json
import os
import signal
import socket
import subprocess
import tempfile
import unittest

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class BrowserReadinessTests(unittest.TestCase):
    def test_private_dbus_cannot_announce_browser_readiness(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            runtime = root / "runtime"
            runtime.mkdir()
            credentials = root / "credentials"
            credentials.mkdir()
            native = root / "native.py"
            native.write_text(
                "#!/usr/bin/python3\n"
                "import json,os,pathlib,time\n"
                "pathlib.Path(os.environ['HOME'],'native-env.json').write_text("
                "json.dumps({'has_notify_socket':'NOTIFY_SOCKET' in os.environ}))\n"
                "time.sleep(1)\n"
                "print('MCP server listening on http://127.0.0.1:7334/mcp (token: ' + '7'*64 + ')',flush=True)\n"
                "time.sleep(1)\n"
            )
            native.chmod(0o755)
            notify = root / "notify.py"
            notify.write_text(
                "#!/usr/bin/python3\n"
                "import os,socket\n"
                "s=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM)\n"
                "s.sendto(b'READY=1',os.environ['NOTIFY_SOCKET'])\n"
            )
            notify.chmod(0o755)
            source = (ROOT / "start-browser").read_text()
            # The staged service includes both the provisioning helper and its
            # packaged skills. Map that runtime prefix into this source fixture;
            # do not omit the new first-start step or weaken the ready barrier.
            source = source.replace("/usr/local/libexec/ladybird-private-ui/", str(ROOT) + "/")
            source = source.replace(
                "export XDG_RUNTIME_DIR=/run/ladybird-private-mcp", "export XDG_RUNTIME_DIR=" + str(runtime)
            )
            source = source.replace(
                "export XDG_DOWNLOAD_DIR=/var/lib/ladybird-ui/Downloads",
                "export XDG_DOWNLOAD_DIR=" + str(root / "Downloads"),
            )
            source = source.replace("profile=/var/lib/ladybird-ui/profile", "profile=" + str(root / "profile"))
            source = source.replace('xdpyinfo -display "$DISPLAY" >/dev/null', ":")
            source = source.replace("/usr/bin/systemd-notify --ready", str(notify) + " --ready")
            script = root / "start-browser"
            script.write_text(source)
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as listener:
                address = str(root / "notify.sock")
                listener.bind(address)
                listener.settimeout(8)
                environment = dict(
                    os.environ,
                    HOME=str(root),
                    NOTIFY_SOCKET=address,
                    CREDENTIALS_DIRECTORY=str(credentials),
                    LADYBIRD_EXECUTABLE=str(native),
                    LADYBIRD_PERMISSIONS_FILE=str(root / "policy.json"),
                )
                process = subprocess.Popen(
                    ["bash", str(script)],
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    start_new_session=True,
                )
                try:
                    message = listener.recv(4096)
                    self.assertIn(b"READY=1", message)
                    token = runtime / "token"
                    self.assertTrue(token.is_file(), "Readiness arrived before the native listener token existed")
                    self.assertEqual(token.read_text().strip(), "7" * 64)
                    guide = root / "profile/data/skills/ladybird-connector-guide/SKILL.md"
                    self.assertEqual(
                        guide.read_bytes(), (ROOT / "native-skills/ladybird-connector-guide/SKILL.md").read_bytes()
                    )
                    self.assertFalse(json.loads((root / "native-env.json").read_text())["has_notify_socket"])
                    stdout, stderr = process.communicate(timeout=8)
                    self.assertEqual(process.returncode, 0, stderr.decode())
                    self.assertNotIn(b"7" * 64, stdout + stderr)
                finally:
                    if process.poll() is None:
                        os.killpg(process.pid, signal.SIGTERM)
                    process.communicate(timeout=8)


if __name__ == "__main__":
    unittest.main()
