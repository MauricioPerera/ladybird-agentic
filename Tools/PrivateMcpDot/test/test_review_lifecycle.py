"""The original viewer keeps capabilities until consent and closes once."""

import io
import struct
import sys
import threading
import time
import unittest

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import live_form_view
import tab_review_rfb


class ReviewLifecycleTests(unittest.TestCase):
    def fixture(self):
        view = live_form_view.ReviewView("https://fixture.invalid", Mock())
        item = {
            "phase": "ready",
            "ticket": "t" * 43,
            "cookie": None,
            "expires": time.monotonic() + 60,
            "closed": threading.Event(),
            "viewed": threading.Event(),
            "relay": object(),
            "framebuffer": Mock(),
        }
        view.current = item
        stop = Mock()
        view.stop_relay = stop
        return view, item, stop

    def test_claim_info_is_non_consuming_and_reveals_nothing_for_invalid_ticket(self):
        view, item, stop = self.fixture()
        item["native_claim"] = Mock(return_value=True)
        self.assertIsNone(view.claim_info("x" * 43))
        self.assertEqual(view.claim_info("t" * 43), {"human_session_required": True})
        self.assertEqual(item["ticket"], "t" * 43)
        item["native_claim"].assert_not_called()

    def test_concurrent_claims_cannot_arm_twice(self):
        view, item, stop = self.fixture()
        entered, release = threading.Event(), threading.Event()

        def native(_handler):
            entered.set()
            self.assertTrue(release.wait(2))
            return True

        item["native_claim"] = Mock(side_effect=native)
        result = []
        first = threading.Thread(target=lambda: result.append(view.claim("t" * 43, object())))
        first.start()
        try:
            self.assertTrue(entered.wait(2))
            self.assertIsNone(view.claim("t" * 43, object()))
        finally:
            release.set()
            first.join(2)
        self.assertFalse(first.is_alive())
        self.assertIsNotNone(result[0])
        item["native_claim"].assert_called_once()

    def test_rejected_human_claim_keeps_original_ticket_for_authentication(self):
        view, item, stop = self.fixture()
        item["native_claim"] = Mock(return_value=False)
        self.assertIsNone(view.claim("t" * 43, object()))
        self.assertEqual(item["ticket"], "t" * 43)
        self.assertIsNone(item["cookie"])
        item["native_claim"].return_value = True
        self.assertIsNotNone(view.claim("t" * 43, object()))
        self.assertIsNone(item["ticket"])
        self.assertIsNone(view.claim("t" * 43, object()))
        self.assertEqual(item["native_claim"].call_count, 2)

    def test_simultaneous_close_has_one_cleanup_without_lock_during_io(self):
        view, item, stop = self.fixture()
        entered, release = threading.Event(), threading.Event()

        def cleanup(_relay):
            entered.set()
            self.assertTrue(release.wait(2))

        stop.side_effect = cleanup
        first = threading.Thread(target=view.end, args=(item, "closed"))
        first.start()
        self.assertTrue(entered.wait(2))
        second = threading.Thread(target=view.end, args=(item, "finished"))
        second.start()
        second.join(0.5)
        try:
            self.assertFalse(second.is_alive(), "Second close must not perform cleanup or wait on I/O")
        finally:
            release.set()
            first.join(2)
            second.join(2)
        self.assertFalse(first.is_alive())
        stop.assert_called_once()
        item["framebuffer"].close_view.assert_called_once()
        self.assertTrue(item["closed"].is_set())
        self.assertTrue(item["viewed"].is_set())

    def test_close_view_error_still_signals_completion_and_never_repeats_cleanup(self):
        view, item, stop = self.fixture()
        item["framebuffer"].close_view.side_effect = OSError("fixture cleanup failure")
        with self.assertRaises(OSError):
            view.end(item, "closed")
        self.assertTrue(item["closed"].is_set())
        self.assertTrue(item["viewed"].is_set())
        view.end(item, "closed")
        stop.assert_called_once()
        item["framebuffer"].close_view.assert_called_once()


class NativeFramebufferScopeTests(unittest.TestCase):
    def fixture(self, native=True):
        png = io.BytesIO()
        Image.new("RGB", (8, 6), (32, 64, 128)).save(png, "PNG")
        surface = SimpleNamespace(requires_full_frame=native, capture=lambda: (png.getvalue(), "native-frame-B"))
        framebuffer = object.__new__(tab_review_rfb.TabFramebuffer)
        framebuffer.size = (8, 6)
        framebuffer.surface = surface
        framebuffer.stopped = threading.Event()
        session = object.__new__(tab_review_rfb.TabSession)
        session.server = framebuffer
        session.request = SimpleNamespace(sendall=Mock())
        session.last_frame = 0
        session.tight_png = False
        session.frame_scope = "native-frame-A"
        return session

    def test_native_partial_request_delivers_complete_current_frame_before_authority(self):
        session = self.fixture()
        scopes_during_send = []
        writes = []
        session.request.sendall.side_effect = lambda data: (
            scopes_during_send.append(session.frame_scope),
            writes.append(data),
        )
        session.frame(6, 4, 1, 1)
        self.assertEqual(scopes_during_send, [None])
        _, _, count, x, y, width, height, encoding = struct.unpack(">BBHHHHHi", writes[0][:16])
        self.assertEqual((count, x, y, width, height, encoding), (1, 0, 0, 8, 6, 0))
        self.assertEqual(len(writes[0]), 16 + 8 * 6 * 4)
        self.assertEqual(session.frame_scope, "native-frame-B")

    def test_failed_frame_write_cannot_promote_or_retain_authority(self):
        session = self.fixture()
        session.request.sendall.side_effect = OSError("fixture disconnected")
        with self.assertRaises(OSError):
            session.frame(0, 0, 8, 6)
        self.assertIsNone(session.frame_scope)

    def test_ordinary_tab_keeps_partial_frame_optimization(self):
        session = self.fixture(False)
        session.frame(6, 4, 1, 1)
        packet = session.request.sendall.call_args.args[0]
        self.assertEqual(struct.unpack(">BBHHHHHi", packet[:16])[3:7], (6, 4, 1, 1))


if __name__ == "__main__":
    unittest.main()
