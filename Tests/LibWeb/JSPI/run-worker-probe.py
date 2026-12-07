"""Drive the synthetic JSPI Worker or Unkernel probe through a loopback-only server."""

import argparse
import ctypes
import hashlib
import json
import mimetypes
import os
import struct
import subprocess
import sys
import time

from contextlib import nullcontext
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer
from pathlib import Path
from queue import Empty
from queue import Queue
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import unquote
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
reports = Queue()
frames = Queue()
resources = set()
UNKERNEL_VERSION = "0.2.0-261127-3b71fa5"


def wait_for_tab_window(process, expected):
    """Find the test process's visible native window by its result title."""
    if sys.platform != "win32":
        raise RuntimeError("Native window probes require Windows")
    user32 = ctypes.WinDLL("user32")
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    title = ctypes.create_unicode_buffer(256)
    matched = None

    @callback_type
    def inspect_window(window, _):
        nonlocal matched
        handle = wintypes.HWND(window)
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(handle, ctypes.byref(owner))
        if owner.value == process.pid and user32.IsWindowVisible(handle):
            user32.GetWindowTextW(handle, title, len(title))
            if title.value.startswith(expected):
                matched = (handle, title.value)
                return False
        return True

    deadline = time.monotonic() + 5
    while matched is None and process.poll() is None and time.monotonic() < deadline:
        user32.EnumWindows(inspect_window, 0)
        if matched is None:
            time.sleep(0.1)
    return matched


def close_tab_window(process, window):
    """Close the test window normally and require a successful browser exit."""
    if sys.platform != "win32":
        raise RuntimeError("Native window probes require Windows")
    if not ctypes.WinDLL("user32").PostMessageW(window, 0x0010, 0, 0):  # WM_CLOSE
        sys.exit("Could not close the Ladybird test window")
    try:
        code = process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        sys.exit("Ladybird did not exit after its test window closed")
    if code != 0:
        sys.exit(f"Ladybird closed with exit code {code}")
    return code


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if args.unkernel and path.startswith("/unkernel/"):
            asset = (args.unkernel / path.removeprefix("/unkernel/")).resolve()
            if not asset.is_relative_to(args.unkernel):
                self.send_error(404)
                return
        else:
            name = {
                "/": "unkernel-probe.html" if args.unkernel else "worker-probe.html",
                "/worker.mjs": "worker.mjs",
            }.get(path)
            if not name:
                self.send_error(404)
                return
            asset = HERE / name
        if not asset.is_file():
            self.send_error(404)
            return
        data = asset.read_bytes()
        content_type = mimetypes.guess_type(asset)[0] or "application/octet-stream"
        if asset.suffix == ".mjs":
            content_type = "text/javascript"
        elif asset.suffix == ".wasm":
            content_type = "application/wasm"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.end_headers()
        resources.add(path)
        self.wfile.write(data)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        if args.unkernel and self.path == "/frame" and 0 < length <= 65536:
            image = self.rfile.read(length)
            if not image.startswith(b"\x89PNG\r\n\x1a\n"):
                self.send_error(400)
                return
            frames.put(image)
            self.send_response(204)
            self.end_headers()
            return
        if self.path != "/result" or not 0 < length <= 4096:
            self.send_error(400)
            return
        report = json.loads(self.rfile.read(length))
        self.send_response(204)
        self.end_headers()
        reports.put(report)

    def log_message(self, format, *args):
        pass


parser = argparse.ArgumentParser()
parser.add_argument("browser", type=Path)
parser.add_argument("--chromium", action="store_true")
parser.add_argument("--gui", action="store_true", help="Run the Unkernel probe in a visible Windows Ladybird tab")
parser.add_argument("--dependencies", type=Path)
parser.add_argument("--experimental-jspi", action="store_true", help="Enable experimental JSPI in Ladybird")
parser.add_argument("--unkernel", type=Path, help="Run the Unkernel probe with this installed package")
parser.add_argument("--frame-output", type=Path, help="Save the verified Unkernel canvas as a PNG")
parser.add_argument("--browser-log", type=Path, help="Capture browser output for this run")
parser.add_argument("--timeout", type=float, default=35)
args = parser.parse_args()
if args.gui and (os.name != "nt" or args.chromium or not args.unkernel):
    parser.error("--gui requires the Unkernel probe and Windows Ladybird")
if args.unkernel:
    package = json.loads((args.unkernel / "package.json").read_text(encoding="utf-8"))
    if package["version"] != UNKERNEL_VERSION:
        parser.error(f"expected Unkernel {UNKERNEL_VERSION}, found {package['version']}")
    args.unkernel = (args.unkernel / "dist").resolve(strict=True)
env = os.environ.copy()
env.pop("LADYBIRD_EXPERIMENTAL_JSPI", None)
if args.experimental_jspi:
    env["LADYBIRD_EXPERIMENTAL_JSPI"] = "1"
if args.dependencies:
    env["PATH"] = str(args.dependencies.resolve()) + os.pathsep + env["PATH"]

log = args.browser_log.open("wb") if args.browser_log else nullcontext()
with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, TemporaryDirectory() as profile, log as browser_log:
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    address = f"http://127.0.0.1:{server.server_port}/"
    flags = ["--headless=manual", "--profile-path", profile]
    if args.gui:
        settings = Path(profile) / "config" / "Settings.json"
        settings.parent.mkdir()
        settings.write_text(
            json.dumps({"firstRunComplete": True, "backgroundNetworking": {"enabled": False}}),
            encoding="utf-8",
        )
        flags = ["--profile-path", profile]
    if args.chromium:
        flags = [
            "--headless=new",
            f"--user-data-dir={profile}",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--no-first-run",
        ]
    process = subprocess.Popen(
        [str(args.browser.resolve()), *flags, address],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=browser_log or subprocess.DEVNULL,
        stderr=subprocess.STDOUT,
        creationflags=0 if args.gui else getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    try:
        deadline = time.monotonic() + args.timeout
        while time.monotonic() < deadline:
            try:
                result = reports.get(timeout=0.25)
                if args.unkernel and result["pass"]:
                    result["unkernel_version"] = UNKERNEL_VERSION
                    result["loopback_url"] = address
                    result["loopback_resources"] = sorted(resources)
                    if not {"/unkernel/web.mjs", "/unkernel/unkernel.wasm"} <= resources:
                        sys.exit("The browser did not load the bundled Unkernel module and kernel over loopback")
                    if args.gui:
                        tab = wait_for_tab_window(process, "Unkernel framebuffer probe PASS")
                        if tab is None:
                            sys.exit("The successful test page was not visible in Ladybird's native window")
                        if sys.platform != "win32":
                            raise RuntimeError("GUI probes require Windows")
                        window, title = tab
                        result["window_title"] = title
                        result["browser_exit_code"] = close_tab_window(process, window)
                    image = frames.get_nowait()
                    if struct.unpack(">II", image[16:24]) != (result["width"], result["height"]):
                        sys.exit("Canvas PNG dimensions differ from the report")
                    result["frame_sha256"] = hashlib.sha256(image).hexdigest()
                    if args.frame_output:
                        args.frame_output.write_bytes(image)
                print(json.dumps(result, ensure_ascii=False))
                sys.exit(0 if result["pass"] else 1)
            except Empty:
                if process.poll() is not None:
                    sys.exit(f"Browser exited before delivering a report ({process.returncode})")
        sys.exit(f"Browser did not deliver a report in {args.timeout:g} seconds")
    finally:
        if process.poll() is None:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        process.wait(timeout=10)
        server.shutdown()
