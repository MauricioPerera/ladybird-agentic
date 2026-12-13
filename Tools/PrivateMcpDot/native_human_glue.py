"""Bind the existing review lease to the existing human/native channels.

No listener, authentication mechanism, approval callback, or polling source.
All client keys and destinations are supplied by the authenticated frontend.
"""

import copy
import hashlib
import io
import json
import re
import secrets
import threading
import time

from http.cookies import CookieError
from http.cookies import SimpleCookie
from typing import TYPE_CHECKING
from typing import Callable
from typing import Optional
from typing import TypedDict
from urllib.parse import urlsplit

from PIL import Image

if TYPE_CHECKING:
    from human_approval_relay import ApprovalRelay


class ReviewEntry(TypedDict):
    reference: str
    item: dict
    browser: object
    container: str
    tab: int
    url: str
    name: str
    args: dict
    kind: str
    scope: str
    intent: str
    client: str
    operation: str
    topic: str
    destination: Optional[dict]
    current_browser: Callable[[], bool]
    relay: Optional["ApprovalRelay"]
    cookie_hash: Optional[bytes]
    dispatched: bool
    native_surface: Optional[str]
    terminal_published: bool


SENSITIVE = {
    "fill_credential": ("fill_credential", "page"),
    "login_with_credential": ("login_with_credential", "page"),
    "upload_file": ("upload_file", "page"),
    "call_page_tool": ("call_page_tool", "page"),
    "install_unpacked_extension": ("install_extension", "browser"),
    "set_extension_enabled": ("enable_extension", "browser"),
}


class ReviewFailure(ValueError):
    """Stable diagnostic category; callers must not publish exception text."""

    def __init__(self, code, detail=None):
        self.review_code = code
        super().__init__(detail or code)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def human_cookie(handler):
    values = handler.headers.get_all("Cookie", [])
    if len(values) != 1 or len(values[0]) > 8192:
        return None
    pieces = [part.strip() for part in values[0].split(";") if part.strip().startswith("__Host-ladybird-human=")]
    if len(pieces) != 1:
        return None
    try:
        cookie = SimpleCookie(pieces[0]).get("__Host-ladybird-human")
    except CookieError:
        return None
    return cookie.value if cookie and re.fullmatch(r"[A-Za-z0-9_-]{43}", cookie.value) else None


class DeferredApprovalSurface:
    """Same framebuffer object before/after claim; cache-only capture."""

    requires_full_frame = True

    def __init__(self, origin):
        self.origin = origin
        self.lock = threading.RLock()
        self.relay: Optional["ApprovalRelay"] = None
        buffer = io.BytesIO()
        Image.new("RGB", (800, 600), (28, 31, 40)).save(buffer, "PNG")
        self.neutral = buffer.getvalue()

    def capture(self):
        with self.lock:
            relay = self.relay
        return relay.surface.capture() if relay else (self.neutral, None)

    def review_progress(self):
        with self.lock:
            relay = self.relay
        if relay is None:
            return {"stage": "waiting"}
        with relay.lock:
            if relay.closed.is_set():
                return {"stage": "closed"}
            if relay.binding is None or relay.expires is None:
                return {"stage": "waiting"}
            return {
                "stage": "reviewing" if relay.surface.png and relay.surface.scope else "updating",
                "remaining_ms": max(0, relay.expires - relay.clock_ms()),
            }

    def click(self, point, size, frame_scope, count=1):
        with self.lock:
            relay = self.relay
        return bool(relay and relay.surface.click(point, size, frame_scope, count))

    def key(self, *args):
        return False

    paste = wheel = drag = key

    def key_with_frame(self, keysym, modifiers, frame_scope):
        with self.lock:
            relay = self.relay
        return bool(relay and relay.surface.key_with_frame(keysym, modifiers, frame_scope))

    def paste_with_frame(self, text, frame_scope):
        with self.lock:
            relay = self.relay
        return bool(relay and relay.surface.paste_with_frame(text, frame_scope))

    def keyboard_continuation_scope(self, scope):
        with self.lock:
            relay = self.relay
        return relay.surface.keyboard_continuation_scope(scope) if relay else None

    def wheel_with_frame(self, point, size, delta, frame_scope):
        with self.lock:
            relay = self.relay
        return bool(relay and relay.surface.wheel_with_frame(point, size, delta, frame_scope))


class NativeHumanReviews:
    def __init__(
        self, view, relay_module, session_factory, transport_factory, publish, event_descriptor, *, clock=time.monotonic
    ):
        self.view = view
        self.module = relay_module
        self.session_factory = session_factory
        self.transport_factory = transport_factory
        self.publish = publish
        self.event_descriptor = event_descriptor
        self.clock = clock
        self.lock = threading.RLock()
        self.entries: dict[str, ReviewEntry] = {}

    def open(
        self,
        browser,
        container,
        tab,
        approval: Optional[dict],
        intent,
        client_key,
        current_browser,
        *,
        native_surface: Optional[str] = None,
    ) -> dict:
        if not isinstance(client_key, str) or not re.fullmatch(r"[a-f0-9]{64}", client_key):
            raise ValueError("Authenticated connector instance required")
        if native_surface is not None:
            if native_surface not in ("notifications", "vault") or approval is not None:
                raise ValueError("Unsupported native surface")
            approval = dict(
                name="site_permission_notifications" if native_surface == "notifications" else "vault_entry",
                arguments=dict(tab_id=tab),
            )
        if not isinstance(approval, dict) or set(approval) - {"name", "arguments", "kind"}:
            raise ValueError("Expected next native tool as data")
        name, args = approval.get("name"), approval.get("arguments")
        operations = SENSITIVE if native_surface is None else {approval["name"]: (approval["name"], "page")}
        if (
            not isinstance(name, str)
            or name not in operations
            or not isinstance(args, dict)
            or len(canonical(args).encode()) > 8192
        ):
            raise ValueError("Unsupported native approval operation")
        kind, scope = operations[name]
        requested_kind = approval.get("kind", kind)
        if requested_kind != kind and not (name == "call_page_tool" and requested_kind == "egress_call_page_tool"):
            raise ValueError("Native approval kind differs")
        if scope == "page" and args.get("tab_id") != tab:
            raise ValueError("Native operation must target this exact tab")
        if name == "set_extension_enabled" and args.get("enabled") is not True:
            raise ValueError("Disabling an extension does not use this approval")
        if not isinstance(intent, str) or len(intent) > 500:
            raise ValueError("Describe the intended operation")
        if (
            not isinstance(container, str)
            or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", container)
            or type(tab) is not int
            or tab < 0
        ):
            raise ValueError("Exact native profile and tab required")
        selected = self._tab(browser, container, tab, current_browser)
        address = urlsplit(selected["url"])
        if address.scheme not in ("http", "https") or not address.hostname:
            raise ValueError("A web document is required")
        if scope == "browser" and not selected.get("is_active"):
            raise ValueError("Browser-wide approval must use the active tab")
        descriptor = copy.deepcopy(self.event_descriptor())
        if (
            not isinstance(descriptor, dict)
            or not isinstance(descriptor.get("arguments"), dict)
            or not isinstance(descriptor["arguments"].get("topic"), str)
        ):
            raise ReviewFailure("REVIEW_CONFIGURATION_REQUIRED")
        operation = secrets.token_urlsafe(32)
        reference = "native-handoff-" + operation
        surface = DeferredApprovalSurface(address.scheme + "://" + address.netloc)
        with self.view.issue_lock:
            item = self.view.issue(reference, tab, surface)
            entry = ReviewEntry(
                reference=reference,
                item=item,
                browser=browser,
                container=container,
                tab=tab,
                url=selected["url"],
                name=name,
                args=copy.deepcopy(args),
                kind=requested_kind,
                scope=scope,
                intent=intent,
                client=client_key,
                operation=operation,
                topic=descriptor["arguments"]["topic"],
                destination=None,
                current_browser=current_browser,
                relay=None,
                cookie_hash=None,
                dispatched=False,
                native_surface=native_surface,
                terminal_published=False,
            )
            item["native_approval"] = entry
            item["native_claim"] = lambda handler: self.claim(entry, handler)
            item["native_authorized"] = lambda handler: self.authorized(entry, handler)
            with self.lock:
                self.entries[operation] = entry

            def expired():
                if not item["closed"].wait(max(0, item["expires"] - self.clock())):
                    self.view.end(item, "expired")

            def closed():
                item["closed"].wait()
                with self.lock:
                    self.entries.pop(operation, None)
                relay = entry["relay"]
                if relay is not None:
                    relay.close()

            threading.Thread(target=expired, daemon=True).start()
            threading.Thread(target=closed, daemon=True).start()
        descriptor["arguments"] = dict(descriptor["arguments"], containerId=container, operationId=operation)
        result: dict = dict(
            operationId=operation,
            container_id=container,
            tab_id=tab,
            event=descriptor,
            continuation="register_the_returned_event_then_wait_for_native_review_available",
        )
        if native_surface is None:
            result["tool"] = name
        else:
            result["nativeSurface"] = native_surface
        return result

    def bind(self, operation, client_key, registration):
        with self.lock:
            entry = self.entries.get(operation)
            if not entry or entry["client"] != client_key or entry["item"]["closed"].is_set():
                raise ValueError("Native operation does not belong to this authenticated credential")
            if (
                not isinstance(registration, dict)
                or not re.fullmatch(r"[a-f0-9]{64}", registration.get("id", ""))
                or not re.fullmatch(r"[a-f0-9]{32}", registration.get("generation", ""))
            ):
                raise ValueError("Verified operation registration required")
            # These values are stamped by the authenticated MCP server after
            # validating the registered event arguments. Compare before changing
            # destination or revoking, so a bad profile can be corrected safely.
            if registration.get("containerId") != entry["container"] or registration.get("topic") != entry["topic"]:
                raise ValueError("Operation profile/topic differs from verified callback scope")
            previous = entry["destination"]
            if previous and (
                previous["id"] != registration["id"] or previous["generation"] != registration["generation"]
            ):
                raise ValueError("A different callback cannot take over or cancel a native operation")
            if registration.get("active") is not True:
                if previous:
                    self.view.end(entry["item"], "revoked")
                return {"bound": False}
            if previous:
                return {"bound": True}
            entry["destination"] = copy.deepcopy(registration)
            status = self.view.status(entry["reference"])
            if not status or not status.get("review_url"):
                raise ReviewFailure("REVIEW_EXPIRED")
            event = dict(
                source="ladybird",
                tipo="native_review_available",
                operationId=operation,
                containerId=entry["container"],
                tab_id=entry["tab"],
                page_url=entry["url"],
                review_url=status["review_url"],
                intent=entry["intent"],
                recipient_subscription_id=registration["id"],
                recipient_generation=registration["generation"],
            )
        if self.publish(event) is not True:
            with self.lock:
                entry["destination"] = None
            raise ValueError("Native review link event was not accepted")
        return {"bound": True}

    @staticmethod
    def _tab(browser, container, tab, current_browser):
        if not current_browser():
            raise ReviewFailure("REVIEW_SCOPE_UNAVAILABLE", "Browser generation changed")
        # Open, human claim and tool dispatch are separate requests. A cached
        # browser may still carry the expired budget of a previous viewer.
        browser.deadline = time.monotonic() + 8
        selected = next(
            (
                row
                for row in browser.call("list_tabs").get("tabs", [])
                if row.get("id") == tab and row.get("container_id") == container
            ),
            None,
        )
        if (
            not selected
            or selected.get("agent_permission_mode") == "blocked"
            or selected.get("mcp_access_mode") in ("none", "blocked")
        ):
            raise ReviewFailure("REVIEW_SCOPE_UNAVAILABLE")
        return selected

    def claim(self, entry, handler):
        cookie = human_cookie(handler)
        if not cookie or not entry["destination"]:
            return False
        relay = None
        guard = None
        try:
            session = self.session_factory(cookie)
            guard = self.module.HumanSessionGuard.from_current(session.current)
            guard.watch_events(session.open_events, session.close_events)
            selected = self._tab(entry["browser"], entry["container"], entry["tab"], entry["current_browser"])
            if selected["url"] != entry["url"] or (entry["scope"] == "browser" and not selected.get("is_active")):
                raise ValueError("Review document changed before claim")
            relay = self.module.ApprovalRelay(self.transport_factory(), guard.actor, human_authorized=guard)
            relay.on_status_changed = self.view.notify_changed
            relay.start()
            relay.arm(
                tab_id=entry["tab"],
                container_id=entry["container"],
                kind=entry["kind"],
                operation_scope=entry["scope"],
                page_url=entry["url"],
            )
            if entry["kind"] in ("site_permission_notifications", "vault_entry"):
                relay.present()
            with self.lock:
                if entry["item"]["closed"].is_set() or entry["relay"]:
                    raise ValueError("Review already claimed or closed")
                entry["relay"] = relay
                entry["cookie_hash"] = hashlib.sha256(cookie.encode()).digest()
                entry["item"]["expires"] = min(
                    entry["item"]["expires"], self.clock() + max(0, (relay.expires - relay.clock_ms()) / 1000)
                )
                entry["item"]["framebuffer"].surface.relay = relay
            self.view.ready(entry["item"])

            # One existing lease/ReviewView. No attach_review()/second viewer.
            def native_closed():
                relay.closed.wait()
                self.view.end(entry["item"], relay.terminal_reason or "closed")
                self._publish_closed(entry, relay.terminal_reason or "closed")

            threading.Thread(target=native_closed, daemon=True).start()
            event = dict(
                source="ladybird",
                tipo="native_review_ready",
                operationId=entry["operation"],
                containerId=entry["container"],
                tab_id=entry["tab"],
                origin=relay.expected["origin"],
                page_url=relay.expected["page_url"],
                tool=entry["name"],
                tool_args=copy.deepcopy(entry["args"]),
                intent=entry["intent"],
                recipient_subscription_id=entry["destination"]["id"],
                recipient_generation=entry["destination"]["generation"],
            )
            if entry["native_surface"] is not None:
                event.pop("tool", None)
                event.pop("tool_args", None)
                event["nativeSurface"] = entry["native_surface"]
            with self.lock:
                if relay.closed.is_set() or self.publish(event) is not True:
                    raise ValueError("Continuation event was not accepted")
            return True
        except (OSError, ValueError, self.module.ProtocolError):
            self._publish_closed(entry, relay.terminal_reason if relay and relay.terminal_reason else "unavailable")
            if relay:
                relay.close()
            elif guard is not None:
                guard.close()
            self.view.end(entry["item"], "failed")
            return False

    def _publish_closed(self, entry, reason):
        allowed = {
            "closed",
            "expired",
            "revoked",
            "channel-closed",
            "surface-ended",
            "decision-approved",
            "decision-denied",
            "ui-unavailable",
            "input-rejected",
            "input-unconfirmed",
            "invalid-frame",
            "surface-unavailable",
            "unavailable",
        }
        with self.lock:
            destination = entry["destination"]
            if not destination or entry["terminal_published"]:
                return
            entry["terminal_published"] = True
            event = dict(
                source="ladybird",
                tipo="native_review_closed",
                operationId=entry["operation"],
                containerId=entry["container"],
                recipient_subscription_id=destination["id"],
                recipient_generation=destination["generation"],
                reason=reason if reason in allowed else "unavailable",
            )
            if entry["native_surface"] is not None:
                event["nativeSurface"] = entry["native_surface"]
        # Only terminal metadata, never a page URL, intent, field or credential.
        # A closed/revoked destination may reject it; do not repeat any action.
        try:
            self.publish(event)
        except (OSError, ValueError):
            pass

    def authorized(self, entry, handler):
        cookie = human_cookie(handler)
        relay = entry["relay"]
        return bool(
            cookie
            and entry["cookie_hash"]
            and secrets.compare_digest(hashlib.sha256(cookie.encode()).digest(), entry["cookie_hash"])
            and relay
            and not relay.closed.is_set()
            and relay.human_authorized()
        )

    def take(self, client_key, method, params) -> dict:
        if method != "tools/call" or params.get("name") not in SENSITIVE:
            return {"state": "unrelated"}
        with self.lock:
            candidates = [
                row
                for row in self.entries.values()
                if row["client"] == client_key and not row["item"]["closed"].is_set()
            ]
            if not candidates:
                return {"state": "unrelated"}
            if len(candidates) != 1:
                raise ValueError("Ambiguous native review")
            entry = candidates[0]
            if entry["name"] != params.get("name") or canonical(entry["args"]) != canonical(
                params.get("arguments", {})
            ):
                raise ValueError("Next operation differs from the human review")
            if entry["dispatched"]:
                raise ValueError("Native review already consumed; do not retry")
            relay = entry["relay"]
            if not relay:
                raise ValueError("Wait for native_review_ready before invoking the native tool")
            selected = self._tab(entry["browser"], entry["container"], entry["tab"], entry["current_browser"])
            if selected["url"] != entry["url"] or (entry["scope"] == "browser" and not selected.get("is_active")):
                raise ValueError("Review tab changed")
            headers = relay.dispatch_headers()
            entry["dispatched"] = True
            return {"state": "ready", "headers": headers}

    def complete(self, client_key, correlation):
        with self.lock:
            entries = [row for row in self.entries.values() if row["client"] == client_key and row["dispatched"]]
            for entry in entries:
                relay = entry["relay"]
                if (
                    relay
                    and isinstance(correlation, str)
                    and secrets.compare_digest(relay.dispatch_correlation, correlation)
                ):
                    relay.close()
                    self.view.end(entry["item"], "tool-finished")
        return {"closed": True}
