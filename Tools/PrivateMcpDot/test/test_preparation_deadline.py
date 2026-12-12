"""Deadline contracts using synthetic native events; not human-approval evidence."""

import unittest

from human_approval_relay import ApprovalRelay
from human_approval_relay import ProtocolError
from human_approval_relay import Reply
from test_human_approval_channel import Wire


class PreparationDeadlineContract(unittest.TestCase):
    def setUp(self):
        self.now = 1000
        self.wire = Wire()
        original_post = self.wire.post

        def native_post(action, payload):
            reply = original_post(action, payload)
            if action != "arm":
                return reply
            body = reply.data()
            body["expires_at_ms"] = 301000
            return Reply.json(reply.status, body)

        self.wire.post = native_post
        self.relay = ApprovalRelay(self.wire, "actor-fixture", clock_ms=lambda: self.now, human_authorized=lambda: True)
        self.addCleanup(self.relay.close)
        self.relay.start()
        self.surface = self.relay.arm(tab_id=23, container_id="qa", kind="upload_file", operation_scope="page")
        self.seq = 1

    def binding(self, expiry, *, paired=False):
        result = dict(
            binding_version=1,
            request_id="request-fixture",
            browser_generation="browser-fixture",
            **self.wire.expected,
            expires_at_ms=expiry,
            remote_eligible=True,
            dispatch_actor="actor-fixture",
            dispatch_correlation=self.relay.dispatch_correlation,
        )
        if paired:
            result["answer_id"] = 1
        return result

    def event(self, state, expiry, **fields):
        self.seq += 1
        self.relay.on_event(dict(seq=self.seq, state=state, lease_id="lease-fixture", expires_at_ms=expiry, **fields))

    def test_preparation_never_exposes_pixels_or_authorizes_input(self):
        self.assertEqual(self.relay.expires, 301000)
        self.assertIsNone(self.surface.capture()[1])
        self.assertFalse(self.surface.click((150, 150), (800, 600), "guessed"))
        self.assertEqual([name for name, _ in self.wire.calls], ["events", "arm"])

    def test_matched_narrows_preparation_to_the_native_pending_deadline(self):
        self.now = 49000
        self.event("matched", 109000, binding=self.binding(109000))
        self.assertEqual(self.relay.expires, 109000)
        self.assertIsNone(self.surface.capture()[1])
        self.event("paired", 109000, binding=self.binding(109000, paired=True))
        self.assertFalse(self.relay.closed.is_set())
        self.assertEqual(self.relay.expires, 109000)

    def test_matching_event_and_binding_must_have_the_same_expiry(self):
        self.now = 49000
        self.event("matched", 108000, binding=self.binding(109000))
        self.assertEqual(self.relay.terminal_reason, "invalid-frame")

    def test_pending_cannot_have_more_than_sixty_seconds(self):
        self.now = 49000
        self.event("matched", 109001, binding=self.binding(109001))
        self.assertEqual(self.relay.terminal_reason, "invalid-frame")

    def test_pending_cannot_extend_the_preparation_deadline(self):
        self.now = 290000
        self.event("matched", 310000, binding=self.binding(310000))
        self.assertEqual(self.relay.terminal_reason, "invalid-frame")

    def test_short_pending_is_not_renewed_by_pairing(self):
        self.event("matched", 2000, binding=self.binding(2000))
        self.assertEqual(self.relay.expires, 2000)
        self.event("paired", 2001, binding=self.binding(2001, paired=True))
        self.assertEqual(self.relay.terminal_reason, "invalid-frame")

    def test_expired_pending_cannot_dispatch_despite_live_preparation(self):
        self.event("matched", 2000, binding=self.binding(2000))
        self.now = 2000
        with self.assertRaises(ProtocolError):
            self.relay.dispatch_headers()
        self.assertIsNone(self.surface.capture()[1])

    def test_revocation_still_closes_preparation_without_a_pending(self):
        self.event("revoked", 301000)
        self.assertTrue(self.relay.closed.is_set())
        self.assertIsNone(self.surface.capture()[1])


if __name__ == "__main__":
    unittest.main()
