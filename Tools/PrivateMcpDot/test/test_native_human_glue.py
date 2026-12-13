"""Real review/guard/relay call sites; native HTTP/SSE and RFB process are declared doubles."""

import copy
import http.client
import importlib.util
import json
import os
import queue
import sys
import threading
import time
import unittest

from email.message import Message
from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import human_approval_relay as channel
import live_form_view
import review_websockify
import tab_review_rfb

from native_human_glue import NativeHumanReviews

CLIENT = "a" * 64
DESTINATION = dict(id="b" * 64, generation="c" * 32, active=True, containerId="qa", topic="fixture")
URL = "https://any-web.invalid/fixture"


class Browser:
    def __init__(self):
        self.url = URL

    def call(self, name):
        if name != "list_tabs":
            raise AssertionError(name)
        return {
            "tabs": [
                dict(
                    id=23,
                    container_id="qa",
                    url=self.url,
                    agent_permission_mode="full",
                    mcp_access_mode="full",
                    is_active=True,
                )
            ]
        }


class Framebuffer:
    def __init__(self, surface):
        self.surface = surface
        self.server_address = ("127.0.0.1", 1)
        self.password = "synthetic"
        self.closed = threading.Event()

    def close_view(self):
        self.closed.set()


class NativeWire:
    def __init__(self):
        self.calls = []
        self.frame_reply: Optional[channel.Reply] = None
        self.events = queue.Queue()
        self.events.put(dict(state="channel", seq=1, stream_id="native-stream"))

    def open_events(self):
        self.calls.append("events")
        while True:
            event = self.events.get()
            if event is None:
                return
            yield event

    def close_events(self):
        self.events.put(None)

    def post(self, action, payload):
        self.calls.append((action, copy.deepcopy(payload)))
        if action == "arm":
            expected = dict(
                tab_id=23,
                container_id="qa",
                origin="https://any-web.invalid",
                page_url=URL,
                document_namespace_id=1,
                document_local_id=2,
                kind=payload["kind"],
                operation_scope="page",
            )
            return channel.Reply.json(
                201,
                dict(
                    state="armed",
                    lease_id="native-lease",
                    lease_cap="private-cap",
                    expected_scope=expected,
                    expires_at_ms=int(time.time() * 1000) + 60000,
                ),
            )
        if action == "click":
            return channel.Reply.json(200, dict(input_dispatched=True, operation_success_not_asserted=True))
        if action == "present":
            return channel.Reply.json(200, dict(presented=True))
        return channel.Reply.json(200, dict(closed=True))

    def frame(self, credentials):
        self.calls.append(("frame", copy.deepcopy(credentials)))
        assert self.frame_reply is not None
        return self.frame_reply


class SessionWire:
    def __init__(self):
        self.actor = "actor-from-existing-session"
        self.expires = int(time.time() * 1000) + 120000
        self.events = queue.Queue()
        self.events.put(dict(state="authenticated", seq=1, actor=self.actor, expires_at_ms=self.expires))

    def current(self):
        return channel.Reply(
            204, [("X-Ladybird-Human-Actor", self.actor), ("X-Ladybird-Human-Expires", str(self.expires))], b""
        )

    def open_events(self):
        while True:
            event = self.events.get()
            if event is None:
                return
            yield event

    def close_events(self):
        self.events.put(None)


class GlueContract(unittest.TestCase):
    def setUp(self):
        def process_started(*args, **kwargs):
            os.write(kwargs["pass_fds"][0], b"R")
            return SimpleNamespace(pid=0)

        self.process_patch = patch.object(live_form_view.subprocess, "Popen", side_effect=process_started)
        self.process = self.process_patch.start()
        self.addCleanup(self.process_patch.stop)
        self.view = live_form_view.ReviewView("https://connector.invalid", Framebuffer)
        self.view.stop_relay = lambda process: None
        self.wire = NativeWire()
        self.session = SessionWire()
        self.events = []
        self.browser = Browser()
        self.registry = NativeHumanReviews(
            self.view,
            channel,
            lambda cookie: self.session,
            lambda: self.wire,
            lambda event: self.events.append(copy.deepcopy(event)) or True,
            lambda: {"name": "demo.message.created", "arguments": {"topic": "fixture"}},
        )
        self.args = dict(tab_id=23, path="qa-upload.txt", selector="input[type=file]")
        self.output = self.registry.open(
            self.browser,
            "qa",
            23,
            dict(name="upload_file", arguments=self.args),
            "Attach synthetic file",
            CLIENT,
            lambda: True,
        )
        self.entry = self.registry.entries[self.output["operationId"]]
        self.addCleanup(lambda: self.view.end(self.item, "closed"))
        self.addCleanup(lambda: self.entry["relay"].close() if self.entry["relay"] else None)

    @property
    def item(self):
        item = self.view.current
        assert isinstance(item, dict)
        return item

    @property
    def relay(self) -> channel.ApprovalRelay:
        relay = self.entry["relay"]
        assert isinstance(relay, channel.ApprovalRelay)
        return relay

    def handler(self, human=True):
        headers = Message()
        if human:
            headers["Cookie"] = "__Host-ladybird-human=" + "s" * 43
        return SimpleNamespace(headers=headers)

    def bind(self):
        self.registry.bind(self.output["operationId"], CLIENT, DESTINATION)

    def claim(self):
        self.bind()
        return self.view.claim(self.item["ticket"], self.handler())

    def test_server_profile_binding_mismatch_rejects_without_consuming_operation(self):
        for field, wrong in (("containerId", "personal"), ("topic", "other-topic")):
            with self.assertRaises(ValueError):
                self.registry.bind(self.output["operationId"], CLIENT, dict(DESTINATION, **{field: wrong}))
            self.assertIsNone(self.entry["destination"])
            self.assertEqual(self.events, [])
        self.assertEqual(self.registry.bind(self.output["operationId"], CLIENT, DESTINATION), {"bound": True})
        destination = self.entry["destination"]
        assert destination is not None
        self.assertEqual(destination["id"], DESTINATION["id"])
        self.assertEqual(self.events[0]["containerId"], "qa")

    def test_server_profile_binding_is_required_and_wrong_scope_cannot_revoke(self):
        for field in ("containerId", "topic"):
            missing = dict(DESTINATION)
            missing.pop(field)
            with self.assertRaises(ValueError):
                self.registry.bind(self.output["operationId"], CLIENT, missing)
            self.assertIsNone(self.entry["destination"])
        self.bind()
        with self.assertRaises(ValueError):
            self.registry.bind(
                self.output["operationId"], CLIENT, dict(DESTINATION, containerId="personal", active=False)
            )
        self.assertFalse(self.item["closed"].is_set())

    def test_open_returns_operation_event_without_link_or_native_arm(self):
        self.assertNotIn("review_url", self.output)
        self.assertEqual(self.output["event"]["arguments"]["operationId"], self.output["operationId"])
        self.assertEqual(self.output["event"]["arguments"]["containerId"], "qa")
        self.assertEqual(self.wire.calls, [])
        self.assertEqual(self.item["framebuffer"].surface.capture()[1], None)

    def test_terminal_event_is_once_and_contains_only_owner_scoped_metadata(self):
        self.bind()
        self.registry._publish_closed(self.entry, "untrusted-SECRET-error")
        self.registry._publish_closed(self.entry, "closed")
        closed = [event for event in self.events if event["tipo"] == "native_review_closed"]
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]["reason"], "unavailable")
        self.assertEqual(
            set(closed[0]),
            {
                "source",
                "tipo",
                "operationId",
                "containerId",
                "recipient_subscription_id",
                "recipient_generation",
                "reason",
            },
        )
        self.assertNotIn("SECRET", json.dumps(closed))

    def test_native_channel_termination_pushes_completion_without_a_status_scan(self):
        self.assertIsNotNone(self.claim())
        arrived = threading.Event()
        original = self.registry.publish

        def publish(event):
            accepted = original(event)
            if event["tipo"] == "native_review_closed":
                arrived.set()
            return accepted

        self.registry.publish = publish
        self.relay.close()
        self.assertTrue(arrived.wait(2))
        closed = [event for event in self.events if event["tipo"] == "native_review_closed"]
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]["operationId"], self.output["operationId"])
        self.assertEqual(closed[0]["recipient_subscription_id"], DESTINATION["id"])
        self.assertNotIn("tool_args", closed[0])
        self.assertNotIn("page_url", closed[0])

    def test_native_surface_claim_uses_original_channel_without_a_fictitious_tool_dispatch(self):
        for mode in ("notifications", "vault"):
            with self.subTest(surface=mode):
                self.view.end(self.item, "closed")
                self.wire = NativeWire()
                self.session = SessionWire()
                self.output = self.registry.open(
                    self.browser, "qa", 23, None, "Synthetic native surface", CLIENT, lambda: True, native_surface=mode
                )
                self.entry = self.registry.entries[self.output["operationId"]]
                self.assertNotIn("tool", self.output)
                self.assertEqual(self.output["nativeSurface"], mode)
                before = len(self.events)
                self.assertIsNotNone(self.claim())
                self.assertEqual(self.wire.calls[0], "events")
                self.assertEqual([call[0] for call in self.wire.calls[1:]], ["arm", "present"])
                ready = self.events[before + 1]
                self.assertEqual(ready["nativeSurface"], mode)
                self.assertNotIn("tool", ready)
                self.assertNotIn("tool_args", ready)
                self.assertEqual(
                    self.registry.take(CLIENT, "tools/call", {"name": "site_permission_notifications"}),
                    {"state": "unrelated"},
                )
                self.relay.close()

    def test_binding_is_exact_and_cannot_move_to_another_callback(self):
        with self.assertRaises(ValueError):
            self.registry.bind(self.output["operationId"], "d" * 64, DESTINATION)
        self.bind()
        self.assertEqual(self.events[0]["tipo"], "native_review_available")
        self.assertIn("review_url", self.events[0])
        with self.assertRaises(ValueError):
            self.registry.bind(self.output["operationId"], CLIENT, dict(DESTINATION, id="d" * 64))
        self.assertEqual(self.wire.calls, [])

    def test_ticket_alone_does_not_arm_or_create_human_authority(self):
        self.bind()
        self.assertIsNone(self.view.claim(self.item["ticket"], self.handler(False)))
        self.assertEqual(self.wire.calls, [])

    def test_tool_before_human_claim_cannot_create_pending(self):
        with self.assertRaises(ValueError):
            self.registry.take(CLIENT, "tools/call", dict(name="upload_file", arguments=self.args))
        self.assertEqual(self.wire.calls, [])

    def test_claim_reuses_view_and_emits_exact_ready_after_real_guard_and_arm(self):
        self.assertIsNotNone(self.claim())
        self.assertIs(self.view.current, self.item)
        self.assertEqual(self.process.call_count, 1)
        self.assertEqual(self.wire.calls[0], "events")
        self.assertEqual(self.wire.calls[1][0], "arm")
        ready = self.events[1]
        self.assertEqual(ready["tipo"], "native_review_ready")
        self.assertEqual(ready["tool_args"], self.args)
        self.assertEqual(ready["recipient_subscription_id"], DESTINATION["id"])
        self.assertEqual(ready["operationId"], self.output["operationId"])
        dispatch = self.registry.take(CLIENT, "tools/call", dict(name="upload_file", arguments=self.args))
        self.assertEqual(dispatch["headers"]["X-Ladybird-Dispatch-Actor"], self.session.actor)
        self.assertEqual(
            self.registry.take("d" * 64, "tools/call", dict(name="upload_file", arguments=self.args)),
            {"state": "unrelated"},
        )
        with self.assertRaises(ValueError):
            self.registry.take(CLIENT, "tools/call", dict(name="upload_file", arguments=self.args))

    def test_argument_change_and_document_navigation_do_not_consume_another_operation(self):
        self.claim()
        with self.assertRaises(ValueError):
            self.registry.take(CLIENT, "tools/call", dict(name="upload_file", arguments=dict(self.args, path="other")))
        self.browser.url = "https://other.invalid/"
        with self.assertRaises(ValueError):
            self.registry.take(CLIENT, "tools/call", dict(name="upload_file", arguments=self.args))

    def test_native_channel_loss_closes_same_existing_review(self):
        self.claim()
        self.wire.close_events()
        self.assertTrue(self.relay.closed.wait(2))
        self.assertTrue(self.item["closed"].wait(2))
        self.assertIsNone(self.item["framebuffer"].surface.capture()[1])

    def test_other_human_cookie_cannot_read_or_click(self):
        self.claim()
        wrong = self.handler()
        wrong.headers.replace_header("Cookie", "__Host-ladybird-human=" + "t" * 43)
        self.assertFalse(self.registry.authorized(self.entry, wrong))
        self.assertTrue(self.registry.authorized(self.entry, self.handler()))

    def test_original_rfb_uses_only_published_cache_and_old_frame_scope_cannot_click(self):
        self.claim()
        surface = self.item["framebuffer"].surface
        self.assertEqual(surface.review_progress(), {"stage": "waiting"})
        relay = self.relay
        expected, expires = relay.expected, relay.expires
        assert expected is not None and expires is not None
        binding = dict(
            expected,
            binding_version=1,
            remote_eligible=True,
            request_id="fixture-request",
            browser_generation="fixture-browser",
            answer_id=1,
            expires_at_ms=expires,
            dispatch_actor=relay.actor,
            dispatch_correlation=relay.dispatch_correlation,
        )
        png = self.item["framebuffer"].surface.neutral
        self.wire.frame_reply = channel.Reply(
            200,
            [
                ("Content-Type", "image/png"),
                ("X-Ladybird-Frame-Serial", "1"),
                ("X-Ladybird-Surface-Generation", "fixture-surface"),
                ("X-Ladybird-Frame-Cap", "fixture-frame-cap"),
                ("X-Ladybird-Dialog-Rect", "100,100,400,200"),
            ],
            png,
        )
        relay.on_event(dict(seq=2, state="paired", lease_id="native-lease", expires_at_ms=expires, binding=binding))
        progress = surface.review_progress()
        self.assertEqual(progress["stage"], "updating")
        self.assertTrue(0 < progress["remaining_ms"] <= 60000)
        relay.on_event(
            dict(
                seq=3,
                state="frame",
                lease_id="native-lease",
                expires_at_ms=expires,
                binding=binding,
                frame=dict(
                    serial=1,
                    surface_generation="fixture-surface",
                    valid=True,
                    terminal=False,
                    dialog_rect=[100, 100, 400, 200],
                ),
            )
        )
        self.assertTrue(relay.frame_published.wait(2))
        progress = surface.review_progress()
        self.assertEqual(progress["stage"], "reviewing")
        self.assertEqual(set(progress), {"stage", "remaining_ms"})
        session = object.__new__(tab_review_rfb.TabSession)
        framebuffer = object.__new__(tab_review_rfb.TabFramebuffer)
        framebuffer.size = (800, 600)
        framebuffer.surface = self.item["framebuffer"].surface
        framebuffer.stopped = threading.Event()
        session.server = framebuffer
        session.request = SimpleNamespace(sendall=lambda data: None)
        session.last_frame = 0
        session.tight_png = True
        session.frame_scope = None
        session.buttons = 0
        session.press_at = None
        session.last_click = None
        session.click_time = 0
        before = len(self.wire.calls)
        session.frame(0, 0, 800, 600)
        self.assertIsNotNone(session.frame_scope)
        self.assertEqual(len(self.wire.calls), before)
        relay.on_event(
            dict(
                seq=4,
                state="invalidated",
                lease_id="native-lease",
                expires_at_ms=expires,
                binding=binding,
                frame=dict(serial=2, valid=False, terminal=False),
            )
        )
        session.pointer(1, 150, 150)
        session.pointer(0, 150, 150)
        self.assertFalse(any(isinstance(call, tuple) and call[0] == "click" for call in self.wire.calls))

    def test_original_vnc_auth_matches_standard_des_known_answer(self):
        # DES parity bits do not affect the key. Reverse the VNC ASCII bytes
        # to the standard 0x133457799BBCDFF1 key (parity may differ).
        password = "H,j\x1eY={\x0f"
        plaintext = bytes.fromhex("0123456789abcdef")
        expected = bytes.fromhex("85e813540f0ab405")
        self.assertEqual(tab_review_rfb.vnc_response(password, plaintext * 2), expected * 2)

    def test_another_callback_cannot_cancel_the_bound_operation(self):
        self.bind()
        with self.assertRaises(ValueError):
            self.registry.bind(self.output["operationId"], CLIENT, dict(DESTINATION, id="d" * 64, active=False))
        self.assertFalse(self.item["closed"].is_set())

    def test_native_completion_closes_only_its_consumed_correlation(self):
        self.claim()
        dispatch = self.registry.take(CLIENT, "tools/call", dict(name="upload_file", arguments=self.args))
        self.registry.complete(CLIENT, "other-correlation")
        self.assertFalse(self.item["closed"].is_set())
        self.registry.complete(CLIENT, dispatch["headers"]["X-Ladybird-Dispatch-Correlation"])
        self.assertTrue(self.item["closed"].is_set())

    def test_unsubscribe_revokes_the_bound_operation(self):
        self.bind()
        self.assertEqual(
            self.registry.bind(self.output["operationId"], CLIENT, dict(DESTINATION, active=False)), {"bound": False}
        )
        self.assertTrue(self.item["closed"].is_set())


class StartupEventContract(unittest.TestCase):
    def test_upstream_started_hook_reports_one_real_pipe_event(self):
        read_fd, write_fd = os.pipe()
        calls = []

        class OriginalProxy:
            def __init__(self, **kwargs):
                calls.append(kwargs)

            def started(self):
                calls.append("original-started")

            def start_server(self):
                calls.append("bound")
                self.started()

        try:
            review_websockify.run(write_fd, 5901, OriginalProxy)
            self.assertEqual(os.read(read_fd, 2), b"R")
            self.assertEqual(calls[1:], ["bound", "original-started"])
            self.assertEqual(calls[0]["listen_host"], "127.0.0.1")
        finally:
            os.close(read_fd)

    def test_missing_startup_event_cannot_issue_a_view(self):
        framebuffer = Framebuffer(None)
        view = live_form_view.ReviewView("https://connector.invalid", lambda surface: framebuffer)
        stopped = []
        view.stop_relay = lambda process: stopped.append(process)
        with patch.object(live_form_view.subprocess, "Popen", return_value=SimpleNamespace(pid=0)) as process:
            with self.assertRaises(RuntimeError):
                view.issue("fixture", 1, SimpleNamespace(origin=URL))
        self.assertEqual(process.call_count, 1)
        self.assertEqual(len(stopped), 1)
        self.assertTrue(framebuffer.closed.is_set())
        self.assertIsNone(view.current)


class GatewayRoleContract(unittest.TestCase):
    def test_existing_gateway_listener_authenticates_private_control_before_dispatch(self):
        source = Path(__file__).resolve().parents[1] / "whatsapp-read-mcp.py"
        spec = importlib.util.spec_from_file_location("native_glue_gateway_fixture", source)
        assert spec is not None and isinstance(spec.loader, SourceFileLoader)
        gateway_module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gateway_module)
        calls = []

        def control(request):
            calls.append(request)
            return {"state": "unrelated"}

        gateway = SimpleNamespace(
            client_token="existing-gateway-token",
            document_approval_token="existing-document-token",
            human_relay_module=channel,
            native_review_request=control,
        )
        server = gateway_module.GatewayServer(("127.0.0.1", 0), gateway_module.Handler)
        server.gateway = gateway
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def request(path, token, extra=None):
            connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=2)
            headers = {
                "Host": "127.0.0.1:7331",
                "Content-Type": "application/json",
                "Authorization": "Bearer " + token,
                **(extra or {}),
            }
            try:
                # Negative authentication is checked before any body is read.
                # Keep denied requests body-free so Windows socket teardown does
                # not race the 401 with an unread-body TCP reset.
                payload = json.dumps(
                    {"action": "native_review_take", "client_key": CLIENT, "method": "tools/call", "params": {}}
                )
                body = (
                    payload
                    if path == "/internal/native-review" and token == "existing-gateway-token" and not extra
                    else ""
                )
                connection.request("POST", path, body, headers)
                response = connection.getresponse()
                body = response.read()
                return response.status, body
            finally:
                connection.close()

        try:
            self.assertEqual(request("/internal/native-review", "agent-native-token")[0], 401)
            self.assertEqual(
                request("/internal/native-review", "existing-gateway-token", {"Origin": "https://website.invalid"})[0],
                403,
            )
            self.assertEqual(calls, [])
            status, body = request("/internal/native-review", "existing-gateway-token")
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body), {"state": "unrelated"})
            self.assertEqual(len(calls), 1)
            self.assertEqual(request("/internal/tab-review", "existing-gateway-token")[0], 401)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(2)


if __name__ == "__main__":
    unittest.main()
