"""Exercise the real gateway HTTP handler; browser/rendering are declared doubles."""

import http.client
import importlib.util
import json
import threading
import time
import unittest

from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location(
    "review_gateway_contract", Path(__file__).resolve().parents[1] / "whatsapp-read-mcp.py"
)
assert spec is not None and isinstance(spec.loader, SourceFileLoader)
gateway_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway_module)


class GatewayReviewHTTPTests(unittest.TestCase):
    def setUp(self):
        self.row = dict(
            id=17,
            container_id="synthetic",
            url="https://arbitrary.example/login",
            mcp_access_mode="full",
            agent_permission_mode="read_only",
        )
        self.item = {"closed": threading.Event(), "expires": time.monotonic() + 60}
        self.calls = []
        self.status = None

        def call(name, **args):
            self.calls.append((name, args))
            return {"tabs": [self.row]} if name == "list_tabs" else {}

        browser = SimpleNamespace(call=call)
        self.gateway = gateway_module.Gateway.__new__(gateway_module.Gateway)
        self.gateway.connect = lambda: browser
        self.gateway.backend = browser
        self.gateway.client_token = "synthetic-private-token"
        self.gateway.document_approval_token = "synthetic-review-token"
        self.gateway.human_relay_module = SimpleNamespace(ProtocolError=ValueError)
        self.gateway.native_review_module = gateway_module.load_local_module("native_human_glue")
        self.gateway.lock = threading.Lock()
        self.gateway.live_forms = SimpleNamespace(
            issue_lock=threading.RLock(), status=lambda _: self.status, issue=self.issue, ready=lambda _: None
        )
        self.gateway.native_reviews = SimpleNamespace(open=self.native_open)
        self.server = gateway_module.GatewayServer(("127.0.0.1", 0), gateway_module.Handler)
        self.server.gateway = self.gateway
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def issue(self, _reference, _tab, surface):
        self.surface = surface
        self.status = {"review_state": "ready", "review_url": "https://own-instance.example/view/#synthetic"}
        return self.item

    def native_open(self, *_args, native_surface=None):
        self.assertIsNone(native_surface)
        return {"operationId": "native-fixture", "event": {"name": "fixture"}}

    def tearDown(self):
        self.item["closed"].set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def request(self, body):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        try:
            connection.request(
                "POST",
                "/internal/tab-review",
                body,
                {
                    "Host": "127.0.0.1:7331",
                    "Authorization": "Bearer synthetic-review-token",
                    "Content-Type": "application/json",
                },
            )
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def test_normal_review_reaches_generic_surface_and_native_operation_stays_separate(self):
        status, result = self.request(json.dumps(dict(action="open_tab_review", container_id="synthetic", tab_id=17)))
        self.assertEqual(status, 200)
        self.assertEqual(result["review_state"], "ready")
        self.assertEqual(self.surface.container, "synthetic")
        self.assertEqual(self.calls[-1], ("switch_tab", {"tab_id": 17}))
        self.assertFalse(self.item["native_claim"](SimpleNamespace(headers=SimpleNamespace(get_all=lambda *_: []))))
        status, result = self.request(
            json.dumps(
                dict(
                    action="open_tab_review",
                    container_id="synthetic",
                    tab_id=17,
                    approvalFor={"name": "call_page_tool"},
                )
            )
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["operationId"], "native-fixture")

    def test_malformed_scope_expired_and_unavailable_errors_do_not_publish_private_text(self):
        status, result = self.request("not-json")
        self.assertEqual((status, result["error"]["code"]), (400, "REVIEW_INVALID_REQUEST"))
        module = gateway_module.load_local_module("native_human_glue")
        cases = [
            (module.ReviewFailure("REVIEW_EXPIRED"), 410, "REVIEW_EXPIRED"),
            (module.ReviewFailure("REVIEW_CONFIGURATION_REQUIRED"), 503, "REVIEW_CONFIGURATION_REQUIRED"),
            (module.ReviewFailure("REVIEW_SCOPE_UNAVAILABLE"), 409, "REVIEW_SCOPE_UNAVAILABLE"),
            (ValueError("SECRET-URL-ARGUMENT"), 409, "REVIEW_STATE_CHANGED"),
            (OSError("SECRET-TOKEN"), 503, "REVIEW_UPSTREAM_UNAVAILABLE"),
        ]
        for error, expected_status, expected_code in cases:
            with self.subTest(code=expected_code):

                def fail(_request, failure=error):
                    raise failure

                self.gateway.native_review_request = fail
                status, result = self.request(json.dumps({"action": "open_tab_review"}))
                self.assertEqual((status, result["error"]["code"]), (expected_status, expected_code))
                self.assertFalse(result["error"]["retryable"])
                self.assertNotIn("SECRET", json.dumps(result))


if __name__ == "__main__":
    unittest.main()
