"""The noVNC handoff, linked to a single tab instead of the desktop."""

import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import signal
import subprocess
import sys
import threading
import time

from http.cookies import CookieError
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import unquote

PATH = "/ladybird/linkedin-view/"
COOKIE = "__Secure-ladybird-linkedin"
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
TTL = 600
MAX_UPLOAD = 10 * 1024 * 1024
RELAY_PORT = 6095
PUBLIC_ROUTES = {
    PATH,
    *(
        PATH + part
        for part in (
            "portal.js",
            "portal.css",
            "claim",
            "claim-info",
            "access",
            "connected",
            "status",
            "finish",
            "check",
            "upload",
            "events",
        )
    ),
}
PAGE = """<!doctype html><html lang="es"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Revisar pestaña · Ladybird</title>
<link rel="stylesheet" href="portal.css">
<body><header><strong>Revisar la pestaña de Ladybird</strong><p id="status" role="status">Abriendo el visor privado…</p><button type="button" id="attach" hidden>Adjuntar archivo</button><input id="files" type="file" hidden><button type="button" id="finish" hidden>Terminar</button><p id="notice" role="status"></p></header>
<form id="human-login" hidden><label>Código de Google Authenticator <input id="human-code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><button type="submit">Continuar</button><p id="human-error" role="status"></p></form>
<main id="screen" aria-label="Pestaña de Ladybird"></main>
<script type="module" src="portal.js"></script></body></html>"""
CSS = """*{box-sizing:border-box}html,body{height:100%;margin:0}body{display:flex;flex-direction:column;background:#141724;color:#fff;font:16px system-ui,sans-serif}header{padding:10px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}p{margin:0;flex:1;font-size:14px}button{padding:8px 13px;border:0;border-radius:6px;background:#f3f4f7;color:#151827;font:inherit}main{flex:1;min-height:0;overflow:auto}#screen canvas{cursor:default!important}#notice:empty{display:none}#notice{flex-basis:100%}"""
JS = """const status = document.querySelector('#status');
const finish = document.querySelector('#finish');
const screen = document.querySelector('#screen');
const attach = document.querySelector('#attach');
const files = document.querySelector('#files');
const notice = document.querySelector('#notice');
const ticket = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
async function post(path, value = {}) {
  return fetch(path, {method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)});
}
async function authenticateHuman() {
  const session = await fetch('/ladybird/human-session', {credentials:'same-origin', cache:'no-store'});
  if (session.ok) return;
  if (session.status !== 401) throw new Error('No se pudo comprobar la sesión humana.');
  status.textContent = 'Autorizá la sesión del visor con Google Authenticator.';
  const form = document.querySelector('#human-login');
  const code = document.querySelector('#human-code');
  const error = document.querySelector('#human-error');
  const submit = form.querySelector('button');
  form.hidden = false;
  code.focus();
  await new Promise(resolve => {
    const handle = async event => {
      event.preventDefault();
      if (submit.disabled || !/^[0-9]{6}$/.test(code.value)) return;
      submit.disabled = true;
      try {
        const response = await post('/ladybird/human-session', {otp:code.value});
        if (response.status === 204) {
          form.removeEventListener('submit', handle);
          form.hidden = true;
          error.textContent = '';
          resolve();
        } else {
          error.textContent = response.status === 429
            ? 'Demasiados intentos. Esperá antes de ingresar otro código.'
            : 'El código no fue aceptado. Ingresá el código actual.';
        }
      } catch {
        error.textContent = 'No se pudo confirmar la sesión. Volvé a intentarlo desde este formulario.';
      } finally {
        code.value = '';
        submit.disabled = false;
      }
    };
    form.addEventListener('submit', handle);
  });
}
try {
  if (ticket) {
    const info = await post('claim-info', {ticket});
    if (!info.ok) throw new Error('El enlace venció o ya se usó.');
    if ((await info.json()).human_session_required) await authenticateHuman();
    const claimed = await post('claim', {ticket});
    if (!claimed.ok) throw new Error('El enlace venció o ya se usó.');
  }
  const key = await post('access');
  if (!key.ok) throw new Error('La sesión del visor no está disponible o venció.');
  const credentials = await key.json();
  const {default: RFB} = await import('./client/core/rfb.js');
  const endpoint = new URL('client/websockify', location.href);
  endpoint.protocol = 'wss:';
  const rfb = new RFB(screen, endpoint.toString(), {credentials, shared:true});
  rfb.scaleViewport = true;
  rfb.viewOnly = true;
  let connected = false;

  let uploading = false;
  let uploadAllowed = false;
  attach.addEventListener('click', () => files.click());
  files.addEventListener('change', async () => {
    const file = files.files[0];
    files.value = '';
    if (!file || !uploadAllowed || uploading) return;
    if (!file.size || file.size > 10 * 1024 * 1024) {
      notice.textContent = 'Elegí un archivo de hasta 10 MB.';
      return;
    }
    uploading = true;
    attach.disabled = true;
    notice.textContent = 'Preparando la vista previa…';
    try {
      const response = await fetch('upload', {
        method: 'POST', credentials: 'same-origin',
        headers: {'Content-Type': 'application/octet-stream', 'X-Ladybird-Filename': encodeURIComponent(file.name)},
        body: file,
      });
      const result = await response.json();
      notice.textContent = response.ok
        ? 'Revisá el archivo en WhatsApp y pulsá Enviar cuando estés listo.'
        : (result.state === 'unauthorized' ? 'El enlace ya no permite adjuntar archivos.' : result.state);
    } catch {
      notice.textContent = 'No pude confirmar la carga. Revisá la pestaña antes de volver a intentarlo.';
    } finally {
      uploading = false;
      attach.disabled = !uploadAllowed;
    }
  });

  let events;
  let nativeProgress;
  let nativeDeadline;
  let countdown;
  function renderNativeProgress() {
    const remaining = nativeDeadline === undefined ? undefined : Math.max(0, Math.ceil((nativeDeadline - performance.now()) / 1000));
    status.textContent = nativeProgress === 'waiting'
      ? 'Esperando que Dot invoque la operación. El diálogo todavía no está abierto.'
      : (remaining === 0 ? 'Se agotó el tiempo de revisión. Esperando el resultado nativo.'
        : (nativeProgress === 'reviewing' ? 'Revisá el diálogo nativo y sus botones.' : 'Actualizando el diálogo nativo.')) + (remaining === undefined ? '' : ` Quedan ${remaining} s para decidir.`);
    if (remaining > 0) countdown = setTimeout(renderNativeProgress, 250);
  }
  function update(data) {
    rfb.viewOnly = data.state !== 'ready';
    uploadAllowed = data.upload === true;
    attach.hidden = !uploadAllowed;
    attach.disabled = !uploadAllowed || uploading;
    clearTimeout(countdown);
    if (data.native && data.state === 'ready') {
      nativeProgress = data.progress?.stage ?? 'waiting';
      nativeDeadline = Number.isSafeInteger(data.progress?.remaining_ms) && data.progress.remaining_ms >= 0
        ? performance.now() + data.progress.remaining_ms : undefined;
      renderNativeProgress();
    } else {
      status.textContent = data.native ? 'Esperando el enlace autorizado de la operación.'
        : (data.state === 'ready' ? 'Control activo de esta pestaña.' : 'Dot está preparando la pestaña.');
    }
    if (!['writing', 'ready'].includes(data.state)) rfb.disconnect();
  }
  rfb.addEventListener('connect', () => {
    if (connected) return;
    connected = true;
    finish.hidden = false;
    post('connected').then(response => {
      if (!response.ok) { rfb.disconnect(); return; }
      events = new EventSource('events');
      events.addEventListener('review', event => { try { update(JSON.parse(event.data)); } catch { rfb.disconnect(); } });
      events.onerror = () => { events.close(); rfb.disconnect(); };
    }).catch(() => rfb.disconnect());
  });
  rfb.addEventListener('disconnect', () => {
    clearTimeout(countdown);
    connected = false;
    if (events) events.close();
    status.textContent = 'El visor quedó cerrado.';
    finish.hidden = true;
    attach.hidden = true;
    uploadAllowed = false;
  });
  finish.addEventListener('click', async () => {
    rfb.disconnect();
    await post('finish');
  }, {once:true});
} catch (error) { status.textContent = error.message; }"""


def digest(value):
    return hashlib.sha256(value.encode("ascii")).digest()


class ReviewView:
    def __init__(self, origin, framebuffer):
        self.origin = origin
        self.framebuffer = framebuffer
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.issue_lock = threading.RLock()
        self.current = None
        self.csp = (
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            f"connect-src 'self' {origin.replace('https:', 'wss:', 1)}; "
            "img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'"
        )

    def issue(self, reference, tab, surface):
        with self.issue_lock:
            return self._issue(reference, tab, surface)

    def _issue(self, reference, tab, surface):
        with self.lock:
            if self.current and self.current["phase"] in ("writing", "ready"):
                raise RuntimeError("Ya hay una vista interactiva abierta.")
        framebuffer = self.framebuffer(surface)
        framebuffer.on_state_changed = self.notify_changed
        ready_read, ready_write = os.pipe()
        relay = None
        try:
            relay = subprocess.Popen(
                [
                    "/usr/bin/python3",
                    "-I",
                    "-B",
                    str(Path(__file__).with_name("review_websockify.py")),
                    str(ready_write),
                    str(framebuffer.server_address[1]),
                ],
                pass_fds=(ready_write,),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        except Exception:
            os.close(ready_read)
            framebuffer.close_view()
            raise
        finally:
            os.close(ready_write)
        completed = threading.Event()
        ready = []

        def startup_event():
            try:
                ready.append(os.read(ready_read, 1) == b"R")
            finally:
                os.close(ready_read)
                completed.set()

        reader = threading.Thread(target=startup_event, daemon=True)
        reader.start()
        # Known one-shot startup deadline. No port/process/status polling.
        if not completed.wait(3) or ready != [True]:
            self.stop_relay(relay)
            framebuffer.close_view()
            reader.join(timeout=1)
            raise RuntimeError("El relay no confirmó el evento de escucha privada.")
        item = {
            "reference": reference,
            "tab": tab,
            "site": surface.origin,
            "ticket": secrets.token_urlsafe(32),
            "cookie": None,
            "expires": time.monotonic() + TTL,
            "phase": "writing",
            "relay": relay,
            "framebuffer": framebuffer,
            "viewed": threading.Event(),
            "closed": threading.Event(),
            "upload_lock": threading.Lock(),
        }
        with self.lock:
            self.current = item
        return item

    def notify_changed(self):
        with self.changed:
            self.changed.notify_all()

    def stop_relay(self, process):
        try:
            if sys.platform == "win32":
                process.terminate()
            else:
                os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                if sys.platform == "win32":
                    process.kill()
                else:
                    os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()

    def phase(self, item):
        return "expired" if time.monotonic() >= item["expires"] else item["phase"]

    def status(self, reference):
        with self.lock:
            item = self.current
            if not item or item["reference"] != reference:
                return None
            phase = self.phase(item)
            result = {"review_state": phase, "expires_in_seconds": max(0, int(item["expires"] - time.monotonic()))}
            if item["ticket"] and phase in ("writing", "ready"):
                result["review_url"] = f"{self.origin}{PATH}#{item['ticket']}"
            return result

    def ready(self, item):
        with self.lock:
            if self.current is item and self.phase(item) == "writing":
                item["phase"] = "ready"
                self.changed.notify_all()

    def end(self, item, state):
        with self.lock:
            if self.current is not item or item["closed"].is_set() or item.get("ending"):
                return
            item["ending"] = True
            item["phase"] = state
            item["ticket"] = item["cookie"] = None
            self.changed.notify_all()
        try:
            try:
                self.stop_relay(item["relay"])
            finally:
                item["framebuffer"].close_view()
        finally:
            item["closed"].set()
            item["viewed"].set()

    def claim(self, token, handler=None):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            return None
        with self.lock:
            item = self.current
            if (
                not item
                or not item["ticket"]
                or item.get("claiming")
                or item.get("ending")
                or self.phase(item) not in ("writing", "ready")
                or not hmac.compare_digest(digest(item["ticket"]), digest(token))
            ):
                return None
            item["claiming"] = True
        try:
            native_claim = item.get("native_claim")
            if native_claim and (handler is None or not native_claim(handler)):
                return None
            with self.lock:
                if self.current is not item or item.get("ending") or self.phase(item) not in ("writing", "ready"):
                    return None
                value = secrets.token_urlsafe(32)
                item["cookie"] = digest(value)
                item["ticket"] = None
                remaining = max(1, int(item["expires"] - time.monotonic()))
        finally:
            with self.lock:
                item["claiming"] = False
        return f"{COOKIE}={value}; Path={PATH}; Max-Age={remaining}; Secure; HttpOnly; SameSite=Strict"

    def claim_info(self, token):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            return None
        with self.lock:
            item = self.current
            if (
                not item
                or not item["ticket"]
                or item.get("ending")
                or self.phase(item) not in ("writing", "ready")
                or not hmac.compare_digest(digest(item["ticket"]), digest(token))
            ):
                return None
            return {"human_session_required": bool(item.get("native_claim"))}

    def authorized(self, handler):
        try:
            cookie = SimpleCookie(handler.headers.get("Cookie", "")).get(COOKIE)
        except CookieError:
            return None
        with self.lock:
            item = self.current
            if (
                not item
                or item["cookie"] is None
                or not cookie
                or not TOKEN.fullmatch(cookie.value)
                or self.phase(item) not in ("writing", "ready")
                or not hmac.compare_digest(item["cookie"], digest(cookie.value))
            ):
                return None
            native_authorized = item.get("native_authorized")
            if native_authorized and not native_authorized(handler):
                return None
            return item

    def reply(self, handler, status, body, mime="application/json", *, cookie=None):
        handler.respond(status, body.encode("utf-8"), mime, cookie=cookie, csp_override=self.csp)

    def upload(self, handler):
        item = self.authorized(handler)
        if (
            item is None
            or handler.command != "POST"
            or handler.headers.get_all("Origin") != [self.origin]
            or handler.headers.get_content_type() != "application/octet-stream"
            or not self.can_upload(item)
        ):
            return handler.respond_state(403, "unauthorized")
        try:
            names = handler.headers.get_all("X-Ladybird-Filename", [])
            if len(names) != 1 or len(names[0]) > 1024:
                raise ValueError
            filename = unquote(names[0], errors="strict").strip()
            if (
                not filename
                or len(filename.encode("utf-8")) > 200
                or filename in (".", "..")
                or any(char in filename for char in "/\\")
                or not filename.isprintable()
            ):
                raise ValueError
            lengths = handler.headers.get_all("Content-Length", [])
            if len(lengths) != 1 or not lengths[0].isdigit():
                raise ValueError
            length = int(lengths[0])
        except (UnicodeError, ValueError):
            return handler.respond_state(400, "Archivo inválido.")
        if not 0 < length <= MAX_UPLOAD:
            return handler.respond_state(413, "Elegí un archivo de hasta 10 MB.")
        if not item["upload_lock"].acquire(blocking=False):
            return handler.respond_state(409, "Hay otro archivo en preparación.")
        try:
            content = handler.rfile.read(length)
            if len(content) != length:
                return handler.respond_state(400, "La carga quedó incompleta.")
            if not self.can_upload(item):
                return handler.respond_state(410, "La vista venció o se cerró.")
            media_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
            item["framebuffer"].surface.upload_document(filename, media_type, content)
        except RuntimeError as exc:
            return handler.respond_state(409, str(exc))
        except (OSError, ValueError):
            return handler.respond_state(400, "No pude preparar el archivo.")
        except Exception:
            return handler.respond_state(502, "Ladybird no pudo mostrar la vista previa.")
        finally:
            item["upload_lock"].release()
        return handler.respond_state(200, "preview")

    def can_upload(self, item):
        if not item or not item["viewed"].is_set() or self.phase(item) != "ready":
            return False
        surface = item["framebuffer"].surface
        return hasattr(surface, "upload_document") and not surface.final_click

    def events(self, handler):
        item = self.authorized(handler)
        if not item or handler.headers.get("Last-Event-ID"):
            return handler.respond_state(403, "unauthorized")
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("X-Accel-Buffering", "no")
        handler.send_header("Connection", "close")
        handler.end_headers()
        previous = None
        try:
            with self.changed:
                while True:
                    state = dict(
                        state=self.phase(item), upload=self.can_upload(item), native=bool(item.get("native_approval"))
                    )
                    if state["native"]:
                        state["progress"] = item["framebuffer"].surface.review_progress()
                    if state != previous:
                        handler.wfile.write(b"event: review\ndata: " + json.dumps(state).encode() + b"\n\n")
                        handler.wfile.flush()
                        previous = state
                    if item["closed"].is_set() or state["state"] not in ("writing", "ready"):
                        break
                    # Woken by lifecycle mutation, or this exact lease deadline.
                    self.changed.wait(max(0, item["expires"] - time.monotonic()))
        except OSError:
            pass
        finally:
            handler.close_connection = True

    def handle(self, handler):
        path = handler.path
        if not handler.trusted_host():
            return handler.respond_state(404, "unavailable")
        if path == PATH + "upload":
            return self.upload(handler)
        if handler.command in ("GET", "HEAD"):
            if path == PATH + "events":
                return self.events(handler)
            if path == PATH + "check":
                # The local reverse proxy uses this before serving assets or upgrading to WebSocket.
                upgrade = handler.headers.get("X-View-Upgrade", "").lower()
                if not self.authorized(handler) or (
                    upgrade == "websocket" and handler.headers.get("Origin") != self.origin
                ):
                    return handler.respond_state(403, "unauthorized")
                return handler.respond_state(200, "authorized")
            if path == PATH:
                return self.reply(handler, 200, PAGE, "text/html; charset=utf-8")
            if path == PATH + "portal.js":
                return self.reply(handler, 200, JS, "text/javascript; charset=utf-8")
            if path == PATH + "portal.css":
                return self.reply(handler, 200, CSS, "text/css; charset=utf-8")
            if path == PATH + "status":
                item = self.authorized(handler)
                if not item:
                    return handler.respond_state(403, "unauthorized")
                return self.reply(
                    handler, 200, json.dumps({"state": self.phase(item), "upload": self.can_upload(item)})
                )
            return handler.respond_state(404, "unavailable")

        if (
            handler.command != "POST"
            or handler.headers.get_all("Origin") != [self.origin]
            or handler.headers.get_content_type() != "application/json"
        ):
            return handler.respond_state(403, "unauthorized")
        try:
            size = int(handler.headers.get("Content-Length", "0"))
            if not 0 < size <= 256:
                raise ValueError
            form = json.loads(handler.rfile.read(size))
            if not isinstance(form, dict):
                raise ValueError
        except (OSError, ValueError):
            return handler.respond_state(400, "unavailable")

        if path == PATH + "claim-info" and set(form) == {"ticket"}:
            information = self.claim_info(form["ticket"])
            if information is None:
                return handler.respond_state(410, "expired")
            return self.reply(handler, 200, json.dumps(information))
        if path == PATH + "claim" and set(form) == {"ticket"}:
            issued = self.claim(form["ticket"], handler)
            return handler.respond_state(200 if issued else 410, "waiting" if issued else "expired", cookie=issued)
        item = self.authorized(handler)
        if not item or form:
            return handler.respond_state(403, "unauthorized")
        if path == PATH + "access":
            return self.reply(handler, 200, json.dumps({"password": item["framebuffer"].password}))
        if path == PATH + "connected":
            item["viewed"].set()
            with self.changed:
                self.changed.notify_all()
            return handler.respond_state(200, self.phase(item))
        if path == PATH + "finish":
            self.end(item, "closed")
            return handler.respond_state(
                200, "closed", cookie=f"{COOKIE}=; Path={PATH}; Max-Age=0; Secure; HttpOnly; SameSite=Strict"
            )
        return handler.respond_state(404, "unavailable")
