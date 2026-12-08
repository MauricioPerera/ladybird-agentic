import queue
import unittest

from human_approval_relay import ApprovalRelay
from human_approval_relay import HumanSessionGuard
from human_approval_relay import ProtocolError
from human_approval_relay import Reply


class SessionContract(unittest.TestCase):
    def setUp(self):
        self.now = 1000
        self.calls = 0
        self.reply = Reply(
            204, [("X-Ladybird-Human-Actor", "human_fixture"), ("X-Ladybird-Human-Expires", "43201000")], b""
        )

        def current():
            self.calls += 1
            return self.reply

        self.guard = HumanSessionGuard.from_current(current, clock_ms=lambda: self.now)
        self.events = queue.Queue()
        self.events.put(dict(state="authenticated", seq=1, actor="human_fixture", expires_at_ms=43201000))

        def stream():
            while True:
                value = self.events.get()
                if value is None:
                    return
                yield value

        self.guard.watch_events(stream, lambda: self.events.put(None))
        self.addCleanup(self.guard.close)

    def test_initial_actor_is_from_existing_human_session(self):
        self.assertEqual(self.guard.actor, "human_fixture")
        self.assertEqual(self.calls, 1)
        for _ in range(20):
            self.assertTrue(self.guard())
        self.assertEqual(self.calls, 1, "frame-cache check must not poll session endpoint")

    def test_input_revalidates_session_without_another_totp(self):
        self.assertTrue(self.guard.check_input())
        self.assertEqual(self.calls, 2)

    def test_logout_response_neutralizes_future_cache_and_input(self):
        self.reply = Reply(401, [], b"")
        self.assertFalse(self.guard.check_input())
        self.assertFalse(self.guard())

    def test_session_actor_cannot_be_retargeted(self):
        self.reply = Reply(
            204, [("X-Ladybird-Human-Actor", "human_other"), ("X-Ladybird-Human-Expires", "43201000")], b""
        )
        self.assertFalse(self.guard.check_input())
        self.assertEqual(self.guard.actor, "human_fixture")

    def test_known_expiry_needs_no_poll(self):
        self.now = 43201000
        self.assertFalse(self.guard())
        self.assertEqual(self.calls, 1)

    def test_existing_revoke_event_can_clear_cache_without_input_or_poll(self):
        self.guard.revoke()
        self.assertFalse(self.guard())
        self.assertEqual(self.calls, 1)

    def test_oauth_or_bearer_response_does_not_substitute_human_session(self):
        with self.assertRaises(ProtocolError):
            HumanSessionGuard.from_current(lambda: Reply.json(200, {"authenticated": True}), clock_ms=lambda: 1000)

    def test_duplicate_actor_header_cannot_choose_an_identity(self):
        reply = Reply(204, self.reply.headers + [("X-Ladybird-Human-Actor", "human_other")], b"")
        with self.assertRaises(ProtocolError):
            HumanSessionGuard.from_current(lambda: reply, clock_ms=lambda: 1000)

    def test_oauth_actor_cannot_replace_the_authenticated_human_actor(self):
        with self.assertRaises(ProtocolError):
            ApprovalRelay(None, "oauth-actor", human_authorized=self.guard)

    def test_status_204_alone_cannot_enable_a_human_surface(self):
        fresh = HumanSessionGuard.from_current(lambda: self.reply, clock_ms=lambda: self.now)
        self.assertFalse(fresh())

    def test_logout_event_removes_authority_without_polling(self):
        self.events.put(dict(state="revoked", seq=2, actor="human_fixture", expires_at_ms=43201000))
        self.assertTrue(self.guard.stopped.wait(2))
        self.assertFalse(self.guard())
        self.assertEqual(self.calls, 1)

    def test_gap_or_eof_never_retargets_or_reconnects_human_session(self):
        self.guard.on_session_event(dict(state="revoked", seq=4, actor="human_fixture", expires_at_ms=43201000))
        self.assertFalse(self.guard())
        self.assertEqual(self.guard.actor, "human_fixture")

    def test_wrong_actor_in_session_stream_never_enables_cache(self):
        fresh = HumanSessionGuard.from_current(lambda: self.reply, clock_ms=lambda: self.now)
        self.addCleanup(fresh.close)

        def events():
            yield dict(state="authenticated", seq=1, actor="human_other", expires_at_ms=43201000)

        with self.assertRaises(ProtocolError):
            fresh.watch_events(events)
        self.assertFalse(fresh())


if __name__ == "__main__":
    unittest.main()
