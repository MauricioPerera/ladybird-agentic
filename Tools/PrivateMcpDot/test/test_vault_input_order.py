"""Vault input contract; synthetic transport and barriers, no user browser."""

import struct
import threading
import unittest

from types import SimpleNamespace

from human_approval_relay import ApprovalRelay
from human_approval_relay import Reply
from tab_review_rfb import TabFramebuffer
from tab_review_rfb import TabSession
from test_human_approval_channel import Wire


class Guard:
    def __init__(self, check):
        self.check_input = check

    def __call__(self):
        return True


class VaultInputOrder(unittest.TestCase):
    def setUp(self):
        self.wire = Wire()
        self.wire.expected["kind"] = "vault_entry"
        self.relay = ApprovalRelay(self.wire, "fixture-actor", clock_ms=lambda: 1000, human_authorized=lambda: True)
        self.addCleanup(self.relay.close)
        self.relay.start()
        self.surface = self.relay.arm(tab_id=23, container_id="qa", kind="vault_entry", operation_scope="page")
        self.seq = 1
        self.serial = 1
        self.event_lock = threading.RLock()
        self.binding = dict(
            binding_version=1,
            request_id="fixture-request",
            browser_generation="fixture-browser",
            answer_id=1,
            **self.wire.expected,
            expires_at_ms=60000,
            remote_eligible=True,
            dispatch_actor="fixture-actor",
            dispatch_correlation=self.relay.dispatch_correlation,
        )
        self.event("paired", binding=self.binding)
        self.frame(1)
        self.assertTrue(self.relay.frame_published.wait(2))
        self.scope = self.surface.capture()[1]

    def event(self, state, **fields):
        with self.event_lock:
            self.seq += 1
            self.relay.on_event(
                dict(seq=self.seq, state=state, lease_id="lease-fixture", expires_at_ms=60000, **fields)
            )

    def frame(self, serial):
        self.wire.frame_reply.headers = [
            (key, str(serial) if key == "X-Ladybird-Frame-Serial" else value)
            for key, value in self.wire.frame_reply.headers
        ]
        self.event("frame", binding=self.binding, frame=dict(serial=serial, valid=True))

    def ack(self):
        self.serial += 1
        self.frame(self.serial)
        return Reply.json(
            200, dict(input_dispatched=True, interactive_input_dispatched=True, operation_success_not_asserted=True)
        )

    def test_fresh_delivered_frame_cannot_overtake_accepted_keys(self):
        first_entered, release_first = threading.Event(), threading.Event()
        second_check, release_check, finished = threading.Event(), threading.Event(), threading.Event()
        self.addCleanup(release_first.set)
        self.addCleanup(release_check.set)
        checks = 0
        seen = []

        def check():
            nonlocal checks
            checks += 1
            if checks == 2:
                second_check.set()
                self.assertTrue(release_check.wait(2))
            return True

        def post(payload):
            seen.append(payload["keysym"])
            if len(seen) == 1:
                first_entered.set()
                self.assertTrue(release_first.wait(2))
            reply = self.ack()
            if len(seen) == 4:
                finished.set()
            return reply

        self.relay.human_authorized = Guard(check)
        self.wire.post_click = post
        first = threading.Thread(target=lambda: self.surface.key_with_frame(ord("a"), set(), self.scope))
        first.start()
        self.assertTrue(first_entered.wait(2))
        self.assertTrue(self.surface.key_with_frame(ord("b"), set(), self.scope))
        self.assertTrue(self.surface.key_with_frame(ord("c"), set(), self.scope))
        release_first.set()
        first.join(2)
        self.assertTrue(second_check.wait(2))
        fresh_scope = self.surface.capture()[1]
        self.assertIsNotNone(fresh_scope)
        self.assertTrue(self.surface.key_with_frame(ord("d"), set(), fresh_scope))
        release_check.set()
        self.assertTrue(finished.wait(2), f"Incomplete ordered delivery: {seen}")
        self.assertEqual(seen, list(map(ord, "abcd")))

    def test_paint_during_session_validation_does_not_drop_an_undispatched_key(self):
        checked = False
        delivered = threading.Event()
        seen = []

        def check():
            nonlocal checked
            if not checked:
                checked = True
                self.event("invalidated", binding=self.binding)
                self.frame(2)
            return True

        def post(payload):
            seen.append(payload["keysym"])
            delivered.set()
            return Reply.json(200, dict(input_dispatched=True, operation_success_not_asserted=True))

        self.relay.human_authorized = Guard(check)
        self.wire.post_click = post
        self.assertTrue(self.surface.key_with_frame(ord("x"), set(), self.scope))
        self.assertTrue(delivered.wait(2))
        self.assertEqual(seen, [ord("x")])

    def test_foreign_scope_cannot_join_a_pending_fifo(self):
        with self.relay.lock:
            self.relay.continuation_scope = self.scope
            self.relay.input_continues = True
            self.relay.pending_inputs = [dict(input_type="key", keysym=ord("a"), shift=False)]
        self.assertFalse(self.surface.key_with_frame(ord("z"), set(), "foreign-frame"))
        self.assertEqual(len(self.relay.pending_inputs), 1)
        self.assertEqual([action for action, _ in self.wire.calls if action == "input"], [])

    def test_overflow_closes_instead_of_silently_truncating_typed_text(self):
        with self.relay.lock:
            self.relay.continuation_scope = self.scope
            self.relay.attempted = True
            self.relay.pending_inputs = [dict(input_type="key", keysym=ord("a"), shift=False)] * 64
        self.assertFalse(self.surface.key_with_frame(ord("z"), set(), self.scope))
        self.assertTrue(self.relay.closed.is_set())
        self.assertEqual(self.relay.pending_inputs, [])

    def test_expiry_during_validation_cannot_requeue_forever(self):
        def check():
            self.relay.clock_ms = lambda: 60000
            return True

        self.relay.human_authorized = Guard(check)
        self.assertFalse(self.surface.key_with_frame(ord("x"), set(), self.scope))
        self.assertTrue(self.relay.closed.is_set())
        self.assertEqual(self.relay.terminal_reason, "expired")
        self.assertEqual(self.relay.pending_inputs, [])
        self.assertFalse(self.relay.input_reserved)

    def test_uncertain_native_post_never_requeues_or_repeats(self):
        def post(_):
            raise TimeoutError("Synthetic transport loss")

        self.wire.post_click = post
        self.assertFalse(self.surface.key_with_frame(ord("x"), set(), self.scope))
        self.assertEqual(self.relay.terminal_reason, "input-unconfirmed")
        self.assertEqual(self.relay.pending_inputs, [])
        self.assertEqual(len([a for a, _ in self.wire.calls if a == "input"]), 1)

    def test_native_predispatch_rejection_waits_for_new_frame_and_preserves_fifo(self):
        dispatched = []
        finished = threading.Event()

        def post(payload):
            if payload["frame_serial"] == 1:
                return Reply.json(409, {"error": "Stale or invalid human frame/input"})
            dispatched.append(payload["keysym"])
            reply = self.ack()
            if len(dispatched) == 2:
                finished.set()
            return reply

        self.wire.post_click = post
        self.assertTrue(self.surface.key_with_frame(ord("a"), set(), self.scope))
        self.assertFalse(self.relay.closed.is_set())
        self.assertEqual(dispatched, [])
        self.assertTrue(self.surface.key_with_frame(ord("b"), set(), self.scope))
        self.assertEqual(len([a for a, _ in self.wire.calls if a == "input"]), 1)
        self.serial = 2
        self.frame(2)
        self.assertTrue(finished.wait(2))
        self.assertEqual(dispatched, [ord("a"), ord("b")])
        self.assertEqual(
            [payload["frame_serial"] for action, payload in self.wire.calls if action == "input"],
            [1, 2, 3],
        )

    def test_native_scoped_rejection_and_unknown_errors_never_requeue(self):
        for status, message in (
            (409, "Native scoped input rejected"),
            (500, "Stale or invalid human frame/input"),
            (409, "Unknown rejection"),
        ):
            with self.subTest(status=status, message=message):
                wire = Wire()
                wire.expected["kind"] = "vault_entry"
                relay = ApprovalRelay(wire, "fixture-actor", clock_ms=lambda: 1000, human_authorized=lambda: True)
                self.addCleanup(relay.close)
                # This case needs the same established binding/cache, not a new native lease.
                expected, binding, lease = self.relay.expected, self.relay.binding, self.relay.lease
                metadata = self.surface.metadata
                assert expected is not None and binding is not None and lease is not None and metadata is not None
                relay.expected = expected.copy()
                relay.binding = binding.copy()
                relay.lease = lease.copy()
                relay.stream = self.relay.stream
                relay.expires = self.relay.expires
                relay.surface.png = self.surface.png
                relay.surface.scope = self.surface.scope
                relay.surface.metadata = metadata.copy()
                wire.post_click = lambda _, status=status, message=message: Reply.json(status, {"error": message})
                self.assertFalse(relay.surface.key_with_frame(ord("x"), set(), relay.surface.scope))
                self.assertEqual(relay.terminal_reason, "input-rejected")
                self.assertEqual(relay.pending_inputs, [])
                self.assertEqual(len([a for a, _ in wire.calls if a == "input"]), 1)

    def test_stale_frame_proof_does_not_repeat_a_mouse_decision(self):
        self.wire.post_click = lambda _: Reply.json(409, {"error": "Stale or invalid human frame/input"})
        self.assertFalse(self.surface.click((150, 150), (800, 600), self.scope))
        self.assertEqual(self.relay.terminal_reason, "input-rejected")
        self.assertEqual(self.relay.pending_inputs, [])
        self.assertEqual(len([a for a, _ in self.wire.calls if a == "click"]), 1)

    def test_stale_frame_proof_does_not_repeat_a_text_commit(self):
        self.wire.post_click = lambda _: Reply.json(409, {"error": "Stale or invalid human frame/input"})
        self.assertFalse(self.surface.paste_with_frame("synthetic-only", self.scope))
        self.assertEqual(self.relay.terminal_reason, "input-rejected")
        self.assertEqual(self.relay.pending_inputs, [])
        self.assertEqual(len([a for a, _ in self.wire.calls if a == "input"]), 1)

    def test_revocation_during_a_known_predispatch_rejection_cannot_rearm_input(self):
        def post(_):
            self.event("revoked")
            return Reply.json(409, {"error": "Stale or invalid human frame/input"})

        self.wire.post_click = post
        self.assertFalse(self.surface.key_with_frame(ord("x"), set(), self.scope))
        self.assertEqual(self.relay.terminal_reason, "revoked")
        self.assertFalse(self.relay.input_continues)
        self.assertEqual(self.relay.pending_inputs, [])
        self.assertEqual(len([a for a, _ in self.wire.calls if a == "input"]), 1)

    def test_neutral_rfb_frame_keeps_only_the_existing_vault_key_continuation(self):
        frame = object.__new__(TabFramebuffer)
        frame.surface, frame.size, frame.stopped = self.surface, (800, 600), threading.Event()
        session = object.__new__(TabSession)
        session.server = frame
        data = bytearray()

        def receive(size):
            chunk = bytes(data[:size])
            del data[:size]
            return chunk

        session.request = SimpleNamespace(sendall=lambda _: None, recv=receive)
        session.modifiers = set()
        session.last_frame, session.tight_png, session.frame_scope = 0, True, None
        session.frame(0, 0, 800, 600)
        self.assertEqual(session.frame_scope, self.scope)
        with self.relay.lock:
            self.relay.continuation_scope = self.scope
            self.relay.attempted = True
        session.last_frame = 0
        session.frame(0, 0, 800, 600)
        self.assertIsNone(session.frame_scope, "Neutral pixels must not authorize a mouse click")
        data.extend(struct.pack(">BB2xI", 4, 1, ord("x")))
        with self.assertRaises(EOFError):
            session.loop()
        self.assertFalse(self.surface.click((150, 150), (800, 600), session.frame_scope))
        self.assertEqual(len(self.relay.pending_inputs), 1, "The real RFB reader dropped a typed key during input")
        self.relay.close()
        data.extend(struct.pack(">BB2xI", 4, 1, ord("y")))
        with self.assertRaises(EOFError):
            session.loop()
        self.assertEqual(self.relay.pending_inputs, [], "Closed leases must never retain keyboard authority")


if __name__ == "__main__":
    unittest.main()
