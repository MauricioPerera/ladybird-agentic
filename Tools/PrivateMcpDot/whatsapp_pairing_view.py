"""Serve one private, expiring view of the Work WhatsApp pairing screen."""

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time

from http.cookies import CookieError
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer
from typing import TYPE_CHECKING
from typing import Optional

if TYPE_CHECKING:
    from live_form_view import ReviewView
from urllib.parse import urlsplit

ORIGIN = os.environ.get("LADYBIRD_PUBLIC_ORIGIN", "")
public_url = urlsplit(ORIGIN)
HOST = public_url.hostname
if not HOST or public_url.scheme != "https" or ORIGIN != f"https://{HOST}":
    raise ValueError("LADYBIRD_PUBLIC_ORIGIN must be an HTTPS hostname without a path or port")
PATH = "/ladybird/work-link/"
PORT = 7332
TTL = 600
STABLE_SECONDS = 5
RECEIPT_SECONDS = 24 * 60 * 60
COOKIE = "__Secure-LadybirdWorkLink"
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")

SCRIPT = r"""
const status = document.querySelector('#status');
const frame = document.querySelector('#frame');
let shown;
function clearFrame() {
  frame.hidden = true;
  frame.removeAttribute('src');
  if (shown) URL.revokeObjectURL(shown);
  shown = undefined;
}
async function update() {
  try {
    const response = await fetch('frame', {cache: 'no-store', redirect: 'error'});
    if (response.ok && response.headers.get('Content-Type') === 'image/png') {
      const objectUrl = URL.createObjectURL(await response.blob());
      if (shown) URL.revokeObjectURL(shown);
      shown = objectUrl;
      frame.src = shown;
      frame.hidden = false;
      status.textContent = 'Escaneá el código con WhatsApp desde tu teléfono.';
    } else {
      clearFrame();
      const data = await response.json();
      if (data.state === 'linked') {
        status.textContent = 'WhatsApp quedó vinculado en Work. Podés cerrar esta página.';
        return;
      }
      if (data.state === 'expired' || data.state === 'unauthorized') {
        status.textContent = 'El enlace venció. Pedí un enlace nuevo desde el MCP.';
        return;
      }
      status.textContent = 'Esperando la vinculación de WhatsApp en Work…';
    }
  } catch {
    clearFrame();
    status.textContent = 'Reconectando con la pestaña de WhatsApp…';
  }
  setTimeout(update, 1000);
}
async function start() {
  const ticket = location.hash.slice(1);
  if (location.hash) history.replaceState(null, '', location.pathname);
  if (ticket) {
    try {
      const response = await fetch('claim', {
        method: 'POST', cache: 'no-store', redirect: 'error',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ticket})
      });
      if (!response.ok && response.status !== 410) throw new Error();
    } catch {
      status.textContent = 'No se pudo abrir la vista. Pedí un enlace nuevo desde el MCP.';
      return;
    }
  }
  update();
}
start();
"""
SCRIPT_HASH = base64.b64encode(hashlib.sha256(SCRIPT.encode()).digest()).decode("ascii")
HTML = f"""<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Vincular WhatsApp en Work</title>
  <style>
    :root {{ color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }}
    body {{ margin: 0 auto; padding: 1rem; max-width: 1200px; }}
    h1 {{ margin: 0; font-size: 1.35rem; }}
    p {{ min-height: 1.5em; margin: .35rem 0 1rem; }}
    img {{ width: 100%; height: auto; border-radius: .5rem; }}
  </style>
</head>
<body>
  <main>
    <h1>Vincular WhatsApp en Work</h1>
    <p id="status" role="status">Abriendo la vista privada…</p>
    <img id="frame" alt="Pantalla de vinculación de WhatsApp Web en Work" hidden>
  </main>
  <script>{SCRIPT}</script>
</body>
</html>""".encode()


def digest(value):
    return hashlib.sha256(value.encode("ascii")).digest()


class Lease:
    def __init__(self, tab_id, browser_generation, ticket):
        self.tab_id = tab_id
        self.browser_generation = browser_generation
        self.request_id = secrets.token_urlsafe(18)
        self.ticket: Optional[bytes] = digest(ticket)
        self.cookie: Optional[bytes] = None
        self.expires = time.monotonic() + TTL
        self.state = "waiting"
        self.next_frame = 0.0
        self.candidate_since = None


class PairingView:
    def __init__(self, capture, receipts_path):
        self.capture = capture
        self.lock = threading.Lock()
        self.frame_lock = threading.Lock()
        self.lease = None
        self.receipts = sqlite3.connect(receipts_path, check_same_thread=False)
        self.receipts.execute(
            "CREATE TABLE IF NOT EXISTS completed_links (request_id TEXT PRIMARY KEY, linked_at INTEGER NOT NULL)"
        )

    def issue(self, tab_id, browser_generation):
        ticket = secrets.token_urlsafe(32)
        lease = Lease(tab_id, browser_generation, ticket)
        with self.lock:
            self.lease = lease
        return {
            "url": f"{ORIGIN}{PATH}#{ticket}",
            "container_id": "work",
            "link_request_id": lease.request_id,
            "expires_in_seconds": TTL,
        }

    def status(self):
        with self.lock:
            lease = self.lease
            if not lease:
                return {"state": "idle"}
            if lease.state == "linked":
                return {"state": "linked", "link_request_id": lease.request_id}
            remaining = max(0, int(lease.expires - time.monotonic()))
            return {
                "state": lease.state if remaining else "expired",
                "link_request_id": lease.request_id,
                "expires_in_seconds": remaining,
            }

    def observe(self, lease, state):
        with self.lock:
            now = time.monotonic()
            if self.lease is not lease or lease.expires <= now:
                return "expired"
            if lease.state == "linked":
                return "linked"
            if state == "busy":
                return lease.state
            if state == "linked":
                if lease.candidate_since is None:
                    lease.candidate_since = now
                if now - lease.candidate_since < STABLE_SECONDS:
                    lease.state = "waiting"
                    return lease.state
                linked_at = int(time.time())
                with self.receipts:
                    self.receipts.execute(
                        "INSERT OR IGNORE INTO completed_links VALUES (?, ?)", (lease.request_id, linked_at)
                    )
                    self.receipts.execute(
                        "DELETE FROM completed_links WHERE linked_at < ?", (linked_at - RECEIPT_SECONDS,)
                    )
            else:
                lease.candidate_since = None
            lease.state = state
            return state

    def completions(self):
        with self.lock:
            lease = self.lease
            pending = (
                lease
                and lease.cookie is not None
                and lease.state not in {"linked", "expired"}
                and lease.expires > time.monotonic()
            )
        if lease is not None and pending and self.frame_lock.acquire(blocking=False):
            try:
                state, _ = self.capture(lease.tab_id, lease.browser_generation, include_frame=False)
                self.observe(lease, state)
            finally:
                self.frame_lock.release()
        with self.lock:
            return [
                {"link_request_id": request_id, "container_id": "work", "linked_at": linked_at}
                for request_id, linked_at in self.receipts.execute(
                    "SELECT request_id, linked_at FROM completed_links WHERE linked_at >= ? "
                    "ORDER BY linked_at DESC LIMIT 64",
                    (int(time.time()) - RECEIPT_SECONDS,),
                )
            ]

    def claim(self, ticket):
        if not isinstance(ticket, str) or not TOKEN.fullmatch(ticket):
            return None
        with self.lock:
            lease = self.lease
            if (
                not lease
                or lease.ticket is None
                or lease.state in {"linked", "expired"}
                or lease.expires <= time.monotonic()
                or not hmac.compare_digest(lease.ticket, digest(ticket))
            ):
                return None
            cookie = secrets.token_urlsafe(32)
            lease.ticket = None
            lease.cookie = digest(cookie)
            ttl = max(1, int(lease.expires - time.monotonic()))
        return f"{COOKIE}={cookie}; Path={PATH}; Max-Age={ttl}; Secure; HttpOnly; SameSite=Strict"

    def frame(self, session):
        if not isinstance(session, str) or not TOKEN.fullmatch(session):
            return "unauthorized", None
        with self.lock:
            lease = self.lease
            if not lease or lease.cookie is None or not hmac.compare_digest(lease.cookie, digest(session)):
                return "unauthorized", None
            now = time.monotonic()
            if lease.expires <= now or lease.state == "expired":
                return "expired", None
            if lease.state == "linked":
                return "linked", None
            if now < lease.next_frame or not self.frame_lock.acquire(blocking=False):
                return "waiting", None
            lease.next_frame = now + 0.75
        try:
            state, image = self.capture(lease.tab_id, lease.browser_generation)
            state = self.observe(lease, state)
            return state, image if state == "pairing" else None
        finally:
            self.frame_lock.release()


class PairingServer(ThreadingHTTPServer):
    pairing: PairingView
    review: Optional["ReviewView"] = None
    review_routes: set[str] = set()


class ViewerHandler(BaseHTTPRequestHandler):
    @property
    def viewer_server(self) -> PairingServer:
        assert isinstance(self.server, PairingServer)
        return self.server

    @property
    def pairing(self):
        return self.viewer_server.pairing

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, format, *args):
        pass

    def trusted_host(self):
        return self.headers.get_all("Host") == [HOST] and self.headers.get_all("X-Forwarded-Proto") == ["https"]

    def respond(self, status, content, mime, *, cookie=None, csp_override=None):
        try:
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-store, private")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            if mime.startswith("text/html"):
                self.send_header(
                    "Content-Security-Policy",
                    csp_override
                    or "default-src 'none'; "
                    f"script-src 'sha256-{SCRIPT_HASH}'; style-src 'unsafe-inline'; "
                    "img-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
                )
            if cookie:
                self.send_header("Set-Cookie", cookie)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(content)
        except OSError:
            self.close_connection = True

    def respond_state(self, code, state, *, cookie=None):
        self.respond(code, json.dumps({"state": state}).encode(), "application/json", cookie=cookie)

    def do_HEAD(self):
        review = self.viewer_server.review
        if review is not None and self.path in self.viewer_server.review_routes:
            return review.handle(self)
        if self.path == PATH and self.trusted_host():
            self.respond(200, HTML, "text/html; charset=utf-8")
        else:
            self.respond_state(404, "unavailable")

    def do_GET(self):
        review = self.viewer_server.review
        if review is not None and self.path in self.viewer_server.review_routes:
            return review.handle(self)
        if self.path == PATH:
            return self.do_HEAD()
        if self.path != PATH + "frame" or not self.trusted_host():
            return self.respond_state(404, "unavailable")
        if self.headers.get("Sec-Fetch-Site") not in {None, "same-origin"}:
            return self.respond_state(403, "unauthorized")
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
            state, image = self.pairing.frame(cookie.value if cookie else None)
        except CookieError:
            return self.respond_state(403, "unauthorized")
        if image:
            return self.respond(200, image, "image/png")
        code = {"unauthorized": 403, "expired": 410, "linked": 410}.get(state, 425)
        self.respond_state(code, state)

    def do_POST(self):
        review = self.viewer_server.review
        if review is not None and self.path in self.viewer_server.review_routes:
            return review.handle(self)
        if self.path != PATH + "claim" or not self.trusted_host():
            return self.respond_state(404, "unavailable")
        if self.headers.get_all("Origin") != [ORIGIN] or self.headers.get_content_type() != "application/json":
            return self.respond_state(403, "unauthorized")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 256:
                raise ValueError()
            form = json.loads(self.rfile.read(length))
            if not isinstance(form, dict) or set(form) != {"ticket"}:
                raise ValueError()
        except (OSError, ValueError):
            return self.respond_state(400, "unavailable")
        cookie = self.pairing.claim(form["ticket"])
        if not cookie:
            return self.respond_state(410, "expired")
        self.respond_state(200, "waiting", cookie=cookie)


def server(pairing, review: Optional["ReviewView"] = None, review_routes=()):
    viewer = PairingServer(("127.0.0.1", PORT), ViewerHandler)
    viewer.pairing = pairing
    viewer.review = review
    viewer.review_routes = set(review_routes)
    return viewer
