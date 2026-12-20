import hashlib
import importlib
import os
import sys
import tempfile
import threading
import unittest

from pathlib import Path
from unittest.mock import Mock
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
ORIGIN = "https://ladybird.example.test"
os.environ.setdefault("LADYBIRD_PUBLIC_ORIGIN", ORIGIN)
archive = importlib.import_module("attachment_archive")
policy = importlib.import_module("whatsapp_document_policy")
gateway_module = importlib.import_module("whatsapp-read-mcp")

PDF = b"%PDF-1.4 synthetic archive fixture"


class RecentMessagesTests(unittest.TestCase):
    def test_reader_revalidates_chat_before_returning_loaded_messages(self):
        browser = Mock()
        browser.whatsapp_tab.return_value = 7
        browser.header_matches.return_value = True
        browser.read_recent.return_value = {"mensajes": [{"tipo": "texto", "texto": "fixture"}]}
        with patch.object(gateway_module.time, "sleep"):
            result = gateway_module.Browser.read_chat(browser, "Fixture", 5, "42@lid")
        self.assertEqual(result, browser.read_recent.return_value)
        self.assertEqual(browser.check_shared_chat_identity.call_count, 2)
        browser.read_recent.assert_called_once_with(7, "Fixture", 5)
        browser.select_chat.assert_not_called()

    def test_reader_rejects_content_when_active_chat_changes(self):
        browser = Mock()
        browser.whatsapp_tab.return_value = 7
        browser.header_matches.return_value = True
        changed = gateway_module.ViewChanged("fixture")
        browser.check_shared_chat_identity.side_effect = [None, changed, changed, changed]
        with patch.object(gateway_module.time, "sleep"), self.assertRaises(gateway_module.ToolError):
            gateway_module.Browser.read_chat(browser, "Fixture", 5, "42@lid")
        browser.read_recent.assert_called_once_with(7, "Fixture", 5)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.database = Path(temporary.name) / "archive.sqlite3"
        self.archive = archive.AttachmentArchive(self.database, ORIGIN)

    def test_persistent_profile_scope_and_deduplication(self):
        first = self.archive.save("personal", "Ejemplo", "12@lid", "Guía.pdf", "application/pdf", "pdf", PDF)
        repeated = self.archive.save("personal", "Ejemplo", "12@lid", "Guía.pdf", "application/pdf", "pdf", PDF)
        other = self.archive.save("work", "Ejemplo", "12@lid", "Guía.pdf", "application/pdf", "pdf", PDF)
        self.archive.finish("personal", first["archive_id"], {"text": "Texto de prueba", "pages": 1})
        reopened = archive.AttachmentArchive(self.database, ORIGIN)
        self.assertEqual(first["archive_id"], repeated["archive_id"])
        self.assertNotEqual(first["archive_id"], other["archive_id"])
        entries = reopened.list("personal", "GUÍA", "pdf", 5, 0)["files"]
        self.assertEqual([first["archive_id"]], [row["archive_id"] for row in entries])
        self.assertNotIn("extraction", entries[0])
        self.assertIsNone(reopened.get("work", first["archive_id"]))
        entry = reopened.get("personal", first["archive_id"], derived=True)
        self.assertEqual(entry["extraction"]["text"], "Texto de prueba")

    def test_original_and_one_time_download(self):
        image = b"GIF89a synthetic bytes"
        saved = self.archive.save("work", "Ejemplo", None, "clip.gif", "image/gif", "image", image)
        with patch.object(archive.time, "monotonic", return_value=710):
            valid = self.archive.link("work", saved["archive_id"])["download_url"].partition("#")[2]
            expired = self.archive.link("work", saved["archive_id"])["download_url"].partition("#")[2]
            self.assertEqual(self.archive.download(valid), ("clip.gif", "image/gif", image))
            self.assertIsNone(self.archive.download(valid))
        with patch.object(archive.time, "monotonic", return_value=831):
            self.assertIsNone(self.archive.download(expired))

    def test_personal_approval_and_retry_from_original_with_browser_unavailable(self):
        gateway = gateway_module.Gateway.__new__(gateway_module.Gateway)
        gateway.archive = self.archive
        gateway.document_policy = policy
        gateway.document_approvals = policy.DocumentApprovals(ORIGIN)
        document = {
            "chat_id": "12@lid",
            "message_id": "false_12@lid_fixture",
            "sha256": hashlib.sha256(PDF).hexdigest(),
        }
        downloaded = PDF

        def browser_result(method, selection, **_):
            if method == "resolve_pdf_identity":
                return dict(document)
            self.assertEqual(selection["document"], document)
            return downloaded, "application/pdf", "Guía.pdf", "pdf"

        gateway.browser_result = Mock(side_effect=browser_result)
        gateway.pdf_slot = threading.Lock()
        gateway.transcription_slot = threading.Lock()

        args = {"chat_name": "Ejemplo", "chat_identity": "12@lid", "kind": "pdf", "filename": "Guía.pdf"}
        challenge = gateway.archive_tool(gateway_module.ARCHIVE_ADD, args, "personal")
        self.assertEqual([call.args[0] for call in gateway.browser_result.call_args_list], ["resolve_pdf_identity"])
        approval_id = challenge["approval_id"]
        self.assertEqual(gateway.document_approvals.portal(approval_id, approve=True)["operation"], "save_archive")
        with patch.object(gateway_module, "extract_pdf_in_unkernel", side_effect=gateway_module.ToolError("fixture")):
            saved = gateway.archive_tool(gateway_module.ARCHIVE_ADD, {**args, "approval_id": approval_id}, "personal")
        self.assertEqual(saved["processing_status"], "failed")
        self.assertEqual(
            [call.args[0] for call in gateway.browser_result.call_args_list],
            ["resolve_pdf_identity", "resolve_pdf_identity", gateway_module.ARCHIVE_ADD],
        )

        challenge = gateway.archive_tool(gateway_module.ARCHIVE_ADD, args, "personal")
        changed_id = challenge["approval_id"]
        self.assertTrue(gateway.document_approvals.portal(changed_id, approve=True)["approved"])
        downloaded = b"%PDF-1.4 another synthetic archive fixture"
        with self.assertRaisesRegex(gateway_module.ToolError, "no corresponde"):
            gateway.archive_tool(gateway_module.ARCHIVE_ADD, {**args, "approval_id": changed_id}, "personal")

        gateway.browser_result = Mock(side_effect=AssertionError("The archive must work offline"))
        archive_id = saved["archive_id"]
        (metadata,) = gateway.archive_tool(gateway_module.ARCHIVE_LIST, {}, "personal")["files"]
        self.assertEqual(metadata["archive_id"], archive_id)
        read_args = {"archive_id": archive_id, "mode": "text"}
        read_id = gateway.archive_tool(gateway_module.ARCHIVE_READ, read_args, "personal")["approval_id"]
        self.assertNotEqual(read_id, approval_id)
        gateway.document_approvals.portal(read_id, approve=True)
        blocked = gateway.archive_tool(
            gateway_module.ARCHIVE_READ,
            {"archive_id": archive_id, "mode": "download", "approval_id": read_id},
            "personal",
        )
        self.assertNotEqual(blocked["approval_id"], read_id)
        with patch.object(
            gateway_module, "extract_pdf_in_unkernel", return_value={"text": "Guía de prueba"}
        ) as extract:
            text = gateway.archive_tool(gateway_module.ARCHIVE_READ, {**read_args, "approval_id": read_id}, "personal")
        extract.assert_called_once_with(PDF)
        self.assertEqual(text["extraction"]["text"], "Guía de prueba")
        gateway.browser_result.assert_not_called()
