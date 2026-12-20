"""Compare the service map with the sealed sources, never an instance."""
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import unittest


REV = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
ROOT = "Tools/PrivateMcpDot/"


class Services(unittest.TestCase):
    def test_manifest_and_documented_variants(self):
        raw = subprocess.check_output(["git", "archive", "--format=tar", REV, ROOT])
        page = Path("knowledge/data_models/servicios.md").read_text(encoding="utf8")
        with tarfile.open(fileobj=io.BytesIO(raw)) as tree:
            manifest = json.load(tree.extractfile(ROOT + "Deployment/sources.json"))
            self.assertEqual(set(manifest), {"codex-webhook", "ladybird-private-browser",
                             "ladybird-dot-forwarder", "ladybird-folio-bridge", "ladybird-private-mcp-gateway"})
            preamble, *sections = re.split(r"(?m)^## (.+)\n", page)
            headings = sections[::2]
            self.assertCountEqual(headings, manifest.keys())
            self.assertNotIn("| ", preamble)
            by_service = dict(zip(headings, sections[1::2]))
            total = 0
            for service, files in manifest.items():
                rows = [line for line in by_service[service].splitlines() if line.strip()]
                self.assertEqual(rows[:2], [
                    "| Servicio | Destino relativo | Fuente verificada |", "| --- | --- | --- |"])
                expected = []
                for dest, (src, digest) in files.items():
                    with self.subTest(service=service, file=dest):
                        data = tree.extractfile(ROOT + src).read()
                        self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
                        row = f"| {service} | {chr(96)}{dest}{chr(96)} | [{src}]("
                        expected.append(row + f"https://github.com/MauricioPerera/ladybird-agentic/blob/{REV}/{ROOT}{src}) |")
                        total += 1
                self.assertCountEqual(rows[2:], expected, service)
            self.assertEqual(total, 269)
            self.assertEqual(total, sum(line.startswith("| ") and " | [" in line for line in page.splitlines()))
