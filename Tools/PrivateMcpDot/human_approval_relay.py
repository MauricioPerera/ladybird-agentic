"""Trusted client for the existing human-session and native approval channels.

The third credential and lease/frame capabilities stay in this trusted process.
No listener or authenticator is created. The existing-A2F verifier defaults closed.
"""

import copy
import hashlib
import http.client
import io
import json
import logging
import re
import secrets
import socket
import threading
import time

from dataclasses import dataclass
from dataclasses import field
from typing import Optional
from typing import TypedDict

from PIL import Image

ROOT = "/mcp/human/approvals/"
SCOPE = (
    "tab_id",
    "container_id",
    "origin",
    "page_url",
    "document_namespace_id",
    "document_local_id",
    "kind",
    "operation_scope",
)
TERMINAL = {
    "decision-approved",
    "decision-denied",
    "expired",
    "revoked",
    "closed",
    "channel-closed",
    "surface-ended",
    "ui-unavailable",
    "invalid-frame",
    "input-unconfirmed",
    "input-rejected",
}


class ProtocolError(Exception):
    pass


class FrameMetadata(TypedDict):
    serial: int
    surface_generation: str
    frame_cap: str
    rect: list[int]


@dataclass(repr=False)
class Reply:
    status: int
    headers: list[tuple[str, str]] = field(repr=False)
    body: bytes = field(repr=False)

    @classmethod
    def json(cls, status, data):
        return cls(status, [("Content-Type", "application/json")], json.dumps(data).encode())

    def data(self):
        result = json.loads(self.body)
        if not isinstance(result, dict):
            raise ProtocolError("JSON object required")
        return result

    def one(self, name: str) -> str:
        values = [v for k, v in self.headers if k.lower() == name.lower()]
        if len(values) != 1:
            raise ProtocolError("Missing or duplicate native frame header")
        return values[0]


def sse_objects(stream, event_name="approval"):
    """Bounded streaming parser. Heartbeats do not query state or capture pixels."""
    data = []
    event = None
    size = 0
    while True:
        line = stream.readline(16385)
        if not line:
            if data or event:
                raise ProtocolError("Truncated SSE event")
            return
        if len(line) > 16384:
            raise ProtocolError("SSE line too large")
        text = line.decode("utf-8", errors="strict").rstrip("\r\n")
        if text.startswith(":"):
            continue
        if not text:
            if data:
                if event != event_name or len(data) != 1:
                    raise ProtocolError("Unexpected SSE framing")
                result = json.loads(data[0])
                if not isinstance(result, dict):
                    raise ProtocolError("SSE object required")
                yield result
            elif event:
                raise ProtocolError("Empty SSE event")
            data = []
            event = None
            size = 0
            continue
        key, separator, value = text.partition(":")
        if not separator:
            raise ProtocolError("Invalid SSE field")
        if value.startswith(" "):
            value = value[1:]
        size += len(line)
        if size > 16384:
            raise ProtocolError("SSE event too large")
        if key == "event":
            if event is not None:
                raise ProtocolError("Duplicate SSE event kind")
            event = value
        elif key == "data":
            data.append(value)
        elif key in ("id", "retry"):
            raise ProtocolError("Human stream replay is unsupported")


class LoopbackHumanTransport:
    """Third-role HTTP client only. No URL arguments, redirects, CORS or replay."""

    BASE = ROOT
    EVENT_NAME = "approval"
    EVENT_IDLE_TIMEOUT = 35

    def __init__(self, port, human_token):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ProtocolError("Invalid configured native port")
        if not re.fullmatch(r"[a-fA-F0-9]{64}", human_token):
            raise ProtocolError("Invalid configured human credential")
        self.port = port
        self._token = human_token
        self._stream = None
        self._response = None
        self._event_socket = None
        self._event_lock = threading.Lock()

    def _connection(self, timeout=5):
        return http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)

    def _headers(self):
        return {"Authorization": "Bearer " + self._token, "Connection": "close"}

    def open_events(self):
        conn = self._connection(5)
        response = None
        with self._event_lock:
            if self._stream is not None:
                raise ProtocolError("Human event channel already open")
            self._stream = conn
        try:
            path = self.BASE + ("events" if self.BASE.endswith("/") else "/events")
            conn.request(
                "GET",
                path,
                headers={
                    **self._headers(),
                    "Accept": "text/event-stream",
                    "Connection": "keep-alive",
                },
            )
            # getresponse() may detach conn.sock for Connection: close even
            # while the SSE response still owns the live socket through fp.
            stream_socket = conn.sock
            if stream_socket is None:
                raise ProtocolError("Human event socket unavailable")
            with self._event_lock:
                if self._stream is not conn:
                    raise ProtocolError("Human event channel closed")
                self._event_socket = stream_socket
            response = conn.getresponse()
            if response.status != 200 or response.getheader("Content-Type", "").split(";")[0] != "text/event-stream":
                raise ProtocolError("Human event channel rejected")
            with self._event_lock:
                if self._stream is not conn:
                    return
                self._response = response
                stream_socket.settimeout(self.EVENT_IDLE_TIMEOUT)
            for event in sse_objects(response, self.EVENT_NAME):
                with self._event_lock:
                    if self._stream is not conn:
                        return
                yield event
                with self._event_lock:
                    if self._stream is not conn:
                        return
        except (http.client.HTTPException, OSError) as error:
            raise ProtocolError("Human event channel lost") from error
        finally:
            # Only the iterator owner may close HTTPResponse. Concurrent close
            # during readline races inside CPython's chunked response reader.
            try:
                if response is not None:
                    response.close()
            finally:
                conn.close()
                with self._event_lock:
                    if self._stream is conn:
                        self._stream = self._response = self._event_socket = None

    def close_events(self):
        with self._event_lock:
            stream_socket = self._event_socket
            self._stream = self._response = self._event_socket = None
        if stream_socket is not None:
            try:
                stream_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _request(self, method, action, body=None, extra=None):
        connection = self._connection()
        headers = {**self._headers(), **(extra or {})}
        if body is not None:
            body = json.dumps(body, separators=(",", ":")).encode()
            if len(body) > 16384:
                raise ProtocolError("Human request too large")
            headers["Content-Type"] = "application/json"
        try:
            connection.request(method, self.BASE + action, body=body, headers=headers)
            response = connection.getresponse()
            data = response.read(3 * 1024 * 1024 + 1)
            if len(data) > 3 * 1024 * 1024:
                raise ProtocolError("Human reply too large")
            return Reply(response.status, response.getheaders(), data)
        except (http.client.HTTPException, OSError) as error:
            raise ProtocolError("Private transport unavailable") from error
        finally:
            connection.close()

    def post(self, action, payload):
        if action not in ("arm", "present", "click", "input", "close"):
            raise ProtocolError("No such private human operation")
        return self._request("POST", action, payload)

    def frame(self, credentials):
        keys = {
            "actor": "X-Ladybird-Human-Actor",
            "stream_id": "X-Ladybird-Human-Stream",
            "lease_id": "X-Ladybird-Human-Lease",
            "lease_cap": "X-Ladybird-Human-Cap",
        }
        return self._request("GET", "frame", extra={header: credentials[name] for name, header in keys.items()})


class ExistingHumanSessionTransport(LoopbackHumanTransport):
    """Read-only client of the existing frontend A2F session; no new login.

    Cookie value comes from the authenticated human viewer request, server-side.
    It is not accepted from MCP arguments or embedded in a review URL.
    """

    BASE = "/internal/ladybird-human-session"
    EVENT_NAME = "human-session"
    EVENT_IDLE_TIMEOUT = None  # Source pushes logout/known-expiry; no status polling.

    def __init__(self, port, session_cookie_value):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ProtocolError("Invalid configured frontend port")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", session_cookie_value):
            raise ProtocolError("Invalid human session cookie")
        self.port = port
        self._cookie = session_cookie_value
        self._stream = None
        self._response = None
        self._event_socket = None
        self._event_lock = threading.Lock()

    def _headers(self):
        return {"Cookie": "__Host-ladybird-human=" + self._cookie, "Connection": "close"}

    def current(self):
        return self._request("GET", "")

    def post(self, action, payload):
        raise ProtocolError("Session client cannot dispatch operations or create authentication")

    def frame(self, credentials):
        raise ProtocolError("Session client cannot read native approval frames")


class ApprovalSurface:
    SIZE = (800, 600)
    requires_full_frame = True

    def __init__(self, relay):
        self.relay = relay
        self.origin = "native-dialog"
        placeholder = io.BytesIO()
        Image.new("RGB", self.SIZE, (28, 31, 40)).save(placeholder, "PNG", compress_level=3)
        self.neutral = placeholder.getvalue()
        self.png: Optional[bytes] = None
        self.scope: Optional[str] = None
        self.metadata: Optional[FrameMetadata] = None

    def invalidate(self):
        self.png = self.scope = self.metadata = None

    def capture(self):
        with self.relay.lock:
            if not self.relay._usable() or not self.png or not self.relay._human():
                return self.neutral, None
            return self.png, self.scope

    def click(self, point, size, frame_scope, count=1):
        return self.relay.click(point, size, frame_scope, count)

    def key(self, *args):
        return False

    def paste(self, *args):
        return False

    def key_with_frame(self, keysym, modifiers, frame_scope):
        if type(keysym) is not int or any(value not in (0xFFE1, 0xFFE2) for value in modifiers):
            return False
        return self.relay.input(frame_scope, input_type="key", keysym=keysym, shift=bool(modifiers))

    def keyboard_continuation_scope(self, scope):
        with self.relay.lock:
            if (
                scope is not None
                and scope == self.relay.continuation_scope
                and self.relay.expected
                and self.relay.expected.get("kind") == "vault_entry"
                and not self.relay.closed.is_set()
                and self.relay.expires is not None
                and self.relay.clock_ms() < self.relay.expires
                and self.relay._human()
                and (self.relay.input_reserved or self.relay.attempted or self.relay.input_continues)
            ):
                return scope
        return None

    def paste_with_frame(self, text, frame_scope):
        if not isinstance(text, str) or not text or len(text.encode()) > 4096:
            return False
        return self.relay.input(frame_scope, input_type="text", text=text)

    def wheel_with_frame(self, point, size, delta, frame_scope):
        if type(delta) is not int or delta not in (-1, 1):
            return False
        return self.relay.click(point, size, frame_scope, _input=dict(input_type="wheel", delta=delta))

    def wheel(self, *args):
        return False

    def drag(self, *args):
        return False


class HumanSessionGuard:
    """Consumes the EXISTING internal A2F session check, never an OTP or seed.

    current_reply is a trusted server-side callback holding the human request's
    session context. It must not accept cookies/actors from public tool args.
    __call__ only checks the cached proof; check_input revalidates on human input.
    External logout needs its existing event routed to revoke(), never polling.
    """

    def __init__(self, current_reply, clock_ms):
        self._current = current_reply
        self.clock_ms = clock_ms
        self.actor = None
        self.expires = None
        self.revoked = False
        self.session_live = False
        self.sequence = 0
        self.reader = None
        self._close_events = lambda: None
        self._listeners = []
        self.lock = threading.RLock()
        self.stopped = threading.Event()

    @classmethod
    def from_current(cls, current_reply, clock_ms=lambda: int(time.time() * 1000)):
        guard = cls(current_reply, clock_ms)
        actor, expires = guard._proof(current_reply())
        guard.actor = actor
        guard.expires = expires
        return guard

    def _proof(self, reply):
        if reply.status != 204:
            raise ProtocolError("Authenticated human session required")
        actor = reply.one("X-Ladybird-Human-Actor")
        expiry = reply.one("X-Ladybird-Human-Expires")
        if not re.fullmatch(r"[\x21-\x7e]{1,128}", actor) or not re.fullmatch(r"[0-9]+", expiry):
            raise ProtocolError("Invalid human proof")
        expiry = int(expiry)
        if expiry <= self.clock_ms():
            raise ProtocolError("Human session expired")
        return actor, expiry

    def __call__(self):
        return self.session_live and not self.revoked and self.expires is not None and self.clock_ms() < self.expires

    def on_revoke(self, callback):
        with self.lock:
            if not self.revoked:
                self._listeners.append(callback)
                return
        callback()

    def revoke(self):
        with self.lock:
            if self.revoked:
                return
            self.revoked = True
            self.session_live = False
            listeners = self._listeners[:]
            self._listeners.clear()
            self.stopped.set()
        self._close_events()
        for callback in listeners:
            callback()

    def watch_events(self, open_events, close_events=lambda: None):
        if self.revoked or self.reader:
            raise ProtocolError("New human session channel required")
        self._close_events = close_events
        try:
            stream = iter(open_events())
            initial = next(stream)
            if (
                initial.get("state") != "authenticated"
                or type(initial.get("seq")) is not int
                or initial["seq"] != 1
                or initial.get("actor") != self.actor
                or type(initial.get("expires_at_ms")) is not int
                or initial["expires_at_ms"] != self.expires
                or self.clock_ms() >= self.expires
            ):
                raise ProtocolError("Human event stream does not match authenticated session")
            self.sequence = 1
            self.session_live = True
            self.reader = threading.Thread(target=self._watch, args=(stream,), daemon=True)
            self.reader.start()
        except (StopIteration, OSError, ValueError, ProtocolError) as error:
            self.revoke()
            raise ProtocolError("Human session events unavailable") from error

    def _watch(self, stream):
        try:
            for event in stream:
                self.on_session_event(event)
        except (OSError, ValueError, ProtocolError):
            pass
        finally:
            self.revoke()

    def on_session_event(self, event):
        with self.lock:
            valid = (
                type(event.get("seq")) is int
                and event["seq"] == self.sequence + 1
                and event.get("actor") == self.actor
                and type(event.get("expires_at_ms")) is int
                and event["expires_at_ms"] == self.expires
                and event.get("state") in ("revoked", "expired")
            )
            if valid:
                self.sequence = event["seq"]
        # A gap/unknown state also revokes; no replay or retargeting is allowed.
        self.revoke()

    def close(self):
        self.revoke()
        if self.reader and self.reader is not threading.current_thread():
            self.reader.join(timeout=1)

    def check_input(self):
        if not self():
            return False
        try:
            actor, expiry = self._proof(self._current())
            if actor != self.actor or expiry != self.expires:
                raise ProtocolError("Human session changed")
            return True
        except (OSError, ValueError, ProtocolError):
            self.revoke()
            return False


class ApprovalRelay:
    """One operation/stream/lease, attached to the existing single-viewer lease."""

    def __init__(self, transport, actor, clock_ms=lambda: int(time.time() * 1000), human_authorized=lambda: False):
        if not isinstance(actor, str) or not re.fullmatch(r"[\x21-\x7e]{1,128}", actor):
            raise ProtocolError("Invalid trusted actor")
        if isinstance(human_authorized, HumanSessionGuard) and human_authorized.actor != actor:
            raise ProtocolError("Human actor differs from dispatch actor")
        self.transport = transport
        self.actor = actor
        self.clock_ms = clock_ms
        self.human_authorized = human_authorized
        self.dispatch_correlation = secrets.token_urlsafe(32)
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.stream = None
        self.lease = None
        self.expected = None
        self.binding = None
        self.matched = None
        self.expires = None
        self.sequence = 0
        self.revision = 0
        self.min_serial = 0
        self.request_frame = False
        self.on_status_changed = lambda: None
        self.attempted = False
        self.pending_inputs = []
        self.continuation_scope = None
        self.input_continues = False
        self.input_reserved = False
        self.terminal_reason = None
        self.terminal_detail = None
        self.input_ack = None
        self.native_decision = None
        self.tool_result = None
        self.surface = ApprovalSurface(self)
        self.closed = threading.Event()
        self.frame_published = threading.Event()
        self.frame_processed = threading.Event()
        self.reader = None
        self.worker = None
        self._review = None
        self.close_lock = threading.RLock()
        if isinstance(self.human_authorized, HumanSessionGuard):
            self.human_authorized.on_revoke(lambda: self._finish("revoked"))

    def _human(self, input_check=False):
        try:
            guard = self.human_authorized
            if input_check and hasattr(guard, "check_input"):
                return guard.check_input() is True
            return guard() is True
        except Exception:
            return False

    def _usable(self):
        return (
            self.terminal_reason is None
            and self.expires is not None
            and self.clock_ms() < self.expires
            and not self.attempted
        )

    def start(self):
        if self.stream or self.closed.is_set():
            raise ProtocolError("New channel required")
        events = iter(self.transport.open_events())
        try:
            first = next(events)
        except (StopIteration, OSError, ValueError, ProtocolError) as error:
            self._finish("channel-closed")
            raise ProtocolError("Human channel unavailable") from error
        if (
            first.get("state") != "channel"
            or type(first.get("seq")) is not int
            or first["seq"] != 1
            or not first.get("stream_id")
        ):
            self._finish("channel-closed")
            raise ProtocolError("Invalid initial native channel event")
        self.stream = first["stream_id"]
        self.sequence = 1
        self.reader = threading.Thread(target=self._read, args=(events,), daemon=True)
        self.reader.start()
        self.worker = threading.Thread(target=self._frames, daemon=True)
        self.worker.start()

    def _read(self, events):
        try:
            for event in events:
                self.on_event(event)
        except (OSError, ValueError, ProtocolError, UnicodeError):
            pass
        finally:
            self._finish("channel-closed")

    def arm(self, **scope):
        if not self.stream or self.closed.is_set() or self.lease:
            raise ProtocolError("Live stream required before arm")
        if isinstance(self.human_authorized, HumanSessionGuard) and not self._human():
            self._finish("revoked")
            raise ProtocolError("Live human session stream required before arm")
        payload = dict(scope, actor=self.actor, stream_id=self.stream, dispatch_correlation=self.dispatch_correlation)
        response = self.transport.post("arm", payload)
        try:
            body = response.data()
            if response.status != 201 or body.get("state") != "armed":
                raise ProtocolError("Arm rejected")
            expiry = body.get("expires_at_ms")
            expected = body.get("expected_scope")
            if type(expiry) is not int or expiry <= self.clock_ms():
                raise ProtocolError("Native expiry required")
            if not isinstance(expected, dict) or not all(k in expected for k in SCOPE):
                raise ProtocolError("Native scope required")
            for key in ("tab_id", "container_id", "kind", "operation_scope", "origin", "page_url"):
                if key in scope and expected.get(key) != scope[key]:
                    raise ProtocolError("Native scope differs")
            if not body.get("lease_id") or not body.get("lease_cap"):
                raise ProtocolError("Native lease required")
            with self.lock:
                if self.closed.is_set():
                    raise ProtocolError("Channel closed during arm")
                self.lease = {k: body[k] for k in ("lease_id", "lease_cap")}
                self.expected = copy.deepcopy(expected)
                self.expires = expiry
                self.surface.origin = expected["origin"]
            return self.surface
        except (ValueError, KeyError, ProtocolError) as error:
            self._finish("invalid-frame")
            raise ProtocolError("Invalid native arm response") from error

    def present(self):
        with self.lock:
            if self.closed.is_set() or not self._human():
                raise ProtocolError("Current human session required")
            payload = self._credentials()
        response = self.transport.post("present", payload)
        if response.status != 200 or response.data().get("presented") is not True:
            self._finish("surface-unavailable")
            raise ProtocolError("No current native surface; do not repeat an uncertain action")

    def dispatch_headers(self):
        with self.lock:
            if (
                not self.lease
                or self.closed.is_set()
                or self.expires is None
                or self.clock_ms() >= self.expires
                or not self._human()
            ):
                raise ProtocolError("Current human/native arm required before trusted dispatch")
            return {
                "X-Ladybird-Dispatch-Correlation": self.dispatch_correlation,
                "X-Ladybird-Dispatch-Actor": self.actor,
            }

    def _credentials(self):
        lease = self.lease
        stream = self.stream
        if lease is None or stream is None:
            raise ProtocolError("Native lease and stream required")
        return dict(lease, actor=self.actor, stream_id=stream)

    def _validate_binding(self, binding, paired=True):
        expected = self.expected
        deadline = self.expires
        if expected is None or deadline is None:
            return False
        if (
            not isinstance(binding, dict)
            or type(binding.get("binding_version")) is not int
            or binding.get("binding_version") != 1
            or binding.get("remote_eligible") is not True
        ):
            return False
        if any(
            type(binding.get(k)) is not int or binding[k] < 0
            for k in ("tab_id", "document_namespace_id", "document_local_id")
        ):
            return False
        if any(binding.get(k) != expected[k] for k in SCOPE):
            return False
        if (
            binding.get("dispatch_actor") != self.actor
            or binding.get("dispatch_correlation") != self.dispatch_correlation
        ):
            return False
        if not binding.get("request_id") or not binding.get("browser_generation"):
            return False
        expiry = binding.get("expires_at_ms")
        window = 300000 if expected.get("kind") == "vault_entry" else 60000
        if type(expiry) is not int or not self.clock_ms() < expiry <= min(deadline, self.clock_ms() + window):
            return False
        if paired and (type(binding.get("answer_id")) is not int or binding["answer_id"] < 0):
            return False
        return True

    def notify_status_changed(self):
        # Observational only. Never hold the native lock while waking the
        # existing viewer (its SSE snapshot reads the relay under that lock).
        self.on_status_changed()

    def on_event(self, event):
        terminal = None
        detail = None
        with self.changed:
            if self.closed.is_set():
                return
            if type(event.get("seq")) is not int or event["seq"] != self.sequence + 1:
                terminal = "channel-closed"
            else:
                self.sequence = event["seq"]
                state = event.get("state")
                if state == "channel-closed":
                    terminal = state
                elif not self.lease or event.get("lease_id") != self.lease["lease_id"]:
                    terminal = "channel-closed"
                elif type(event.get("expires_at_ms")) is not int:
                    terminal = "invalid-frame"
                elif self.binding is not None and event["expires_at_ms"] != self.expires:
                    terminal = "invalid-frame"
                elif state in TERMINAL:
                    if state == "invalid-frame":
                        detail = "native-frame-rejected"
                    if state.startswith("decision-"):
                        if not self.binding or event.get("binding") != self.binding:
                            terminal = "invalid-frame"
                        else:
                            self.native_decision = state == "decision-approved"
                            terminal = state
                    else:
                        terminal = state
                elif state in ("matched", "paired"):
                    binding = event.get("binding")
                    if (
                        not self._validate_binding(binding, paired=state == "paired")
                        or event["expires_at_ms"] != binding["expires_at_ms"]
                    ):
                        terminal = "invalid-frame"
                        detail = "binding-validation-failed"
                    elif self.binding and binding != self.binding:
                        terminal = "invalid-frame"
                    elif state == "paired":
                        if self.matched and any(
                            binding.get(k) != v for k, v in self.matched.items() if k != "answer_id"
                        ):
                            terminal = "invalid-frame"
                        else:
                            self.expires = binding["expires_at_ms"]
                            self.binding = copy.deepcopy(binding)
                    else:
                        self.expires = binding["expires_at_ms"]
                        self.matched = copy.deepcopy(binding)
                elif state in ("invalidated", "frame"):
                    if not self.binding or event.get("binding") != self.binding:
                        terminal = "invalid-frame"
                    else:
                        self.revision += 1
                        self.surface.invalidate()
                        frame = event.get("frame", {})
                        if not isinstance(frame, dict):
                            terminal = "invalid-frame"
                        elif frame.get("terminal") is True:
                            terminal = "surface-ended"
                        elif state == "frame" and frame.get("valid") is True:
                            serial = frame.get("serial")
                            if type(serial) is not int or serial < 1:
                                terminal = "invalid-frame"
                            else:
                                self.min_serial = max(self.min_serial, serial)
                                self.request_frame = True
                                self.changed.notify_all()
                        else:
                            self.request_frame = False
                else:
                    terminal = "channel-closed"
        if terminal:
            self._finish(terminal, detail=detail)
        else:
            self.notify_status_changed()

    def _frames(self):
        while True:
            with self.changed:
                self.changed.wait_for(
                    lambda: (
                        self.closed.is_set()
                        or (
                            not self.attempted
                            and not self.input_reserved
                            and (self.request_frame or self._pending_input_ready())
                        )
                    )
                )
                if self.closed.is_set():
                    return
                if not self.request_frame:
                    queued_input = self._reserve_pending_input()
                else:
                    queued_input = None
                self.request_frame = False
                revision = self.revision
                credentials = self._credentials()
            if queued_input is not None:
                scope, point, fields = queued_input
                self._dispatch_input(scope, point, fields)
                continue
            try:
                queued_input = None
                response = self.transport.frame(credentials)
                if response.status in (404, 409):
                    with self.lock:
                        self.surface.invalidate()
                    continue
                if response.status != 200 or response.one("Content-Type").split(";")[0] != "image/png":
                    raise ProtocolError("Native frame rejected")
                serial_text = response.one("X-Ladybird-Frame-Serial")
                if not re.fullmatch(r"[1-9][0-9]*", serial_text):
                    raise ProtocolError("Native frame serial required")
                rect = [int(x.strip()) for x in response.one("X-Ladybird-Dialog-Rect").split(",")]
                if (
                    len(rect) != 4
                    or min(rect[:2]) < 0
                    or min(rect[2:]) <= 0
                    or rect[0] + rect[2] > 800
                    or rect[1] + rect[3] > 600
                ):
                    raise ProtocolError("Bad dialog bounds")
                metadata: FrameMetadata = {
                    "serial": int(serial_text),
                    "surface_generation": response.one("X-Ladybird-Surface-Generation"),
                    "frame_cap": response.one("X-Ladybird-Frame-Cap"),
                    "rect": rect,
                }
                if (
                    not metadata["surface_generation"]
                    or not metadata["frame_cap"]
                    or not len(response.body) <= 3 * 1024 * 1024
                ):
                    raise ProtocolError("Invalid frame")
                with Image.open(io.BytesIO(response.body)) as image:
                    if image.format != "PNG" or image.size != (800, 600):
                        raise ProtocolError("Invalid native canvas")
                    image.verify()
                with self.lock:
                    if self._usable() and revision == self.revision and metadata["serial"] >= self.min_serial:
                        self.surface.png = response.body
                        self.surface.metadata = metadata
                        self.surface.scope = secrets.token_urlsafe(24)
                        self.frame_published.set()
                        if self._pending_input_ready():
                            queued_input = self._reserve_pending_input()
                self.notify_status_changed()
                if queued_input is not None:
                    scope, point, fields = queued_input
                    # These are distinct, ordered keystroke intents from the
                    # same delivered Vault canvas, not retries of a native
                    # action. Each receives a fresh native capability and human
                    # session check. Uncertain input closes and drops the rest.
                    self._dispatch_input(scope, point, fields)
            except ProtocolError as error:
                detail = {
                    "Native frame rejected": "frame-http-rejected",
                    "Native frame serial required": "frame-serial-invalid",
                    "Bad dialog bounds": "frame-bounds-invalid",
                    "Invalid frame": "frame-metadata-invalid",
                    "Invalid native canvas": "frame-canvas-invalid",
                    "Missing or duplicate native frame header": "frame-headers-invalid",
                }.get(str(error), "frame-protocol-invalid")
                self._finish("invalid-frame", detail=detail)
            except (OSError, ValueError):
                self._finish("invalid-frame", detail="frame-data-invalid")
            finally:
                self.frame_processed.set()

    def click(self, point, size, scope, count=1, *, _input=None, _queued=False):
        with self.lock:
            surface = self.surface
            if (
                not self._usable()
                or not self._human()
                or not surface.png
                or type(count) is not int
                or count != 1
                or size != (800, 600)
                or (_input is not None and (not self.expected or self.expected.get("kind") != "vault_entry"))
                or (not _queued and (self.input_reserved or self.pending_inputs))
            ):
                return False
            metadata = surface.metadata
            frame_scope = surface.scope
            if metadata is None or frame_scope is None:
                return False
            if not isinstance(scope, str) or not secrets.compare_digest(scope, frame_scope):
                return False
            if len(point) != 2 or not all(type(n) is int for n in point):
                return False
            x, y, w, h = metadata["rect"]
            px, py = point
            if not x <= px < x + w or not y <= py < y + h:
                return False
        # Session validation may do one server-side request for THIS input.
        # Do not hold the cache lock: a native invalidation must still apply.
        if not self._human(input_check=True):
            self._finish("revoked")
            return False
        with self.lock:
            metadata = surface.metadata
            if not self._usable() or not surface.png or surface.scope != scope or metadata is None:
                return False
            payload = dict(
                self._credentials(),
                frame_cap=metadata["frame_cap"],
                surface_generation=metadata["surface_generation"],
                frame_serial=metadata["serial"],
                x=px,
                y=py,
                width=800,
                height=600,
                count=1,
            )
            consumed_serial = metadata["serial"]
            self.attempted = True
            if self.expected and self.expected.get("kind") == "vault_entry":
                if not _queued:
                    self.continuation_scope = scope
                self.input_continues = False
            surface.invalidate()
            if _input is not None:
                payload.update(_input)
        try:
            response = self.transport.post("input" if _input is not None else "click", payload)
            ack = response.data()
            if (
                _input is not None
                and _input.get("input_type") == "key"
                and response.status == 409
                and ack == {"error": "Stale or invalid human frame/input"}
            ):
                # This exact native guard (or Qt's explicit pre-event proof)
                # guarantees no key was dispatched. Keep the admitted key at
                # the FIFO head, but require a strictly newer native frame.
                # Never apply this to a Qt rejection, mouse decision or an
                # unknown/uncertain response; those may already have effects.
                with self.changed:
                    self.input_ack = "not-dispatched"
                    if not self.closed.is_set():
                        self.min_serial = max(self.min_serial, consumed_serial + 1)
                        self.attempted = False
                        self.input_continues = True
                return False
            if (
                response.status != 200
                or ack.get("input_dispatched") is not True
                or ack.get("operation_success_not_asserted") is not True
            ):
                self.input_ack = "rejected"
                self._finish("input-rejected")
                return False
            self.input_ack = "dispatched"
            if ack.get("navigation_dispatched") is True or (
                ack.get("interactive_input_dispatched") is True
                and self.expected
                and self.expected.get("kind") == "vault_entry"
            ):
                # Native allowlisted detail-navigation only. Do not retry the
                # consumed frame or rearm a decision/unknown/uncertain input.
                with self.changed:
                    if not self.closed.is_set():
                        self.input_continues = ack.get("interactive_input_dispatched") is True
                        if not self.input_continues:
                            self.pending_inputs.clear()
                            self.continuation_scope = None
                        self.min_serial = max(self.min_serial, consumed_serial + 1)
                        self.attempted = False
                        self.changed.notify_all()
            else:
                with self.lock:
                    self.pending_inputs.clear()
                    self.continuation_scope = None
            return True
        except (OSError, TimeoutError, ValueError, ProtocolError):
            self.input_ack = "unconfirmed"
            self._finish("input-unconfirmed")
            return False

    def input(self, scope, **fields):
        overflow = False
        point = None
        with self.lock:
            if (
                not self.expected
                or self.expected.get("kind") != "vault_entry"
                or self.closed.is_set()
                or not self._human()
                or self.expires is None
                or self.clock_ms() >= self.expires
            ):
                return False
            if scope is None or scope not in (self.surface.scope, self.continuation_scope):
                return False
            if self.input_reserved or self.attempted or self.pending_inputs or self.surface.scope != scope:
                if not (self.input_reserved or self.attempted or self.input_continues):
                    return False
                if len(self.pending_inputs) >= 64:
                    overflow = True
                else:
                    self.continuation_scope = scope
                    self.pending_inputs.append(copy.deepcopy(fields))
                    self.changed.notify_all()
                    return True
            else:
                if self.surface.metadata is None:
                    return False
                self.input_reserved = True
                self.continuation_scope = scope
                point = tuple(self.surface.metadata["rect"][:2])
        if overflow:
            self._finish("input-rejected")
            return False
        if point is None:
            return False
        return self._dispatch_input(scope, point, fields)

    def _pending_input_ready(self):
        return bool(
            self.input_continues
            and self.pending_inputs
            and not self.input_reserved
            and self.surface.png
            and self.surface.scope
            and self.surface.metadata
        )

    def _reserve_pending_input(self):
        # Called under the cache lock, before another reader can admit a newer
        # key from this newly delivered frame. There is exactly one dispatcher.
        metadata, scope = self.surface.metadata, self.surface.scope
        if metadata is None or scope is None:
            raise ProtocolError("Current input frame required")
        self.input_reserved = True
        return (scope, tuple(metadata["rect"][:2]), self.pending_inputs.pop(0))

    def _dispatch_input(self, scope, point, fields):
        accepted = False
        queued = False
        terminal = None
        try:
            accepted = self.click(tuple(point), (800, 600), scope, _input=fields, _queued=True)
        finally:
            with self.changed:
                if not accepted and not self.closed.is_set():
                    # No UI input was dispatched: either a paint crossed our
                    # pre-dispatch checks or the native guards explicitly
                    # rejected this frame before any Qt key event was sent.
                    # Preserve that admitted intent at the HEAD, then wait for
                    # an actual fresh frame. Never retry an uncertain POST.
                    if not self._usable():
                        terminal = "expired"
                    elif not self._human():
                        terminal = "revoked"
                    elif len(self.pending_inputs) >= 64:
                        terminal = "input-rejected"
                    else:
                        self.pending_inputs.insert(0, copy.deepcopy(fields))
                        self.input_continues = queued = True
                self.input_reserved = False
                self.changed.notify_all()
            if terminal:
                self._finish(terminal)
        return accepted or (queued and not self.closed.is_set())

    def record_tool_result(self, result):
        self.tool_result = copy.deepcopy(result)

    def _finish(self, reason, close_stream=True, *, detail=None):
        with self.changed:
            if self.closed.is_set():
                return
            self.terminal_reason = reason
            self.terminal_detail = detail
            self.surface.invalidate()
            self.request_frame = False
            self.pending_inputs.clear()
            self.continuation_scope = None
            self.closed.set()
            self.changed.notify_all()
            review = self._review
        if reason == "invalid-frame":
            # Categories only: never log bindings, headers, URLs, fields or
            # native exception text. Diagnose the native/transport boundary.
            logging.getLogger(__name__).warning("Native review frame rejected: %s", detail or "event-validation-failed")
        if close_stream:
            self.transport.close_events()
        if review:
            view, item = review
            view.end(item, reason)

    def attach_review(self, view):
        """Only after the existing HTTP claim/access/ws paths enforce human A2F.

        The default guard is false. Merely possessing a ticket is insufficient.
        This does not implement a new human login or activate production routes.
        """
        if not isinstance(self.human_authorized, HumanSessionGuard):
            raise ProtocolError("Authenticated human session binding required")
        with self.lock:
            lease = self.lease
            expected = self.expected
            deadline = self.expires
            if not self._human() or lease is None or expected is None or deadline is None or self.closed.is_set():
                raise ProtocolError("No current human/native lease")
            reference = "native-approval-" + hashlib.sha256(lease["lease_id"].encode()).hexdigest()
            tab_id = expected["tab_id"]
        item = view.issue(reference, tab_id, self.surface)
        item["expires"] = min(item["expires"], time.monotonic() + max(0, (deadline - self.clock_ms()) / 1000))
        with self.lock:
            self._review = (view, item)
            closed = self.closed.is_set()
        if closed:
            view.end(item, self.terminal_reason)
        else:
            view.ready(item)

        def viewer_closed():
            item["closed"].wait()
            self.close()

        threading.Thread(target=viewer_closed, daemon=True).start()
        return view.status(reference)

    def close(self):
        with self.close_lock:
            credentials = self._credentials() if self.lease and not self.closed.is_set() else None
            self._finish("closed", close_stream=False)
            if credentials:
                try:
                    self.transport.post("close", credentials)
                except (OSError, ValueError, ProtocolError):
                    pass
            self.transport.close_events()
            if isinstance(self.human_authorized, HumanSessionGuard):
                self.human_authorized.close()
        for thread in (self.reader, self.worker):
            if thread and thread is not threading.current_thread():
                thread.join(timeout=1)
