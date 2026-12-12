"""One-tab human control contract, independent of site names and operator grants."""

import base64
import io
import sys
import threading
import time
import unittest

from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import Mock

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from generic_tab_review import SingleTabSurface
from generic_tab_review import open_review


class ReadyView:
    def phase(self, item: dict) -> str:
        return "ready"


class SingleTabReviewTests(unittest.TestCase):
    def setUp(self):
        self.row = {
            "id": 42,
            "container_id": "qa",
            "url": "https://arbitrary.example/login",
            "mcp_access_mode": "full",
            "agent_permission_mode": "read_only",
        }
        self.calls = []
        self.browser = SimpleNamespace(call=self.call, rpc=self.rpc, deadline=None)
        self.surface = SingleTabSurface(self.browser, "qa", 42, lambda: True, threading.Lock())
        self.surface.view = ReadyView()
        self.surface.item = {"closed": threading.Event()}
        self.guard = Mock(return_value=True)
        self.surface.guard = self.guard
        self.guard.check_input.return_value = True
        self.surface.viewport = (100, 80)
        out = io.BytesIO()
        Image.new("RGB", (100, 80), (30, 50, 70)).save(out, "PNG")
        self.png = out.getvalue()

    def call(self, name, **args):
        if name == "list_tabs":
            return {"tabs": [dict(self.row)]}
        self.calls.append((name, args))
        return {}

    def rpc(self, method, params):
        self.assertEqual(
            (method, params),
            ("tools/call", {"name": "take_screenshot", "arguments": {"tab_id": 42}}),
        )
        return {
            "content": [
                {
                    "type": "image",
                    "mimeType": "image/png",
                    "data": base64.b64encode(self.png).decode(),
                }
            ]
        }

    def test_arbitrary_web_origin_and_read_only_agent_support_human_capture(self):
        png, scope = self.surface.capture()
        self.assertEqual(png, self.png)
        self.assertEqual(scope, ("qa", 42, self.row["url"]))
        self.assertEqual(self.row["agent_permission_mode"], "read_only")

    def test_human_click_targets_only_bound_tab_and_revalidates_session(self):
        scope = ("qa", 42, self.row["url"])
        self.assertTrue(self.surface.click((40, 30), (100, 80), scope))
        self.assertEqual(self.calls, [("click", {"tab_id": 42, "x": 40, "y": 30, "click_count": 1})])
        self.guard.check_input.assert_called_once()

    def test_missing_human_session_cannot_click_or_type(self):
        self.surface.guard = None
        self.assertFalse(self.surface.click((1, 1), (100, 80), ("qa", 42, self.row["url"])))
        self.surface.paste("fictitious")
        self.surface.key(ord("x"), set())
        self.assertEqual(self.calls, [])

    def test_revoked_session_prevents_input(self):
        self.guard.check_input.return_value = False
        self.assertFalse(self.surface.click((1, 1), (100, 80), ("qa", 42, self.row["url"])))
        self.assertEqual(self.calls, [])

    def test_wrong_profile_or_browser_generation_returns_no_pixels(self):
        self.row["container_id"] = "unrelated"
        self.assertEqual(self.surface.capture(), (None, None))
        self.row["container_id"] = "qa"
        self.surface.current_browser = lambda: False
        self.assertEqual(self.surface.capture(), (None, None))

    def test_blocked_or_non_web_document_returns_no_pixels(self):
        for url in ["file:///etc/passwd", "about:settings", "ladybird://artifacts/x"]:
            self.row["url"] = url
            self.assertEqual(self.surface.capture(), (None, None))
        self.row["url"] = "https://arbitrary.example/login"
        self.row["agent_permission_mode"] = "blocked"
        self.assertEqual(self.surface.capture(), (None, None))

    def test_stale_frame_and_outside_coordinates_do_not_click(self):
        scope = ("qa", 42, self.row["url"])
        self.assertFalse(self.surface.click((100, 1), (100, 80), scope))
        self.assertFalse(self.surface.click((1, 1), (100, 80), ("qa", 41, self.row["url"])))
        self.row["url"] += "?new-document"
        self.assertFalse(self.surface.click((1, 1), (100, 80), scope))
        self.assertEqual(self.calls, [])

    def test_navigation_during_capture_does_not_mix_pixels(self):
        original = self.rpc

        def navigate(method, params):
            value = original(method, params)
            self.row["url"] += "?navigation"
            return value

        self.browser.rpc = navigate
        self.assertEqual(self.surface.capture(), (None, None))

    def test_shortcuts_cannot_switch_tabs_or_control_browser_chrome(self):
        for char in "ltwnr":
            self.surface.key(ord(char), {0xFFE3})
        self.surface.key(0xFF09, {0xFFE9})
        self.assertEqual(self.calls, [])

    def test_text_and_enter_go_to_web_tab_only(self):
        self.surface.paste("synthetic-user")
        self.surface.key(0xFF0D, set())
        self.assertEqual(
            self.calls,
            [
                (
                    "type_text",
                    {"tab_id": 42, "text": "synthetic-user", "use_keyboard": True},
                ),
                ("press_key", {"tab_id": 42, "key": "Enter"}),
            ],
        )

    def test_closed_lease_cannot_interact(self):
        assert self.surface.item is not None
        self.surface.item["closed"].set()
        self.surface.paste("synthetic")
        self.surface.wheel((1, 1), (100, 80), 1)
        self.surface.drag((1, 1), (2, 2), (100, 80))
        self.assertEqual(self.calls, [])


class HumanClaimTests(unittest.TestCase):
    def setUp(self):
        self.item = {"closed": threading.Event(), "expires": time.monotonic() + 600}
        self.surface: Optional[SingleTabSurface] = None
        self.cookie = None
        self.guard = Mock(return_value=True)
        self.view = SimpleNamespace(
            issue_lock=threading.RLock(),
            status=Mock(side_effect=[None, {"review_state": "ready"}]),
            ready=Mock(),
            end=Mock(),
            phase=lambda _: "ready",
            issue=self.issue,
        )
        self.factory = Mock(return_value=SimpleNamespace(current=Mock(), open_events=Mock(), close_events=Mock()))
        self.guard_factory = Mock(return_value=self.guard)
        self.gateway = SimpleNamespace(
            live_forms=self.view,
            lock=threading.Lock(),
            native_review_module=SimpleNamespace(human_cookie=lambda _: self.cookie),
            native_reviews=SimpleNamespace(session_factory=self.factory),
            human_relay_module=SimpleNamespace(
                HumanSessionGuard=SimpleNamespace(from_current=self.guard_factory),
                ProtocolError=ValueError,
            ),
        )
        row = {
            "id": 42,
            "container_id": "qa",
            "url": "https://arbitrary.example/login",
            "mcp_access_mode": "full",
        }
        self.browser = SimpleNamespace(call=lambda name, **_: {"tabs": [row]} if name == "list_tabs" else {})
        # Isolate this original human-session contract from the separately
        # tested native resource stream/lineage transport.
        open_review(self.gateway, self.browser, "qa", 42, lambda: True, surface_factory=SingleTabSurface)

    def tearDown(self):
        self.item["closed"].set()

    def issue(self, _, __, surface):
        self.surface = surface
        return self.item

    def test_link_alone_does_not_claim_authenticated_human_control(self):
        self.assertFalse(self.item["native_claim"](object()))
        self.factory.assert_not_called()

    def test_expired_human_session_fails_closed_without_consuming_control(self):
        self.cookie = "a" * 43
        self.guard_factory.side_effect = ValueError("Expired")
        self.assertFalse(self.item["native_claim"](object()))
        assert self.surface is not None
        self.assertIsNone(self.surface.guard)

    def test_claim_binds_existing_session_and_requires_same_cookie(self):
        self.cookie = "a" * 43
        self.assertTrue(self.item["native_claim"](object()))
        self.guard.watch_events.assert_called_once()
        self.assertTrue(self.item["native_authorized"](object()))
        self.cookie = "b" * 43
        self.assertFalse(self.item["native_authorized"](object()))
        self.cookie = "a" * 43
        self.guard.return_value = False
        self.assertFalse(self.item["native_authorized"](object()))

    def test_human_revocation_closes_the_same_view(self):
        self.cookie = "a" * 43
        self.assertTrue(self.item["native_claim"](object()))
        self.guard.on_revoke.call_args.args[0]()
        self.view.end.assert_called_once_with(self.item, "revoked")


if __name__ == "__main__":
    unittest.main()
