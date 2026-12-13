import importlib.util
import json
import subprocess
import unittest

from importlib.machinery import SourceFileLoader
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "pdf_worker", Path(__file__).resolve().parents[1] / "unkernel-pdf/worker.py"
)
assert spec is not None and isinstance(spec.loader, SourceFileLoader)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class PdfWorkerTests(unittest.TestCase):
    def extract(self, *, visual=False, exit_code=0, stderr="", stdout="2:1\n", missing_output=False):
        def run(*_, **kwargs):
            values = [
                {"exit_code": exit_code, "stderr": stderr, "stdout": stdout},
                {"distro": "alpine", "network_enabled": False, "host_fs_enabled": False},
                {"content": "/9j/2Q==\n/9j/2Q==\n" if visual else "", "truncated": False},
                {"reset": True, "running": False},
            ]
            for identifier, value in enumerate(values, 1):
                result = {"isError": identifier == 3 and missing_output, "content": [{"text": json.dumps(value)}]}
                kwargs["stdout"].write(json.dumps({"id": identifier, "result": result}) + "\n")
            return subprocess.CompletedProcess([], 0)

        with patch.object(worker.subprocess, "run", side_effect=run):
            return worker.extract_pdf(b"%PDF-fixture", visual=visual)

    def test_recovered_scan_remains_explicitly_empty_text_and_can_be_read_visually(self):
        text = self.extract()
        self.assertTrue(text["recovered"])
        self.assertEqual(text["pages"], 2)
        self.assertFalse(text["has_text"])
        self.assertTrue(text["needs_vision"])
        visual = self.extract(visual=True)
        self.assertEqual(len(visual["page_images"]), 2)
        self.assertEqual(visual["sha256"], text["sha256"])
        self.assertFalse(visual["truncated"])

    def test_command_error_is_not_hidden_by_the_missing_output_file(self):
        with self.assertRaisesRegex(worker.PdfError, "recuperar la estructura"):
            self.extract(exit_code=21, stderr="pdf_structure_invalid", missing_output=True)

    def test_password_protection_is_not_bypassed_by_recovery(self):
        with self.assertRaisesRegex(worker.PdfError, "requiere contraseña"):
            self.extract(exit_code=20, stderr="pdf_password_required", missing_output=True)

    def test_invalid_page_metadata_cannot_be_reported_as_complete(self):
        with self.assertRaisesRegex(worker.PdfError, "número de páginas"):
            self.extract(stdout="2\n")
