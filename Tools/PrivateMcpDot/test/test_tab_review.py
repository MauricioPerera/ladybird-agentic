import importlib.util
import re
import threading
import unittest

from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location(
    "tab_review_bridge", Path(__file__).resolve().parents[1] / "tab_review_bridge.py"
)
assert spec is not None and isinstance(spec.loader, SourceFileLoader)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class ReviewTests(unittest.TestCase):
    def test_requires_matching_profile_tab_and_page_permission(self):
        error = RuntimeError
        gateway = SimpleNamespace(linkedin_publication_module=SimpleNamespace(PublicationError=error))
        browser = SimpleNamespace(
            containers=lambda: [{"id": "personal"}, {"id": "work"}],
            tabs=lambda: [
                {
                    "id": 7,
                    "container_id": "personal",
                    "url": "https://www.linkedin.com/article/new/",
                    "mcp_access_mode": "read_only",
                },
            ],
        )
        with self.assertRaisesRegex(error, "perfil no está autorizado"):
            bridge.open_tab_review(gateway, browser, "missing", 7, lambda: True)
        with self.assertRaisesRegex(error, "no permite revisión"):
            bridge.open_tab_review(gateway, browser, "personal", 7, lambda: True)
        with self.assertRaisesRegex(error, "no permite revisión"):
            bridge.open_tab_review(gateway, browser, "personal", 8, lambda: True)
        with self.assertRaisesRegex(error, "no permite revisión"):
            bridge.open_tab_review(gateway, browser, "work", 7, lambda: True)

    def test_reuses_ready_review_without_changing_tab_content(self):
        calls = []
        gateway = SimpleNamespace(
            linkedin_publication_module=SimpleNamespace(PublicationError=RuntimeError),
            live_forms=SimpleNamespace(
                issue_lock=threading.RLock(),
                status=lambda _: {
                    "review_state": "ready",
                    "review_url": "https://example.test/review#fixture",
                },
            ),
        )
        browser = SimpleNamespace(
            containers=lambda: [{"id": "personal"}],
            tabs=lambda: [
                {
                    "id": 7,
                    "container_id": "personal",
                    "url": "https://www.linkedin.com/article/new/",
                    "mcp_access_mode": "same_origin",
                },
            ],
            call=lambda *a, **kw: calls.append((a, kw)),
        )
        result = bridge.open_tab_review(gateway, browser, "personal", 7, lambda: True)
        self.assertEqual(result["tab_id"], 7)
        self.assertEqual(result["container_id"], "personal")
        self.assertEqual(calls, [])

    def test_native_iframe_snapshot_pins_editor_and_publication_dialog(self):
        class Surface:
            def __init__(self, browser, tab, current_browser, allow_input):
                self.browser, self.tab = browser, tab
                self.current_browser, self.allow_input = current_browser, allow_input

        def element(role, text, x=0, y=0, width=100, height=40):
            return {
                "role": role,
                "text": text,
                "bounds": {"x": x, "y": y, "width": width, "height": height},
                "iframe": True,
            }

        editor = [
            element("button", "Autora de prueba Newsletter de prueba"),
            element("textbox", "Título", y=100),
            element("textbox", "Contenido", y=200),
            element("button", "Siguiente", x=200),
        ]
        snapshot = {"viewport": {"width": 600, "height": 400}, "elements": editor}
        gateway = SimpleNamespace(
            linkedin_tab_surface=SimpleNamespace(TabReviewSurface=Surface),
            linkedin_publication_module=SimpleNamespace(EDITOR_PATH=re.compile(r"/article/(?:new|edit/\d+)/?")),
        )
        browser = SimpleNamespace(
            tabs=lambda: [{"id": 7, "url": "https://www.linkedin.com/article/new/"}],
            call=lambda *a, **kw: snapshot,
        )
        view = bridge.linkedin_surface(gateway, browser, 7, lambda: True, lambda: True)
        self.assertEqual(view.inspect((10, 210))["action"], "edit")
        self.assertEqual(view.inspect((210, 10))["action"], "next")
        snapshot["elements"] = [element("button", "Publicar", x=200)]
        self.assertEqual(view.inspect((210, 10))["action"], "publish")
        fresh = bridge.linkedin_surface(gateway, browser, 7, lambda: True, lambda: True)
        self.assertIsNone(fresh.inspect((210, 10)))
        snapshot["elements"] = [element("textbox", "Un campo"), element("button", "Siguiente")]
        self.assertIsNone(fresh.inspect())
        snapshot["elements"] = [
            element("textbox", "Title"),
            element("textbox", "Body", y=200),
            element("button", "Next", x=200),
        ]
        self.assertEqual(fresh.inspect((10, 210))["action"], "edit")
