"""Checks fixed transfer sources and their migrations offline, not runtime E2E."""
import os
from contextlib import closing
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import unittest

REV = "833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc"
BASE = "https://github.com/MauricioPerera/ladybird-agentic/blob/" + REV + "/"
ROOT = Path(__file__).resolve().parents[2]


def source(path):
    env = {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1"}
    return subprocess.check_output(["git", "-c", "protocol.allow=never", "show", REV + ":" + path], cwd=ROOT, env=env, timeout=20).decode("utf-8")


class Transfers(unittest.TestCase):
    def test_schema_migrations_reopen_and_delete(self):
        code = source("Libraries/LibWebView/DownloadStore.cpp")
        migrations = re.findall(r'\.sql = R"#\((.*?)\)#"sv', code, re.S)
        self.assertEqual(len(migrations), 4)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "downloads.sqlite"
            with closing(sqlite3.connect(path)) as db:
                db.executescript(migrations[0])
                db.execute("INSERT INTO Downloads VALUES (?,?,?,?,?,?,?,?,?,?,?)", (7, "https://a", "https://a", "dest", "partial", 4096, "etag", "", '[{"start":0,"end":4095,"next":1024}]', 1, 2))
                db.commit()
                for migration in migrations[1:]:
                    db.executescript(migration)
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("SELECT id,total_size,can_restart_from_zero,may_replace_destination,same_site,top_level_navigation,safe_method FROM Downloads").fetchone(), (7, 4096, 0, 0, 1, 0, 0))
                db.execute("DELETE FROM Downloads WHERE id=?", (7,))
                db.commit()
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM Downloads").fetchone()[0], 0)

    def test_source_invariants(self):
        expectations = {
            "Libraries/LibWebView/DownloadSegmentation.h": ["maximum_connections { 4 }", "minimum_size_to_split { 8 * MiB }", "minimum_segment_size { 2 * MiB }"],
            "Libraries/LibWebView/FileDownloader.cpp": ["most_connections_we_are_willing_to_open = 16", "maximum_redirects = 20", "resume_rewind_margin = 1 * MiB", "maximum_stall_restarts = 4", "maximum_segment_retries = 5", "maximum_download_restarts = 1", "DownloadStatus::Paused", "DownloadStatus::Canceled", "forget_persisted_download(id)"],
            "UI/Qt/TabRecorder.h": ["batch_duration_seconds { 300 }", "fps { 30 }", "record_microphone { true }", "record_system_audio { true }"],
            "UI/Qt/TabRecorder.cpp": ["clamp<u32>(m_active_settings.fps, 10, 60)", "Native tab recording is currently only supported on Windows", "No active recording", "max_consecutive_write_errors = 10"],
            "Tests/LibWebView/TestFileDownloader.cpp": ["TEST_CASE(file_downloader)"],
            "Tests/LibWebView/TestDownloadStore.cpp": ["TEST_CASE(downloads_round_trip)", "TEST_CASE(a_download_with_unreadable_segments_is_skipped)", "TEST_CASE(a_database_left_at_an_older_schema_is_brought_forward)"],
            "Tests/LibWebView/TestDownloadSegmentation.cpp": ["TEST_CASE(range_validators)", "TEST_CASE(segments_tile_the_whole_file)"],
            "Tests/UI/Qt/TestTabRecorder.cpp": ["TEST_CASE(enumerate_microphones_and_select_in_menu)", "TEST_CASE(settings_persist_batch_duration_and_options)"],
        }
        for path, needles in expectations.items():
            code = source(path)
            for needle in needles:
                with self.subTest(path=path, needle=needle):
                    self.assertIn(needle, code)

    def test_evidence_links_and_coverage(self):
        doc = (ROOT / "knowledge/architecture/transferencias.md").read_text(encoding="utf-8")
        refs = re.findall(re.escape(BASE) + r"([^\s)#]+)#L(\d+)-L(\d+)", doc)
        self.assertGreaterEqual(len(refs), 15)
        for path, first, last in refs:
            with self.subTest(path=path, first=first):
                self.assertTrue(1 <= int(first) <= int(last) <= len(source(path).splitlines()))
        for phrase in ("no se reanuda automáticamente", "solo está implementado en Windows", "acredita una descarga o grabación extremo a extremo"):
            self.assertIn(phrase, doc)


if __name__ == "__main__":
    unittest.main()
