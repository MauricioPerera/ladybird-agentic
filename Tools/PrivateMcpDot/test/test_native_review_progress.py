"""Progress is cache-only metadata, never another input or approval authority."""

import sys
import threading
import unittest

from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import human_approval_relay as channel

from native_human_glue import DeferredApprovalSurface


class NativeReviewProgress(unittest.TestCase):
    def test_waiting_reviewing_and_updating_share_the_native_deadline(self):
        surface = DeferredApprovalSurface("https://fixture.invalid")
        self.assertEqual(surface.review_progress(), {"stage": "waiting"})
        relay = channel.ApprovalRelay(object(), "synthetic-actor", clock_ms=lambda: 1000)
        relay.expires = 61000
        surface.relay = relay
        self.assertEqual(surface.review_progress(), {"stage": "waiting"})
        relay.binding = {"private": "never-publish"}
        self.assertEqual(surface.review_progress(), {"stage": "updating", "remaining_ms": 60000})
        relay.surface.png = b"cached"
        relay.surface.scope = "secret-cap"
        self.assertEqual(surface.review_progress(), {"stage": "reviewing", "remaining_ms": 60000})
        relay.surface.invalidate()
        self.assertEqual(surface.review_progress(), {"stage": "updating", "remaining_ms": 60000})
        relay.closed.set()
        self.assertEqual(surface.review_progress(), {"stage": "closed"})

    def test_elapsed_deadline_is_zero_without_extending_the_native_lease(self):
        surface = DeferredApprovalSurface("https://fixture.invalid")
        relay = channel.ApprovalRelay(object(), "synthetic-actor", clock_ms=lambda: 2000)
        relay.binding = {}
        relay.expires = 1900
        surface.relay = relay
        self.assertEqual(surface.review_progress(), {"stage": "updating", "remaining_ms": 0})
        self.assertEqual(relay.expires, 1900)

    def test_progress_notifies_existing_view_without_holding_the_relay_lock(self):
        relay = channel.ApprovalRelay(object(), "synthetic-actor")
        calls = []

        def changed():
            # Another thread must be able to acquire the lock during the callback.
            acquired = threading.Event()

            def reader():
                with relay.lock:
                    acquired.set()

            thread = threading.Thread(target=reader)
            thread.start()
            calls.append(acquired.wait(1))
            thread.join(1)

        relay.on_status_changed = changed
        relay.notify_status_changed()
        self.assertEqual(calls, [True])


if __name__ == "__main__":
    unittest.main()
