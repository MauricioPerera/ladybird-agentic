"""Provide an RFB session with only a scoped tab framebuffer and input callbacks."""

import hmac
import io
import secrets
import socket
import socketserver
import struct
import threading
import time

from cryptography.hazmat.decrepit.ciphers.algorithms import TripleDES
from cryptography.hazmat.primitives.ciphers import Cipher
from cryptography.hazmat.primitives.ciphers import modes
from PIL import Image

VERSION = b"RFB 003.008\n"
PIXEL_FORMAT = struct.pack(">BBBBHHHBBB3x", 32, 24, 0, 1, 255, 255, 255, 0, 8, 16)
DES_REVERSE = bytes(int(f"{value:08b}"[::-1], 2) for value in range(256))
MAX_CLIPBOARD = 16_000
FRAME_INTERVAL = 0.36
TIGHT_PNG = -260


def vnc_response(password, challenge):
    key = password.encode("ascii")[:8].ljust(8, b"\x00").translate(DES_REVERSE)
    encryptor = Cipher(TripleDES(key * 3), modes.ECB()).encryptor()
    return encryptor.update(challenge) + encryptor.finalize()


def tight_length(length):
    if length < 128:
        return bytes([length])
    if length < 16384:
        return bytes([(length & 127) | 128, length >> 7])
    return bytes([(length & 127) | 128, ((length >> 7) & 127) | 128, length >> 14])


class TabSession(socketserver.BaseRequestHandler):
    @property
    def framebuffer(self) -> "TabFramebuffer":
        assert isinstance(self.server, TabFramebuffer)
        return self.server

    def receive(self, size):
        content = bytearray()
        while len(content) < size:
            chunk = self.request.recv(size - len(content))
            if not chunk:
                raise EOFError
            content.extend(chunk)
        return bytes(content)

    def handshake(self):
        self.request.sendall(VERSION)
        if self.receive(len(VERSION)) != VERSION:
            return False
        self.request.sendall(b"\x01\x02")
        if self.receive(1) != b"\x02":
            return False
        challenge = secrets.token_bytes(16)
        self.request.sendall(challenge)
        if not hmac.compare_digest(self.receive(16), vnc_response(self.framebuffer.password, challenge)):
            reason = b"Invalid review credentials"
            self.request.sendall(struct.pack(">II", 1, len(reason)) + reason)
            return False
        self.request.sendall(b"\x00\x00\x00\x00")
        self.receive(1)
        name = b"Ladybird"
        self.request.sendall(
            struct.pack(">HH", *self.framebuffer.size) + PIXEL_FORMAT + struct.pack(">I", len(name)) + name
        )
        return True

    def frame(self, x, y, width, height):
        full_width, full_height = self.framebuffer.size
        width = min(width, full_width - x)
        height = min(height, full_height - y)
        if width <= 0 or height <= 0:
            return
        full_frame_required = getattr(self.framebuffer.surface, "requires_full_frame", False)
        if full_frame_required:
            # Native approval details must never be combined with stale pixels
            # from a prior frame, even when the RFB client asks for a small crop.
            x, y, width, height = 0, 0, full_width, full_height
        delay = FRAME_INTERVAL - (time.monotonic() - self.last_frame)
        if delay > 0:
            self.framebuffer.stopped.wait(delay)
        if self.framebuffer.stopped.is_set():
            return
        self.frame_scope = None
        png, frame_scope = self.framebuffer.surface.capture()
        original_size = struct.unpack(">II", png[16:24]) if png and len(png) >= 24 else None
        if full_frame_required and original_size != self.framebuffer.size:
            raise ValueError("Native approval frame must retain its exact viewport")
        if (
            self.tight_png
            and original_size == self.framebuffer.size
            and (x, y, width, height) == (0, 0, *self.framebuffer.size)
        ):
            pixels = png
        else:
            if png:
                with Image.open(io.BytesIO(png)) as source:
                    image = source.convert("RGB")
                    if image.size != self.framebuffer.size:
                        image = image.resize(self.framebuffer.size)
            else:
                image = Image.new("RGB", self.framebuffer.size, (28, 31, 40))
            image = image.crop((x, y, x + width, y + height))
            if self.tight_png:
                output = io.BytesIO()
                image.save(output, "PNG", compress_level=3)
                pixels = output.getvalue()
            else:
                pixels = image.tobytes("raw", "RGBX")
        encoding = TIGHT_PNG if self.tight_png else 0
        if self.tight_png:
            pixels = b"\xa0" + tight_length(len(pixels)) + pixels
        self.last_frame = time.monotonic()
        self.request.sendall(struct.pack(">BBHHHHHi", 0, 0, 1, x, y, width, height, encoding) + pixels)
        # Only completed delivery of these pixels grants the corresponding
        # input scope. A failed/partial write leaves the connection inert.
        self.frame_scope = frame_scope
        if frame_scope is not None:
            self.keyboard_scope = frame_scope

    def keyboard_frame_scope(self):
        if self.frame_scope is not None:
            return self.frame_scope
        continuation = getattr(self.framebuffer.surface, "keyboard_continuation_scope", None)
        return continuation(getattr(self, "keyboard_scope", None)) if continuation else None

    def pointer(self, mask, x, y):
        was_down = bool(self.buttons & 1)
        now_down = bool(mask & 1)
        self.buttons = mask
        point = (x, y)
        if mask & 24:
            scoped_wheel = getattr(self.framebuffer.surface, "wheel_with_frame", None)
            if scoped_wheel:
                scoped_wheel(point, self.framebuffer.size, -1 if mask & 8 else 1, self.frame_scope)
            else:
                self.framebuffer.surface.wheel(point, self.framebuffer.size, -1 if mask & 8 else 1)
            getattr(self.framebuffer, "on_state_changed", lambda: None)()
        if now_down and not was_down:
            self.press_at = point
        elif was_down and not now_down and self.press_at is not None:
            prior = self.press_at
            self.press_at = None
            if max(abs(point[0] - prior[0]), abs(point[1] - prior[1])) > 5:
                self.framebuffer.surface.drag(prior, point, self.framebuffer.size)
                getattr(self.framebuffer, "on_state_changed", lambda: None)()
            else:
                now = time.monotonic()
                same_place = self.last_click and max(abs(point[i] - self.last_click[i]) for i in (0, 1)) <= 4
                count = 2 if same_place and now - self.click_time < 0.38 else 1
                self.last_click, self.click_time = point, now
                self.framebuffer.surface.click(point, self.framebuffer.size, self.frame_scope, count)
                getattr(self.framebuffer, "on_state_changed", lambda: None)()

    def loop(self):
        while not self.framebuffer.stopped.is_set():
            message = self.receive(1)[0]
            if message == 0:
                if self.receive(19)[3:] != PIXEL_FORMAT:
                    return
            elif message == 2:
                _, count = struct.unpack(">BH", self.receive(3))
                if count > 256:
                    return
                encodings = struct.unpack(f">{count}i", self.receive(count * 4))
                self.tight_png = TIGHT_PNG in encodings
            elif message == 3:
                _, x, y, width, height = struct.unpack(">BHHHH", self.receive(9))
                self.frame(x, y, width, height)
            elif message == 4:
                down, keysym = struct.unpack(">B2xI", self.receive(7))
                if keysym in (0xFFE1, 0xFFE2, 0xFFE3, 0xFFE4, 0xFFE9, 0xFFEA, 0xFFEB, 0xFFEC):
                    if down:
                        self.modifiers.add(keysym)
                    else:
                        self.modifiers.discard(keysym)
                elif down:
                    scoped_key = getattr(self.framebuffer.surface, "key_with_frame", None)
                    if scoped_key:
                        scoped_key(keysym, self.modifiers, self.keyboard_frame_scope())
                    else:
                        self.framebuffer.surface.key(keysym, self.modifiers)
                    getattr(self.framebuffer, "on_state_changed", lambda: None)()
            elif message == 5:
                self.pointer(*struct.unpack(">BHH", self.receive(5)))
            elif message == 6:
                size = struct.unpack(">3xI", self.receive(7))[0]
                if size > MAX_CLIPBOARD:
                    return
                text = self.receive(size).decode("latin-1")
                scoped_paste = getattr(self.framebuffer.surface, "paste_with_frame", None)
                if scoped_paste:
                    scoped_paste(text, self.keyboard_frame_scope())
                else:
                    self.framebuffer.surface.paste(text)
                getattr(self.framebuffer, "on_state_changed", lambda: None)()
            else:
                return

    def handle(self):
        self.request.settimeout(20)
        with self.framebuffer.sessions_lock:
            self.framebuffer.sessions.add(self.request)
        try:
            if not self.handshake() or not self.framebuffer.operator.acquire(blocking=False):
                return
            try:
                self.buttons, self.press_at, self.last_click, self.click_time = 0, None, None, 0.0
                self.last_frame = 0.0
                self.tight_png = False
                self.frame_scope = None
                self.keyboard_scope = None
                self.modifiers = set()
                self.loop()
            finally:
                self.framebuffer.operator.release()
        except (EOFError, OSError, ValueError, struct.error):
            pass
        finally:
            with self.framebuffer.sessions_lock:
                self.framebuffer.sessions.discard(self.request)


class TabFramebuffer(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, surface):
        self.surface = surface
        png, _ = surface.capture()
        if not png:
            raise RuntimeError("Ladybird no pudo mostrar la pestaña autorizada.")
        with Image.open(io.BytesIO(png)) as frame:
            self.size = frame.size
        if not all(1 <= length <= 4096 for length in self.size):
            raise RuntimeError("El tamaño de la pestaña no es compatible con la vista.")
        self.password = secrets.token_urlsafe(6)
        self.stopped = threading.Event()
        self.operator = threading.Lock()
        self.sessions_lock = threading.Lock()
        self.sessions = set()
        super().__init__(("127.0.0.1", 0), TabSession)
        self.thread = threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
        self.thread.start()

    def close_view(self):
        self.stopped.set()
        with self.sessions_lock:
            for session in self.sessions:
                try:
                    session.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=2)
