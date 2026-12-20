"""Exercise the materialized build without credentials, network, or user profiles."""
import importlib.util
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave

HERE = Path(__file__).resolve().parent
DEPLOY = HERE.parent / "PrivateMcpDot/Deployment"


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Voice(unittest.TestCase):
    def test_manifest_and_observer(self):
        verify = module("verify", DEPLOY / "verify.py")
        with tempfile.TemporaryDirectory() as tmp:
            for service in ("ladybird-voice", "ladybird-dot-forwarder",
                            "ladybird-folio-bridge", "ladybird-private-mcp-gateway"):
                for name, data in verify.expected(service, {k: b"fixture" for k in verify.KEYS}):
                    if name.endswith(".py"):
                        compile(data, name, "exec")
                    if service == "ladybird-dot-forwarder":
                        dest = Path(tmp) / name
                        dest.parent.mkdir(exist_ok=True, parents=True)
                        dest.write_bytes(data)
            shutil.copyfile(HERE / "voice.test.mjs", Path(tmp) / "voice.test.mjs")
            subprocess.run(["node", "--test", "voice.test.mjs"], cwd=tmp, check=True, timeout=30)

    @unittest.skipUnless(sys.platform == "linux", "Unix audio service")
    def test_pcm_limits(self):
        server = module("voice", DEPLOY / "sources/ladybird-voice/server.py")
        for channels, rate, count, valid in [(1, 16000, 10, True), (2, 16000, 10, False),
                                             (1, 44100, 10, False), (1, 16000, 0, False)]:
            buf = io.BytesIO()
            with wave.open(buf, "wb") as wav:
                wav.setparams((channels, 2, rate, 0, "NONE", ""))
                wav.writeframes(bytes(2 * count * channels))
            if valid:
                self.assertEqual(len(server.samples(buf.getvalue())), 2 * count)
                with self.assertRaises(ValueError):
                    server.samples(buf.getvalue()[:-1])
            else:
                with self.assertRaises(ValueError):
                    server.samples(buf.getvalue())

    @unittest.skipUnless(sys.platform == "linux", "Unix audio service")
    def test_missing_worker_returns_to_whisper(self):
        client = module("client", DEPLOY / "sources/ladybird-voice/client.py")
        with tempfile.TemporaryDirectory() as tmp:
            client.SOCKET = str(Path(tmp) / "absent.sock")
            self.assertEqual(client.transcribe(b""), "")


if __name__ == "__main__":
    unittest.main()
