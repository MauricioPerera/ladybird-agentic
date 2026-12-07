"""Regression tests for App Mode packaging filesystem boundaries."""

import argparse
import json
import runpy
import stat
import tempfile
import unittest
import zipfile

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SCRIPT = runpy.run_path(str(Path(__file__).with_name("ladybird-app.py")))
cmd_package = SCRIPT["cmd_package"]
is_link_like = SCRIPT["_is_link_like"]


class LadybirdAppPackagingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.app = self.directory / "app"
        self.runtime = self.directory / "runtime"
        self.output = self.directory / "output"
        self.app.mkdir()
        (self.app / "ladybird-app.json").write_text(
            json.dumps({"name": "Packaging Test", "id": "packaging-test", "version": "1.2.3", "entry": "index.html"}),
            encoding="utf-8",
        )
        (self.app / "index.html").write_text("app-content", encoding="utf-8")
        (self.runtime / "bin").mkdir(parents=True)
        (self.runtime / "bin" / "Ladybird").write_text("runtime-content", encoding="utf-8")

    def package(self, *, archive=False):
        return cmd_package(
            argparse.Namespace(target=str(self.app), runtime=str(self.runtime), out=str(self.output), zip=archive)
        )

    def test_link_free_package_preserves_app_runtime_and_archive(self):
        self.assertEqual(self.package(archive=True), 0)
        bundle = self.output / "packaging-test"
        self.assertEqual((bundle / "app" / "index.html").read_text(encoding="utf-8"), "app-content")
        self.assertEqual((bundle / "runtime" / "bin" / "Ladybird").read_text(encoding="utf-8"), "runtime-content")
        with zipfile.ZipFile(self.output / "packaging-test-1.2.3.zip") as archive:
            self.assertIn("packaging-test/app/index.html", archive.namelist())
            self.assertIn("packaging-test/runtime/bin/Ladybird", archive.namelist())

    def test_app_and_runtime_links_outside_roots_are_rejected(self):
        outside_file = self.directory / "outside-secret"
        outside_directory = self.directory / "outside-directory"
        outside_file.write_text("secret", encoding="utf-8")
        outside_directory.mkdir()
        (outside_directory / "nested-secret").write_text("nested-secret", encoding="utf-8")

        cases = (
            (self.app / "linked-file", outside_file, False),
            (self.app / "linked-directory", outside_directory, True),
            (self.runtime / "bin" / "linked-file", outside_file, False),
            (self.runtime / "bin" / "linked-directory", outside_directory, True),
        )
        for link, target, target_is_directory in cases:
            with self.subTest(link=link):
                try:
                    link.symlink_to(target, target_is_directory=target_is_directory)
                except OSError as error:
                    self.skipTest(f"Creating symbolic links is unavailable: {error}")
                with self.assertRaisesRegex(ValueError, "symbolic link, junction, or reparse point"):
                    self.package(archive=True)
                link.unlink()
                self.assertFalse((self.output / "packaging-test-1.2.3.zip").exists())

    def test_windows_reparse_metadata_is_link_like(self):
        metadata = SimpleNamespace(st_mode=stat.S_IFREG, st_file_attributes=0x400)
        stat_module = is_link_like.__globals__["stat"]
        with patch.object(stat_module, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400, create=True):
            with patch.object(Path, "lstat", return_value=metadata):
                self.assertTrue(is_link_like(Path("reparse-entry")))

    def test_runtime_resource_symlink_ancestor_is_rejected(self):
        outside_share = self.directory / "outside-share"
        (outside_share / "Lagom").mkdir(parents=True)
        (outside_share / "Lagom" / "resource").write_text("secret", encoding="utf-8")
        try:
            (self.runtime / "share").symlink_to(outside_share, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"Creating symbolic links is unavailable: {error}")

        with self.assertRaisesRegex(ValueError, "path contains a symbolic link, junction, or reparse point"):
            self.package(archive=True)
        self.assertFalse((self.output / "packaging-test-1.2.3.zip").exists())


if __name__ == "__main__":
    unittest.main()
