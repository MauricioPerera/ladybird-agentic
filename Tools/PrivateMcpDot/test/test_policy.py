import hashlib
import importlib.util
import os
import tempfile
import threading
import unittest

from importlib.machinery import SourceFileLoader
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("LADYBIRD_PUBLIC_ORIGIN", "https://ladybird.example.test")


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / f"{name}.py")
    if spec is None or not isinstance(spec.loader, SourceFileLoader):
        raise ImportError(f"Could not load test subject {name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


policy = load("whatsapp_document_policy")
pairing = load("whatsapp_pairing_view")
gateway_module = load("whatsapp-read-mcp")


class DeploymentPolicyTests(unittest.TestCase):
    def test_continuous_document_grant_reads_different_pdfs_without_per_file_approval(self):
        fixture = b"%PDF-test"
        gateway = gateway_module.Gateway.__new__(gateway_module.Gateway)
        gateway.pdf_slot = threading.BoundedSemaphore()
        gateway.document_policy = policy
        gateway.document_approvals = policy.DocumentApprovals("https://ladybird.example.test")
        resolved = []

        def browser_result(method, args, **kwargs):
            self.assertEqual(kwargs["container_id"], "personal")
            if method == "resolve_pdf_identity":
                resolved.append(args["filename"])
                return {
                    "chat_id": "42@lid",
                    "message_id": args["filename"],
                    "sha256": hashlib.sha256(fixture).hexdigest(),
                }
            self.assertEqual(args["document"]["message_id"], args["filename"])
            return fixture

        gateway.browser_result = browser_result
        with (
            patch.object(gateway_module.agent_permission_policy, "documents_allowed", return_value=True),
            patch.object(
                gateway.document_approvals, "request", side_effect=AssertionError("Unexpected per-file approval")
            ),
            patch.object(gateway_module, "extract_pdf_in_unkernel", return_value={"pages": 2}),
        ):
            for filename in ("first.pdf", "second.pdf"):
                result = gateway.use_tool(
                    gateway_module.PDF_TOOL, {"container_id": "personal", "chat_name": "Fixture", "filename": filename}
                )
                self.assertEqual(result["pages"], 2)
        self.assertEqual(resolved, ["first.pdf", "second.pdf"])

    def test_skill_requires_work_on_whatsapp(self):
        skills = policy.ScopedSkills(ROOT / "skills")
        tab = {"url": "https://web.whatsapp.com/", "mcp_access_mode": "same_origin"}
        self.assertEqual([row["id"] for row in skills.matching("work", tab)], ["documentos-whatsapp"])
        self.assertEqual([row["id"] for row in skills.matching("personal", tab)], ["documentos-whatsapp"])
        skills.bindings[0]["container_id"] = "work"
        self.assertFalse(skills.matching("personal", tab))
        self.assertFalse(skills.matching("work", {**tab, "url": "https://mail.google.com/"}))
        self.assertFalse(skills.matching("work", {**tab, "mcp_access_mode": "blocked"}))

    def test_pdf_approval_is_bound_to_one_file_and_consumed_once(self):
        approvals = policy.DocumentApprovals("https://ladybird.example.test")
        target = ("personal", "fixture chat", "42@lid", "fixture.pdf", "read_pdf", {"message_id": "fixture-1"})
        with patch.object(policy.time, "monotonic", return_value=1000):
            first = approvals.request(target)["approval_id"]
            self.assertFalse(approvals.consume(first, target))
            approvals.portal(first, approve=True)
            self.assertFalse(approvals.consume(first, (*target[:3], "other.pdf", *target[4:])))
            self.assertFalse(approvals.consume(first, ("work", *target[1:])))
            self.assertTrue(approvals.consume(first, target))
            self.assertFalse(approvals.consume(first, target))
            second = approvals.request(target)["approval_id"]
            approvals.portal(second, approve=True)
        with patch.object(policy.time, "monotonic", return_value=1301):
            self.assertEqual(approvals.status(second)["status"], "expired")
            self.assertFalse(approvals.consume(second, target))

    def test_gateway_authorizes_only_the_resolved_document_and_verified_bytes(self):
        fixture = b"%PDF-1.7\\nfixture"
        document = {
            "chat_id": "42@lid",
            "message_id": "false_42@lid_fixture",
            "sha256": hashlib.sha256(fixture).hexdigest(),
        }
        gateway = gateway_module.Gateway.__new__(gateway_module.Gateway)
        gateway.pdf_slot = threading.BoundedSemaphore()
        gateway.document_policy = policy
        gateway.document_approvals = policy.DocumentApprovals("https://ladybird.example.test")
        requests = []
        downloaded = fixture

        def browser_result(method, args, **_):
            requests.append(method)
            if method == "resolve_pdf_identity":
                return dict(document)
            self.assertEqual(args["document"], document)
            self.assertEqual(args["chat_identity"], document["chat_id"])
            return downloaded

        gateway.browser_result = browser_result
        args = {"chat_name": "Fixture chat", "filename": "fixture.pdf"}
        tool = gateway_module.PDF_TOOL

        def approve(selection=args):
            identifier = gateway.use_tool(tool, selection)["approval_id"]
            gateway.document_approvals.portal(identifier, approve=True)
            return identifier

        with patch.object(gateway_module, "extract_pdf_in_unkernel", return_value={"pages": 1}) as extract:
            approved = approve()
            self.assertEqual(requests, ["resolve_pdf_identity"])
            self.assertEqual(gateway.use_tool(tool, {**args, "approval_id": approved})["pages"], 1)
            extract.assert_called_once_with(fixture)

            approved = approve()
            document["message_id"] = "false_42@lid_new"
            with self.assertRaisesRegex(gateway_module.ToolError, "aprobación no está vigente"):
                gateway.use_tool(tool, {**args, "approval_id": approved})
            self.assertEqual(requests.count(tool), 1)

            approved = approve()
            downloaded = b"%PDF-1.7\\nother fixture"
            with self.assertRaisesRegex(gateway_module.ToolError, "no corresponde"):
                gateway.use_tool(tool, {**args, "approval_id": approved})
            extract.assert_called_once_with(fixture)

            downloaded = fixture
            work = {**args, "container_id": "work"}
            approved = approve(work)
            self.assertEqual(gateway.document_approvals.portal(approved)["container_id"], "work")
            with self.assertRaisesRegex(gateway_module.ToolError, "aprobación no está vigente"):
                gateway.use_tool(tool, {**args, "approval_id": approved})
            self.assertEqual(gateway.use_tool(tool, {**work, "approval_id": approved})["container_id"], "work")
            self.assertEqual(extract.call_count, 2)

    def test_pairing_persists_only_a_stable_receipt(self):
        now = 1000
        state = "pairing"

        def capture(tab_id, generation, *, include_frame=True):
            self.assertEqual((tab_id, generation), (7, b"test"))
            return state, b"frame" if state == "pairing" and include_frame else None

        with tempfile.TemporaryDirectory() as temporary, patch.object(pairing.time, "monotonic", lambda: now):
            path = Path(temporary) / "receipts.sqlite"
            view = pairing.PairingView(capture, path)
            try:
                issued = view.issue(7, b"test")
                self.assertNotIn(issued["link_request_id"], issued["url"])
                self.assertEqual(view.completions(), [])
                cookie = view.claim(issued["url"].partition("#")[2]).split(";")[0].split("=")[1]
                self.assertEqual(view.frame(cookie), ("pairing", b"frame"))
                now += 2
                state = "linked"
                self.assertEqual(view.frame(cookie), ("waiting", None))
                self.assertEqual(view.completions(), [])
                now += 1
                state = "pairing"
                self.assertEqual(view.completions(), [])
                now += 1
                state = "linked"
                self.assertEqual(view.completions(), [])
                now += pairing.STABLE_SECONDS
                (receipt,) = view.completions()
                self.assertEqual(receipt["container_id"], "work")
                self.assertEqual(receipt["link_request_id"], issued["link_request_id"])
                self.assertEqual(view.frame(cookie), ("linked", None))
            finally:
                view.receipts.close()
            restarted = pairing.PairingView(capture, path)
            try:
                self.assertEqual(restarted.completions(), [receipt])
            finally:
                restarted.receipts.close()
