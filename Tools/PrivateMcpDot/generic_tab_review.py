"""One-tab human review using the existing viewer and A2F session; no desktop or second listener."""

import base64
import hashlib
import re
import secrets
import struct
import threading
import time

from typing import Callable
from typing import Optional
from typing import Protocol
from urllib.parse import urlsplit

KEYS = {
    0xFF08: "Backspace",
    0xFF09: "Tab",
    0xFF0D: "Enter",
    0xFF1B: "Escape",
    0xFF50: "Home",
    0xFF51: "ArrowLeft",
    0xFF52: "ArrowUp",
    0xFF53: "ArrowRight",
    0xFF54: "ArrowDown",
    0xFF55: "PageUp",
    0xFF56: "PageDown",
    0xFF57: "End",
    0xFFFF: "Delete",
}


class ScopeUnavailable(ValueError):
    review_code = "REVIEW_SCOPE_UNAVAILABLE"


class HumanGuard(Protocol):
    def __call__(self) -> bool: ...
    def check_input(self) -> bool: ...
    def close(self) -> None: ...


class ReviewState(Protocol):
    def phase(self, item: dict) -> str: ...


class SingleTabSurface:
    final_click = False

    def __init__(self, browser, container, tab, current_browser: Callable[[], bool], lock):
        self.browser, self.container, self.tab = browser, container, tab
        self.current_browser, self.lock = current_browser, lock
        self.guard: Optional[HumanGuard] = None
        self.item: Optional[dict] = None
        self.view: Optional[ReviewState] = None
        self.viewport = None
        self.origin = ""

    def selected(self):
        if not self.current_browser():
            raise ScopeUnavailable("Browser generation changed")
        self.browser.deadline = time.monotonic() + 8
        row = next(
            (r for r in self.browser.call("list_tabs").get("tabs", []) if r.get("id") == self.tab),
            None,
        )
        if not row or row.get("container_id") != self.container:
            raise ScopeUnavailable("The selected tab/profile changed")
        url = urlsplit(row.get("url", ""))
        if url.scheme not in ("https", "http") or not url.hostname:
            raise ScopeUnavailable("Only a web tab may be reviewed")
        if row.get("mcp_access_mode") in ("none", "blocked") or row.get("agent_permission_mode") == "blocked":
            raise ScopeUnavailable("The selected tab is blocked")
        return row

    def capture(self):
        with self.lock:
            try:
                row = self.selected()
                result = self.browser.rpc(
                    "tools/call",
                    {"name": "take_screenshot", "arguments": {"tab_id": self.tab}},
                )
                if not result or result.get("isError"):
                    return None, None
                blocks = [
                    b
                    for b in result.get("content", [])
                    if b.get("type") == "image" and b.get("mimeType") == "image/png"
                ]
                if len(blocks) != 1 or self.selected().get("url") != row.get("url"):
                    return None, None
                png = base64.b64decode(blocks[0]["data"], validate=True)
                if len(png) < 24 or png[:8] != b"\x89PNG\r\n\x1a\n":
                    return None, None
                self.viewport = struct.unpack(">II", png[16:24])
                parsed = urlsplit(row["url"])
                self.origin = parsed.scheme + "://" + parsed.netloc
                return png, self.scope(row)
            except (ValueError, OSError, KeyError, RuntimeError):
                return None, None

    def scope(self, row) -> tuple[str, int, str]:
        return self.container, self.tab, row["url"]

    def allowed(self):
        return bool(
            self.guard
            and self.item
            and self.view
            and not self.item["closed"].is_set()
            and self.view.phase(self.item) == "ready"
            and self.guard.check_input()
        )

    def point(self, point, size):
        if (
            not self.viewport
            or len(point) != 2
            or len(size) != 2
            or not all(type(v) is int and type(s) is int and s > 0 and 0 <= v < s for v, s in zip(point, size))
        ):
            return None
        return tuple(int(v * edge / s) for v, edge, s in zip(point, self.viewport, size))

    def click(self, point, size, scope, count=1):
        with self.lock:
            if not self.allowed():
                return False
            row = self.selected()
            coords = self.point(point, size)
            if not coords or scope != self.scope(row):
                return False
            self.browser.call(
                "click",
                tab_id=self.tab,
                x=coords[0],
                y=coords[1],
                click_count=2 if count == 2 else 1,
            )
            return True

    def wheel(self, point, size, direction):
        with self.lock:
            if not self.allowed():
                return
            self.selected()
            coords = self.point(point, size)
            if coords:
                self.browser.call(
                    "wheel",
                    tab_id=self.tab,
                    x=coords[0],
                    y=coords[1],
                    delta_y=direction * 110,
                )

    def drag(self, start, end, size):
        with self.lock:
            if not self.allowed():
                return
            self.selected()
            first, last = self.point(start, size), self.point(end, size)
            if first and last:
                self.browser.call(
                    "drag",
                    tab_id=self.tab,
                    from_x=first[0],
                    from_y=first[1],
                    to_x=last[0],
                    to_y=last[1],
                )

    def key(self, symbol, modifiers):
        with self.lock:
            if not self.allowed() or {0xFFE9, 0xFFEA, 0xFFEB, 0xFFEC} & modifiers:
                return
            self.selected()
            control = bool({0xFFE3, 0xFFE4} & modifiers)
            shift = bool({0xFFE1, 0xFFE2} & modifiers)
            if control:
                command = chr(symbol).lower() if 65 <= symbol <= 122 else ""
                if command in ("a", "c", "x", "z", "y", "v"):
                    self.browser.call(
                        "press_key",
                        tab_id=self.tab,
                        key=("Control+Shift+" if shift else "Control+") + command,
                    )
            elif symbol in KEYS:
                self.browser.call(
                    "press_key",
                    tab_id=self.tab,
                    key=("Shift+" if shift else "") + KEYS[symbol],
                )
            else:
                value = symbol & 0xFFFFFF if symbol >> 24 == 1 else symbol if symbol <= 0xFF else 0
                if 0 < value <= 0x10FFFF and chr(value).isprintable():
                    self.browser.call("type_text", tab_id=self.tab, text=chr(value), use_keyboard=True)

    def paste(self, text):
        with self.lock:
            if self.allowed() and isinstance(text, str) and 0 < len(text) <= 16000:
                self.selected()
                self.browser.call("type_text", tab_id=self.tab, text=text, use_keyboard=True)


def _bind_human_session(gateway, surface, item, view, validate):
    cookie_hash = None

    def claim(handler):
        nonlocal cookie_hash
        cookie = gateway.native_review_module.human_cookie(handler)
        if not cookie:
            return False
        guard = None
        try:
            session = gateway.native_reviews.session_factory(cookie)
            guard = gateway.human_relay_module.HumanSessionGuard.from_current(session.current)
            guard.watch_events(session.open_events, session.close_events)
            validate()
            surface.guard = guard
            cookie_hash = hashlib.sha256(cookie.encode()).digest()
            guard.on_revoke(lambda: view.end(item, "revoked"))
            return True
        except (ValueError, OSError, gateway.human_relay_module.ProtocolError):
            if guard:
                guard.close()
            return False

    def authorized(handler):
        cookie = gateway.native_review_module.human_cookie(handler)
        return bool(
            cookie
            and cookie_hash
            and secrets.compare_digest(hashlib.sha256(cookie.encode()).digest(), cookie_hash)
            and surface.guard
            and surface.guard()
        )

    item["native_claim"], item["native_authorized"] = (claim, authorized)


def open_review(gateway, browser, container, tab, current_browser, *, surface_factory=None):
    if (
        not isinstance(container, str)
        or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", container)
        or type(tab) is not int
        or tab < 0
    ):
        raise ValueError("Exact profile and tab required")
    view = gateway.live_forms
    reference = hashlib.sha256(f"human-tab:{container}:{tab}".encode()).hexdigest()
    with view.issue_lock:
        if surface_factory is None:
            surface_factory = SingleTabSurface
        surface = surface_factory(browser, container, tab, current_browser, gateway.lock)
        surface.selected()
        previous = view.status(reference)
        if previous and previous.get("review_state") == "ready":
            current = getattr(view, "current", None)
            if not current:
                raise ScopeUnavailable("The cached review source changed")
            current["framebuffer"].surface.selected()
            if not previous.get("review_url"):
                raise ValueError("The current review was already claimed; preserve its human session")
            return dict(previous, container_id=container, tab_id=tab)
        try:
            start_surface = getattr(surface, "start", None)
            if callable(start_surface):
                start_surface()
            surface.selected()
            browser.call("switch_tab", tab_id=surface.tab)
            item = view.issue(reference, tab, surface)
        except BaseException:
            close_surface = getattr(surface, "close", None)
            if callable(close_surface):
                close_surface()
            raise
        surface.item, surface.view = (item, view)
        _bind_human_session(gateway, surface, item, view, surface.selected)
        view.ready(item)

        def lifecycle():
            if not item["closed"].wait(max(0, item["expires"] - time.monotonic())):
                view.end(item, "expired")
            if surface.guard:
                surface.guard.close()
            close_surface = getattr(surface, "close", None)
            if callable(close_surface):
                close_surface()

        threading.Thread(target=lifecycle, daemon=True).start()
        return dict(view.status(reference), container_id=container, tab_id=tab)


def protect_existing(gateway, browser, container, tab, current_browser):
    """Keep existing editor/upload adapters behind the same human session gate."""
    view = gateway.live_forms
    with view.issue_lock:
        item = view.current
        expected = hashlib.sha256(f"native-tab:{container}:{tab}".encode()).hexdigest()
        if not item or item["reference"] != expected or item["tab"] != tab or view.phase(item) != "ready":
            raise ValueError("The existing review no longer matches the requested tab")
        surface = item["framebuffer"].surface
        source_current = getattr(surface, "current_browser", None)
        try:
            if not callable(source_current) or not source_current():
                raise ValueError("The native source changed")
            previous_binding = item.get("human_page_binding")
            if callable(previous_binding):
                previous_binding()
                return
        except Exception as error:
            view.end(item, "source_changed")
            raise ValueError("The existing review source changed") from error
        if item.get("cookie"):
            view.end(item, "replaced")
            raise ValueError("The previous review must be reopened with its human session")
        validator = SingleTabSurface(browser, container, tab, current_browser, gateway.lock)
        validator.selected()
        previous_input = surface.allow_input
        surface.guard = None
        _bind_human_session(gateway, surface, item, view, validator.selected)

        def permitted():
            if not previous_input() or item["closed"].is_set() or view.phase(item) != "ready":
                return False
            try:
                active_source = getattr(surface, "current_browser", None)
                if not callable(active_source) or not active_source():
                    return False
                validator.selected()
            except Exception:
                return False
            return bool(surface.guard and surface.guard.check_input())

        surface.allow_input = permitted
        original_upload = getattr(surface, "upload_document", None)
        if callable(original_upload):

            def upload_document(*args):
                if not permitted():
                    raise RuntimeError("The human session no longer authorizes this upload")
                return original_upload(*args)

            surface.upload_document = upload_document
        item["human_page_binding"] = validator.selected

        def cleanup():
            item["closed"].wait()
            if surface.guard:
                surface.guard.close()

        threading.Thread(target=cleanup, daemon=True).start()
