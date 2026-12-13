"""Contract-v1 tests. All native events/HTTP replies here are synthetic."""

import copy
import queue
import threading
import unittest

from typing import Callable
from typing import Optional

from human_approval_fixture import neutral_png
from human_approval_relay import ApprovalRelay
from human_approval_relay import ProtocolError
from human_approval_relay import Reply


class Wire:
    def __init__(self):
        self.events = queue.Queue()
        self.events.put({"state": "channel", "seq": 1, "stream_id": "stream-fixture"})
        self.calls = []
        self.expected = dict(
            tab_id=23,
            container_id="qa",
            origin="https://qa.invalid",
            page_url="https://qa.invalid/kit",
            document_namespace_id=4,
            document_local_id=8,
            kind="upload_file",
            operation_scope="page",
        )
        self.armed = False
        self.block_frame: Optional[threading.Event] = None
        self.frame_started = threading.Event()
        self.frame_done = threading.Event()
        self.post_click: Optional[Callable[..., Reply]] = None
        self.frame_reply = Reply(
            200,
            [
                ("Content-Type", "image/png"),
                ("X-Ladybird-Frame-Serial", "1"),
                ("X-Ladybird-Surface-Generation", "surface-1"),
                ("X-Ladybird-Frame-Cap", "frame-cap-1"),
                ("X-Ladybird-Dialog-Rect", "100,100,400,200"),
            ],
            neutral_png(800, 600),
        )

    def open_events(self):
        self.calls.append(("events", None))
        while True:
            value = self.events.get()
            if value is None:
                return
            yield value

    def close_events(self):
        self.events.put(None)

    def post(self, action, payload):
        self.calls.append((action, copy.deepcopy(payload)))
        if action == "arm":
            self.armed = True
            return Reply.json(
                201,
                dict(
                    state="armed",
                    lease_id="lease-fixture",
                    lease_cap="lease-cap",
                    expected_scope=self.expected,
                    expires_at_ms=60000,
                ),
            )
        if action in ("click", "input"):
            if self.post_click:
                return self.post_click(payload)
            return Reply.json(200, dict(input_dispatched=True, operation_success_not_asserted=True))
        return Reply.json(200, dict(closed=True))

    def frame(self, credentials):
        self.calls.append(("frame", copy.deepcopy(credentials)))
        self.frame_started.set()
        if self.block_frame:
            self.block_frame.wait(2)
        self.frame_done.set()
        return self.frame_reply


class RelayContract(unittest.TestCase):
    def setUp(self):
        self.wire = Wire()
        self.now = 1000
        self.relay = ApprovalRelay(self.wire, "actor-fixture", clock_ms=lambda: self.now, human_authorized=lambda: True)
        self.addCleanup(self.relay.close)
        self.relay.start()
        self.surface = self.relay.arm(tab_id=23, container_id="qa", kind="upload_file", operation_scope="page")
        self.seq = 1

    def binding(self):
        return dict(
            binding_version=1,
            request_id="request-fixture",
            browser_generation="browser-fixture",
            answer_id=1,
            **self.wire.expected,
            expires_at_ms=60000,
            remote_eligible=True,
            dispatch_actor="actor-fixture",
            dispatch_correlation=self.relay.dispatch_correlation,
        )

    def event(self, state, **fields):
        self.seq += 1
        value = dict(seq=self.seq, state=state, lease_id="lease-fixture", expires_at_ms=60000, **fields)
        self.relay.on_event(value)

    def paired(self):
        self.event("paired", binding=self.binding())

    def image(self):
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(
                serial=1, surface_generation="surface-1", valid=True, terminal=False, dialog_rect=[100, 100, 400, 200]
            ),
        )
        self.assertTrue(self.relay.frame_published.wait(2), "frame never published")
        return self.surface.capture()[1]

    def test_sse_is_opened_before_arm_and_headers_are_not_model_arguments(self):
        self.assertEqual([c[0] for c in self.wire.calls], ["events", "arm"])
        headers = self.relay.dispatch_headers()
        self.assertEqual(set(headers), {"X-Ladybird-Dispatch-Correlation", "X-Ladybird-Dispatch-Actor"})
        self.assertEqual(headers["X-Ladybird-Dispatch-Actor"], "actor-fixture")
        self.assertGreaterEqual(len(headers["X-Ladybird-Dispatch-Correlation"]), 43)
        self.assertIsNone(self.surface.capture()[1])

    def test_capture_is_only_local_cache_and_never_reads_native_frame(self):
        scope = self.image()
        before = len(self.wire.calls)
        for _ in range(20):
            self.assertEqual(self.surface.capture()[1], scope)
        self.assertEqual(len(self.wire.calls), before)

    def test_ack_does_not_imply_native_decision_or_tool_success(self):
        scope = self.image()
        self.assertTrue(self.surface.click((150, 150), (800, 600), scope, 1))
        self.assertEqual(self.relay.input_ack, "dispatched")
        self.assertIsNone(self.relay.native_decision)
        self.assertIsNone(self.relay.tool_result)
        self.event("decision-approved", binding=self.binding())
        self.assertTrue(self.relay.native_decision)
        self.assertIsNone(self.relay.tool_result)
        self.relay.record_tool_result({"isError": True, "message": "synthetic upload failed"})
        result = self.relay.tool_result
        assert isinstance(result, dict)
        self.assertTrue(result["isError"])

    def test_native_navigation_ack_allows_only_a_fresh_painted_frame(self):
        scope = self.image()
        self.relay.frame_published.clear()

        def navigate(_payload):
            self.wire.frame_reply.headers = [
                (key, "2" if key == "X-Ladybird-Frame-Serial" else value)
                for key, value in self.wire.frame_reply.headers
            ]
            # The paint crosses the HTTP ACK. It must not be dropped or make
            # the previous capability usable a second time.
            self.event("frame", binding=self.binding(), frame=dict(serial=2, valid=True))
            self.assertIsNone(self.surface.capture()[1])
            return Reply.json(
                200, dict(input_dispatched=True, navigation_dispatched=True, operation_success_not_asserted=True)
            )

        self.wire.post_click = navigate
        self.assertTrue(self.surface.click((150, 150), (800, 600), scope))
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope))
        self.assertTrue(self.relay.frame_published.wait(2))
        fresh = self.surface.capture()[1]
        self.assertIsNotNone(fresh)
        self.assertNotEqual(fresh, scope)
        self.wire.post_click = None  # The next input is the one decision.
        self.assertTrue(self.surface.click((150, 150), (800, 600), fresh))
        self.assertFalse(self.surface.click((150, 150), (800, 600), fresh))
        self.assertIsNone(self.relay.native_decision)

    def test_vault_input_is_scoped_to_delivered_pixels_and_never_global_keyboard(self):
        self.relay.close()
        self.wire = Wire()
        self.wire.expected["kind"] = "vault_entry"
        self.relay = ApprovalRelay(self.wire, "actor-fixture", clock_ms=lambda: self.now, human_authorized=lambda: True)
        self.addCleanup(self.relay.close)
        self.relay.start()
        self.surface = self.relay.arm(tab_id=23, container_id="qa", kind="vault_entry", operation_scope="page")
        self.seq = 1
        scope = self.image()
        self.assertFalse(self.surface.key(0xFF0D, set()))
        self.assertFalse(self.surface.key_with_frame(ord("x"), {0xFFE3}, scope))
        self.assertFalse(self.surface.key_with_frame(ord("x"), set(), "other-frame"))
        self.assertFalse(self.surface.paste_with_frame("synthetic-only", None))
        self.assertTrue(self.surface.paste_with_frame("synthetic-only", scope))
        inputs = [payload for action, payload in self.wire.calls if action == "input"]
        self.assertEqual(len(inputs), 1)
        self.assertEqual(inputs[0]["input_type"], "text")
        self.assertEqual(inputs[0]["text"], "synthetic-only")
        self.assertEqual(inputs[0]["frame_serial"], 1)
        self.assertFalse(self.surface.paste_with_frame("another", scope))

    def test_dialog_decisions_never_enable_the_vault_input_channel(self):
        scope = self.image()
        self.assertFalse(self.surface.key_with_frame(ord("x"), set(), scope))
        self.assertFalse(self.surface.paste_with_frame("synthetic", scope))
        self.assertFalse(self.surface.wheel_with_frame((150, 150), (800, 600), 1, scope))
        self.assertEqual(len([1 for action, _ in self.wire.calls if action == "input"]), 0)
        self.assertTrue(self.surface.click((150, 150), (800, 600), scope))

    def test_rapid_vault_keys_are_distinct_ordered_inputs_with_fresh_native_caps(self):
        self.relay.close()
        self.wire = Wire()
        self.wire.expected["kind"] = "vault_entry"
        self.relay = ApprovalRelay(self.wire, "actor-fixture", clock_ms=lambda: self.now, human_authorized=lambda: True)
        self.addCleanup(self.relay.close)
        self.relay.start()
        self.surface = self.relay.arm(tab_id=23, container_id="qa", kind="vault_entry", operation_scope="page")
        self.seq = 1
        scope = self.image()
        entered = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        seen = []

        def native_input(payload):
            seen.append((payload["keysym"], payload["frame_serial"]))
            if len(seen) == 1:
                entered.set()
                self.assertTrue(release.wait(2))
            serial = len(seen) + 1
            self.wire.frame_reply.headers = [
                (key, str(serial) if key == "X-Ladybird-Frame-Serial" else value)
                for key, value in self.wire.frame_reply.headers
            ]
            self.event("frame", binding=self.binding(), frame=dict(serial=serial, valid=True))
            if len(seen) == 3:
                finished.set()
            return Reply.json(
                200, dict(input_dispatched=True, interactive_input_dispatched=True, operation_success_not_asserted=True)
            )

        self.wire.post_click = native_input
        first = threading.Thread(target=lambda: self.surface.key_with_frame(ord("a"), set(), scope))
        first.start()
        self.assertTrue(entered.wait(2))
        self.assertTrue(self.surface.key_with_frame(ord("b"), set(), scope))
        self.assertTrue(self.surface.key_with_frame(ord("c"), set(), scope))
        self.assertFalse(self.surface.key_with_frame(ord("z"), set(), "foreign-frame"))
        release.set()
        first.join(2)
        self.assertTrue(finished.wait(2))
        self.assertEqual(seen, [(ord("a"), 1), (ord("b"), 2), (ord("c"), 3)])
        self.assertEqual(self.relay.pending_inputs, [])

    def test_click_uses_headers_from_the_same_get_not_older_sse_metadata(self):
        self.wire.frame_reply = Reply(
            200,
            [
                (k, "7" if k == "X-Ladybird-Frame-Serial" else "cap-7" if k == "X-Ladybird-Frame-Cap" else v)
                for k, v in self.wire.frame_reply.headers
            ],
            self.wire.frame_reply.body,
        )
        scope = self.image()
        self.assertTrue(self.surface.click((150, 150), (800, 600), scope))
        sent = [p for a, p in self.wire.calls if a == "click"][0]
        self.assertEqual(sent["frame_serial"], 7)
        self.assertEqual(sent["frame_cap"], "cap-7")
        self.assertNotIn("binding", sent)

    def test_transient_invalidation_removes_old_scope_but_allows_new_event(self):
        old = self.image()
        self.event("invalidated", binding=self.binding())
        self.assertIsNone(self.surface.capture()[1])
        self.assertFalse(self.surface.click((150, 150), (800, 600), old))
        self.relay.frame_published.clear()
        # The synthetic native cache must advance with the new frame event.
        # Returning serial 1 after event 2 is separately tested as stale input.
        self.wire.frame_reply.headers = [
            (k, "2" if k == "X-Ladybird-Frame-Serial" else v) for k, v in self.wire.frame_reply.headers
        ]
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=2, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.relay.frame_published.wait(2))
        self.assertIsNotNone(self.surface.capture()[1])

    def test_409_keeps_neutral_without_retry_or_poll(self):
        self.wire.frame_reply = Reply.json(409, {"error": "invalidated"})
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=1, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.relay.frame_processed.wait(2))
        self.assertIsNone(self.surface.capture()[1])
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "frame"]), 1)
        self.assertIsNone(self.relay.terminal_reason)

    def test_gap_duplicate_unknown_or_eof_revokes_cache(self):
        self.image()
        self.relay.on_event(dict(seq=self.seq + 2, state="invalidated", lease_id="lease-fixture", expires_at_ms=60000))
        self.assertEqual(self.relay.terminal_reason, "channel-closed")
        self.assertIsNone(self.surface.capture()[1])

    def test_eof_never_reconnects_or_rearms(self):
        self.image()
        self.wire.close_events()
        self.assertTrue(self.relay.closed.wait(2))
        self.assertIsNone(self.surface.capture()[1])
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "events"]), 1)
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "arm"]), 1)

    def test_foreign_binding_or_correlation_never_publishes(self):
        bad = self.binding()
        bad["dispatch_correlation"] = "x" * 43
        self.event("paired", binding=bad)
        self.assertIsNotNone(self.relay.terminal_reason)
        self.assertIsNone(self.surface.capture()[1])

    def test_native_expiry_closes_even_if_socket_has_not_yet_sent_terminal(self):
        scope = self.image()
        self.now = 60000
        self.assertIsNone(self.surface.capture()[1])
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope))

    def test_timeout_click_is_attempted_only_once_even_after_new_frame(self):
        scope = self.image()

        def timeout(payload):
            raise TimeoutError("synthetic")

        self.wire.post_click = timeout
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope))
        self.assertEqual(self.relay.input_ack, "unconfirmed")
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope))
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "click"]), 1)

    def test_wrong_scope_before_arm_dispatch_and_missing_native_expiry_fail(self):
        other = ApprovalRelay(Wire(), "other-actor", clock_ms=lambda: 1000)
        self.addCleanup(other.close)
        with self.assertRaises(ProtocolError):
            other.dispatch_headers()
        other.start()
        original = other.transport.post

        def missing(action, payload):
            reply = original(action, payload)
            body = reply.data()
            body.pop("expires_at_ms", None)
            return Reply.json(reply.status, body)

        other.transport.post = missing
        with self.assertRaises(ProtocolError):
            other.arm(tab_id=23, container_id="qa", kind="upload_file", operation_scope="page")
        self.assertIsNotNone(other.terminal_reason)

    def test_keyboard_paste_drag_wheel_and_outside_click_never_dispatch(self):
        scope = self.image()
        self.assertFalse(self.surface.key(0xFF0D, set()))
        self.assertFalse(self.surface.key(ord("l"), {0xFFE3}))
        self.assertFalse(self.surface.paste("synthetic"))
        self.assertFalse(self.surface.drag((150, 150), (200, 200), (800, 600)))
        self.assertFalse(self.surface.wheel((150, 150), (800, 600), 1))
        self.assertFalse(self.surface.click((0, 0), (800, 600), scope))
        self.assertFalse(self.surface.click((150, 150), (1600, 1200), scope))
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope, 2))
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "click"]), 0)

    def test_ticket_alone_never_authorizes_human_pixels_or_input(self):
        self.image()
        self.relay.human_authorized = lambda: False
        self.assertIsNone(self.surface.capture()[1])
        self.assertFalse(self.surface.click((150, 150), (800, 600), "agent-knows-ticket"))
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "click"]), 0)

    def test_human_session_revoked_between_frame_and_click(self):
        scope = self.image()
        self.relay.human_authorized = lambda: False
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope))
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "click"]), 0)

    def test_invalidation_during_get_discards_old_pixels_until_a_new_frame_event(self):
        self.wire.block_frame = threading.Event()
        self.addCleanup(self.wire.block_frame.set)
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=1, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.wire.frame_started.wait(2))
        self.event("invalidated", binding=self.binding())
        self.wire.block_frame.set()
        self.assertTrue(self.relay.frame_processed.wait(2))
        self.assertIsNone(self.surface.capture()[1])
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "frame"]), 1)

    def test_close_sends_native_close_while_event_stream_is_still_live(self):
        original = self.wire.close_events
        disconnected = threading.Event()

        def disconnect():
            disconnected.set()
            original()

        self.wire.close_events = disconnect
        post = self.wire.post

        def require_live(action, payload):
            if action == "close":
                self.assertFalse(disconnected.is_set(), "close after SSE disconnect")
            return post(action, payload)

        self.wire.post = require_live
        self.relay.close()
        self.assertTrue(disconnected.is_set())

    def test_matched_request_cannot_be_replaced_by_a_different_paired_pending(self):
        matched = self.binding()
        matched.pop("answer_id")
        self.event("matched", binding=matched)
        paired = self.binding()
        paired["request_id"] = "another-request"
        self.event("paired", binding=paired)
        self.assertIsNotNone(self.relay.terminal_reason)

    def test_malformed_or_duplicate_events_fail_closed(self):
        self.image()
        self.relay.on_event(dict(seq=self.seq, state="invalidated", lease_id="lease-fixture", expires_at_ms=60000))
        self.assertEqual(self.relay.terminal_reason, "channel-closed")
        self.assertIsNone(self.surface.capture()[1])

    def test_404_frame_is_neutral_and_waits_for_an_event(self):
        self.wire.frame_reply = Reply.json(404, {"error": "not ready"})
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=1, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.relay.frame_processed.wait(2))
        self.assertIsNone(self.surface.capture()[1])
        self.assertIsNone(self.relay.terminal_reason)

    def test_only_one_concurrent_click_can_leave_the_relay(self):
        scope = self.image()
        gate = threading.Event()
        entered = threading.Event()

        def click(payload):
            entered.set()
            gate.wait(2)
            return Reply.json(200, dict(input_dispatched=True, operation_success_not_asserted=True))

        self.wire.post_click = click
        results = []
        first = threading.Thread(target=lambda: results.append(self.surface.click((150, 150), (800, 600), scope)))
        first.start()
        self.assertTrue(entered.wait(2))
        self.assertFalse(self.surface.click((150, 150), (800, 600), scope))
        gate.set()
        first.join(2)
        self.assertEqual(results, [True])
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "click"]), 1)

    def test_native_decision_can_precede_click_ack_without_implying_tool_success(self):
        scope = self.image()

        def decide(payload):
            self.event("decision-approved", binding=self.binding())
            return Reply.json(200, dict(input_dispatched=True, operation_success_not_asserted=True))

        self.wire.post_click = decide
        self.assertTrue(self.surface.click((150, 150), (800, 600), scope))
        self.assertTrue(self.relay.native_decision)
        self.assertIsNone(self.relay.tool_result)

    def test_frame_events_coalesce_and_drain_once_more_after_inflight_invalidation(self):
        self.wire.block_frame = threading.Event()
        self.addCleanup(self.wire.block_frame.set)
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=1, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.wire.frame_started.wait(2))
        self.event("invalidated", binding=self.binding())
        for serial in (2, 3):
            self.event(
                "frame",
                binding=self.binding(),
                frame=dict(serial=serial, surface_generation="surface-1", valid=True, terminal=False),
            )
        headers = [(k, "7" if k == "X-Ladybird-Frame-Serial" else v) for k, v in self.wire.frame_reply.headers]
        self.wire.frame_reply = Reply(200, headers, self.wire.frame_reply.body)
        self.wire.block_frame.set()
        self.assertTrue(self.relay.frame_published.wait(2))
        self.assertEqual(len([1 for a, _ in self.wire.calls if a == "frame"]), 2)
        self.assertEqual(self.surface.metadata["serial"], 7)

    def test_ambiguous_frame_headers_neutralize_and_close(self):
        self.wire.frame_reply.headers.append(("X-Ladybird-Frame-Cap", "another-cap"))
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=1, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.relay.closed.wait(2))
        self.assertIsNone(self.surface.capture()[1])

    def test_unknown_state_closes_instead_of_guessing(self):
        self.image()
        self.event("unknown-new-state")
        self.assertEqual(self.relay.terminal_reason, "channel-closed")

    def test_missing_expiry_or_boolean_document_identity_cannot_pair(self):
        binding = self.binding()
        binding["document_namespace_id"] = True
        self.event("paired", binding=binding)
        self.assertIsNotNone(self.relay.terminal_reason)

    def test_frame_older_than_latest_native_event_is_not_published(self):
        self.paired()
        self.event(
            "frame",
            binding=self.binding(),
            frame=dict(serial=8, surface_generation="surface-1", valid=True, terminal=False),
        )
        self.assertTrue(self.relay.frame_processed.wait(2))
        self.assertIsNone(self.surface.capture()[1])

    def test_no_trusted_dispatch_after_native_lease_expiry(self):
        self.now = 60000
        with self.assertRaises(ProtocolError):
            self.relay.dispatch_headers()

    def test_native_dto_rejects_every_foreign_scope_and_unauthenticated_marker(self):
        variants = dict(
            tab_id=24,
            container_id="other-profile",
            origin="https://other.invalid",
            page_url="https://qa.invalid/other",
            document_namespace_id=5,
            document_local_id=9,
            kind="install_extension",
            operation_scope="browser",
            dispatch_actor="other-actor",
            dispatch_correlation="x" * 43,
            binding_version=True,
            remote_eligible=False,
            browser_generation="",
            request_id="",
            answer_id=True,
        )
        for field, value in variants.items():
            with self.subTest(field=field):
                wire = Wire()
                relay = ApprovalRelay(wire, "actor-fixture", clock_ms=lambda: 1000, human_authorized=lambda: True)
                try:
                    relay.start()
                    surface = relay.arm(tab_id=23, container_id="qa", kind="upload_file", operation_scope="page")
                    binding = self.binding()
                    binding["dispatch_correlation"] = relay.dispatch_correlation
                    binding[field] = value
                    relay.on_event(
                        dict(seq=2, state="paired", lease_id="lease-fixture", expires_at_ms=60000, binding=binding)
                    )
                    self.assertIsNotNone(relay.terminal_reason)
                    self.assertIsNone(surface.capture()[1])
                    self.assertEqual(len([1 for action, _ in wire.calls if action == "frame"]), 0)
                finally:
                    relay.close()


if __name__ == "__main__":
    unittest.main()
