#!/usr/bin/env python3
"""Verify the packaged desktop through its MCP endpoint, without desktop automation."""

import argparse
import base64
import json
import os
import secrets
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request

from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_app_mode_e2e import mcp_call
from test_app_mode_e2e import mcp_rpc
from test_app_mode_e2e import stop_proc
from test_app_mode_e2e import wait_for_webmcp_ready

NATIVE_TOOLS = {"list_tabs", "get_active_tab", "list_page_tools", "call_page_tool"}
DESKTOP_TOOLS = {"get_guest_screen", "click_guest_screen", "type_guest_text", "press_guest_key"}
PAGE_TOOLS = {"get_guest_desktop", "open_guest_app", "list_guest_directory", "read_guest_text"}


def capture_screen(url, token, destination=None):
    result = mcp_rpc(url, token, "tools/call", {"name": "get_guest_screen"})["result"]
    assert not result["isError"], result["content"]
    metadata = next(item for item in result["content"] if item["type"] == "text")
    image = next(item for item in result["content"] if item["type"] == "image")
    assert image["mimeType"] == "image/png"
    png = base64.b64decode(image["data"], validate=True)
    assert png[:8] == b"\x89PNG\r\n\x1a\n" and png[12:16] == b"IHDR"
    width, height = struct.unpack(">II", png[16:24])
    bounds = json.loads(metadata["text"])
    assert (width, height) == (bounds["width"], bounds["height"]) == (1200, 800), bounds
    assert bounds["untrusted_visual_content"]
    if destination is not None:
        destination.write_bytes(png)
    return png


def verify_desktop_controls(url, token, page_tool, evidence_dir):
    def control(name, **arguments):
        is_error, payload = mcp_call(url, token, name, arguments)
        assert not is_error and payload["delivered"], payload

    if evidence_dir is not None:
        evidence_dir.mkdir(parents=True, exist_ok=True)
    before = capture_screen(url, token, evidence_dir / "01-unkernel-desktop.png" if evidence_dir else None)
    blocked, _ = mcp_call(url, token, "click_guest_screen", {"x": 1200, "y": 799})
    assert blocked, "A coordinate outside the guest must be rejected"
    blocked, _ = mcp_call(url, token, "press_guest_key", {"key": "Ctrl+V"})
    assert blocked, "Host clipboard shortcuts must be rejected"
    blocked, _ = mcp_call(url, token, "type_guest_text", {"text": "\ue009v"})
    assert blocked, "Text must not encode a WebDriver modifier key"

    # These points target the Terminal dock icon and its text area at 1200 by 800.
    control("click_guest_screen", x=573, y=774)
    deadline = time.monotonic() + 10
    while {"app": "terminal", "visible": True} not in page_tool("get_guest_desktop")["openWindows"]:
        if time.monotonic() >= deadline:
            raise AssertionError("The guest Terminal did not open from the dock click")
        time.sleep(0.2)
    control("click_guest_screen", x=600, y=365)
    control("type_guest_text", text="echo MCP-portable > mcp-visual-proof.txt")
    control("press_guest_key", key="Enter")
    deadline = time.monotonic() + 10
    while True:
        proof = page_tool("read_guest_text", {"file": "mcp-visual-proof.txt"})
        if proof.get("text") == "MCP-portable\n":
            break
        if time.monotonic() >= deadline:
            raise AssertionError(f"Keyboard input did not reach the Alpine Terminal: {proof}")
        time.sleep(0.2)
    after = capture_screen(url, token, evidence_dir / "02-unkernel-terminal.png" if evidence_dir else None)
    assert before != after, "The screenshot did not update after pointer and keyboard input"


def test_agent(browser, desktop, evidence_dir=None):
    with TemporaryDirectory(prefix="uk-", ignore_cleanup_errors=True) as temp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        url = f"http://127.0.0.1:{port}/mcp"
        token = secrets.token_hex(32)
        env = dict(os.environ, LADYBIRD_EXPERIMENTAL_JSPI="1", TEMP=temp, TMP=temp)
        env.pop("LADYBIRD_SOURCE_DIR", None)
        if sys.platform == "win32":
            system_root = Path(os.environ["SystemRoot"])
            env["PATH"] = os.pathsep.join(map(str, (browser.parent, system_root / "System32", system_root)))
        flags = [
            str(browser),
            "--app-dir",
            str(desktop),
            "--temporary-profile",
            "--disable-http-disk-cache",
            "--disable-sql-database",
            "--headless=manual",
            "--mcp-auto-approve",
            f"--mcp={port}",
            "--mcp-token",
            token,
            "--window-width",
            "1200",
            "--window-height",
            "800",
            "--device-pixel-ratio",
            "1",
        ]
        # Auto-approval is supported only by the isolated headless test. GUI sessions
        # continue to prompt for page tool calls.
        browser_process = subprocess.Popen(
            flags,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
        try:
            deadline = time.monotonic() + 20
            while True:
                if browser_process.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError(
                        f"Unkernel desktop failed to start its local MCP server (exit {browser_process.poll()})"
                    )
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                        break
                except OSError:
                    time.sleep(0.25)

            unauthenticated = urllib.request.Request(
                url,
                data=b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(unauthenticated, timeout=5):
                    raise AssertionError("MCP requests without a token must be rejected")
            except urllib.error.HTTPError as error:
                assert error.code in (401, 403), error.code

            tab_id, _ = wait_for_webmcp_ready(url, token, "get_guest_desktop")
            native = mcp_rpc(url, token, "tools/list")["result"]["tools"]
            assert {tool["name"] for tool in native} == NATIVE_TOOLS | DESKTOP_TOOLS, native
            is_error, tools = mcp_call(url, token, "list_page_tools", {"tab_id": tab_id})
            assert not is_error and {tool["name"] for tool in tools["tools"]} == PAGE_TOOLS, tools
            for blocked_tool in ("take_screenshot", "click", "type_text", "eval_js", "upload_file", "open_tab"):
                blocked, _ = mcp_call(url, token, blocked_tool, {"tab_id": tab_id})
                assert blocked, f"The desktop MCP must not expose {blocked_tool}"
            blocked, _ = mcp_call(url, token, "get_guest_screen", {"tab_id": tab_id + 1})
            assert blocked, "The guest screen tool must not accept a browser tab target"

            def page_tool(name, arguments=None):
                is_error, response = mcp_call(
                    url,
                    token,
                    "call_page_tool",
                    {
                        "tab_id": tab_id,
                        "name": name,
                        "arguments": arguments or {},
                    },
                )
                assert not is_error, response
                return response["result"]

            deadline = time.monotonic() + 20
            while not page_tool("get_guest_desktop")["running"]:
                if time.monotonic() >= deadline:
                    raise TimeoutError("The Alpine guest did not boot")
                time.sleep(0.35)

            assert page_tool("open_guest_app", {"app": "files"})["opened"]
            desktop_state = page_tool("get_guest_desktop")
            assert desktop_state["distribution"] == "alpine", desktop_state
            assert {"app": "files", "visible": True} in desktop_state["openWindows"], desktop_state
            directory = page_tool("list_guest_directory")
            assert {"name": "README", "directory": False} in directory["entries"], directory
            preview = page_tool("read_guest_text", {"file": "README"})
            assert "Welcome to unkernel" in preview["text"], preview
            assert page_tool("list_guest_directory", {"directory": ".."})["code"] == "INVALID_GUEST_PATH"
            verify_desktop_controls(url, token, page_tool, evidence_dir)
            print("PASS: bounded MCP, guest PNG, pointer click, Terminal text and Enter verified by an Alpine file")
        finally:
            stop_proc(browser_process)
            time.sleep(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("browser", type=Path)
    parser.add_argument("desktop", type=Path)
    parser.add_argument("--evidence-dir", type=Path, help="Save before and after guest screenshots here")
    options = parser.parse_args()
    test_agent(options.browser.resolve(), options.desktop.resolve(), options.evidence_dir)
