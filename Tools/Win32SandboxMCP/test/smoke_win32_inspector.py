#!/usr/bin/env python3
# Copyright (c) 2026-present, the Ladybird developers.
# SPDX-License-Identifier: BSD-2-Clause

"""Exercise Win32SandboxMCP and the real App Mode inspector with a PE32 fixture."""

import argparse
import base64
import hashlib
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request

from pathlib import Path

MARKER = "LADYBIRD_WIN32_E2E=42"
TITLE = "Win32 fixture returned 42"
PROTOCOL = "2026-07-28"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def rpc_reply(request_id, method, params):
    return {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}


def decoded_tool_result(result, name):
    content = result.get("content", [])
    if result.get("isError"):
        raise RuntimeError(f"{name}: {content}")
    if "structuredContent" in result:
        return result["structuredContent"]
    for item in content:
        if item.get("type") == "text":
            raw = item.get("text", "")
            try:
                return json.loads(raw)
            except json.JSONDecodeError:
                return raw
    return result


def find_object(value, field):
    if isinstance(value, dict):
        if field in value:
            return value
        for child in value.values():
            found = find_object(child, field)
            if found:
                return found
    elif isinstance(value, list):
        for child in value:
            found = find_object(child, field)
            if found:
                return found
    elif isinstance(value, str) and value.strip().startswith(("{", "[")):
        try:
            return find_object(json.loads(value), field)
        except json.JSONDecodeError:
            return None
    return None


class BrowserMCP:
    def __init__(self, port, token):
        self.base = f"http://127.0.0.1:{port}"
        self.headers = {"Authorization": "Bearer " + token}
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.serial = 0

    def post(self, path, data, headers):
        request = urllib.request.Request(self.base + path, data=data, headers=self.headers | headers, method="POST")
        try:
            with self.opener.open(request, timeout=35) as response:
                body = response.read()
                session = response.headers.get("Mcp-Session-Id")
                if session:
                    self.headers["Mcp-Session-Id"] = session
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"{path} responded {error.code}: {error.read().decode(errors='replace')}") from error

    def rpc(self, method, params):
        self.serial += 1
        body = json.dumps(rpc_reply(self.serial, method, params)).encode()
        reply = self.post("/mcp", body, {"Content-Type": "application/json"})
        if "error" in reply:
            raise RuntimeError(f"Browser MCP {method}: {reply['error']}")
        return reply["result"]

    def tool(self, name, arguments):
        return self.rpc("tools/call", {"name": name, "arguments": arguments})

    def ingest(self, label, data):
        return self.post(
            "/mcp/artifacts", data, {"Content-Type": "application/octet-stream", "X-Ladybird-Artifact-Label": label}
        )

    def read_artifact(self, artifact_id):
        request = urllib.request.Request(self.base + "/mcp/artifacts/" + artifact_id, headers=self.headers)
        with self.opener.open(request, timeout=35) as response:
            return response.read(), response.headers


class SidecarMCP:
    def __init__(self, script, wine, browser, log):
        env = dict(os.environ, BERRRY_WINE_DIR=str(wine), LADYBIRD_MCP_URL=browser.base)
        env["LADYBIRD_MCP_TOKEN"] = browser.headers["Authorization"].removeprefix("Bearer ")
        if session := browser.headers.get("Mcp-Session-Id"):
            env["LADYBIRD_MCP_SESSION_ID"] = session
        self.process = subprocess.Popen(
            ["node", str(script)],
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=log,
            text=True,
            encoding="utf-8",
        )
        self.replies = queue.Queue()
        threading.Thread(target=self.collect, daemon=True).start()
        self.serial = 0

    def collect(self):
        try:
            if self.process.stdout is None:
                raise RuntimeError("Sidecar stdout is not piped")
            for reply in self.process.stdout:
                self.replies.put(json.loads(reply))
        except (UnicodeError, ValueError) as error:
            self.replies.put({"error": str(error)})
        finally:
            self.replies.put(None)

    def rpc(self, method, params):
        self.serial += 1
        if self.process.stdin is None:
            raise RuntimeError("Sidecar stdin is not piped")
        self.process.stdin.write(json.dumps(rpc_reply(self.serial, method, params)) + "\n")
        self.process.stdin.flush()
        response = self.replies.get(timeout=75)
        require(response is not None, f"Sidecar terminated during {method}")
        if "error" in response:
            raise RuntimeError(f"Sidecar MCP {method}: {response['error']}")
        require(response.get("id") == self.serial, f"Unexpected Sidecar MCP reply to {method}")
        return response["result"]

    def tool(self, name, **arguments):
        return decoded_tool_result(self.rpc("tools/call", {"name": name, "arguments": arguments}), name)


def wait_for(predicate, description, duration=30):
    deadline = time.monotonic() + duration
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {description}")


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def run(args):
    args.output.mkdir(parents=True, exist_ok=True)
    fixture = args.fixture.read_bytes()
    runtime = args.wine / "build" / "wine-assembly.wasm"
    source_revision = subprocess.check_output(["git", "-C", str(args.wine), "rev-parse", "HEAD"], text=True).strip()
    setup = (args.repo / "Tools" / "Win32SandboxMCP" / "setup-berrry-wine.mjs").read_text(encoding="utf-8")
    match = re.search(r'^const BERRRY_WINE_COMMIT = "([0-9a-f]{40})";$', setup, re.MULTILINE)
    require(match and source_revision == match[1], f"Unexpected Berrry Wine revision {source_revision}")
    fingerprints = {
        "wine_revision": source_revision,
        "wasm_sha256": sha256(runtime.read_bytes()),
        "runner_sha256": sha256((args.wine / "test" / "run.js").read_bytes()),
        "ladybird_sha256": sha256(args.ladybird.read_bytes()),
        "fixture_sha256": sha256(fixture),
    }
    (args.output / "runtime.json").write_text(json.dumps(fingerprints, indent=2) + "\n", encoding="utf-8")
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    token = os.urandom(24).hex()
    init = {"protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": {"name": "win32-e2e", "version": "1"}}
    mcp = BrowserMCP(port, token)
    with tempfile.TemporaryDirectory(prefix="ladybird-win32-e2e-", ignore_cleanup_errors=True) as temporary:
        scratch = Path(temporary)
        app = scratch / "inspector"
        shutil.copytree(args.repo / "Examples" / "Win32SandboxApp", app)
        browser_log_path = scratch / "ladybird.log"
        with browser_log_path.open("wb") as browser_log, (args.output / "sidecar.log").open("wb") as sidecar_log:
            browser = subprocess.Popen(
                [
                    str(args.ladybird),
                    "--headless=manual",
                    "--profile-path",
                    str(scratch / "profile"),
                    "--app-manifest",
                    str(app / "ladybird-app.json"),
                    f"--mcp={port}",
                    f"--mcp-token={token}",
                    "--mcp-auto-approve",
                    "--mcp-allow-eval-js",
                ],
                stdout=browser_log,
                stderr=subprocess.STDOUT,
            )
            sidecar = None
            try:

                def ready():
                    require(browser.poll() is None, "Ladybird exited. See ladybird.log")
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                            return True
                    except OSError:
                        return False

                wait_for(ready, "Ladybird MCP port")
                mcp.rpc("initialize", init)
                mcp.post(
                    "/mcp",
                    b'{"jsonrpc":"2.0","method":"notifications/initialized"}',
                    {"Content-Type": "application/json"},
                )
                print("Ladybird App Mode is running", flush=True)

                def active_tab():
                    tab = decoded_tool_result(mcp.tool("get_active_tab", {}), "get_active_tab")
                    tab_info = find_object(tab, "tab_id")
                    return tab_info["tab_id"] if tab_info else (tab.get("tab") or {}).get("id")

                tab_id = wait_for(active_tab, "the inspector's active tab")

                def webmcp_ready():
                    tools = mcp.tool("list_page_tools", {"tab_id": tab_id})
                    return "record_win32_run" in json.dumps(tools) and not tools.get("isError")

                wait_for(webmcp_ready, "Win32 Inspector WebMCP tools")
                uploaded = mcp.ingest(args.fixture.name, fixture)
                executable_id = uploaded["artifact_id"]

                sidecar = SidecarMCP(
                    args.repo / "Tools" / "Win32SandboxMCP" / "server.mjs", args.wine, mcp, sidecar_log
                )
                sidecar.rpc("initialize", init)
                status = sidecar.tool("win32_status")
                require(
                    status["ready"] and not status["network_enabled"],
                    "The pinned Wine sidecar is unavailable or has networking enabled",
                )
                mounted = sidecar.tool("win32_mount_ladybird_artifacts", artifact_ids=[executable_id])
                matched = [item for item in mounted["mounted"] if item["id"] == executable_id]
                require(
                    len(matched) == 1 and matched[0]["sha256"] == fingerprints["fixture_sha256"],
                    "The mounted PE does not match the host fixture",
                )
                print(f"Sidecar mounted {executable_id} and matched the PE SHA-256", flush=True)

                note = "synthetic inspector fixture\n"
                result = sidecar.tool(
                    "win32_run",
                    exe=matched[0]["guest_path"].removeprefix("C:\\in\\"),
                    render_png="win32-guest.png",
                    max_batches=8,
                    timeout_ms=45_000,
                    files={"note.txt": note},
                )
                (args.output / "guest-run.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
                require(
                    result["exit_code"] == 0 and not result["timed_out"],
                    f"Wine execution did not complete: {result['stderr']}",
                )
                lineage = {
                    "run_id": result["sandbox_run_id"],
                    "inputs": [
                        {"artifact_id": executable_id, "sha256": fingerprints["fixture_sha256"]},
                        {"inline_path": "C:\\in\\inline\\note.txt", "sha256": sha256(note.encode("utf-8"))},
                    ],
                }
                result_files = [
                    item["path"]
                    for item in result["out_files"]
                    if item["path"].replace("\\", "/").rsplit("/", 1)[-1] == "result.txt"
                ]
                require(len(result_files) == 1, "Wine did not export the guest result file")
                output = sidecar.tool("win32_read_output", path=result_files[0], include_lineage=True)
                require(output["content"].strip() == MARKER, "The PE failed to produce the expected guest output")
                frame = sidecar.tool(
                    "win32_read_output", path="win32-guest.png", encoding="base64", include_lineage=True
                )
                require(
                    output["sandbox_lineage"] == frame["sandbox_lineage"] == lineage,
                    "The guest result and the PNG must have the same run and input hashes",
                )
                frame_bytes = base64.b64decode(frame["content"], validate=True)
                require(frame_bytes.startswith(b"\x89PNG\r\n\x1a\n"), "The guest capture is not a PNG")
                (args.output / "win32-guest.png").write_bytes(frame_bytes)
                published = sidecar.tool("win32_publish_output", path="win32-guest.png", mime_type="image/png")
                screenshot_id = published["artifact_id"]
                require(
                    published["sandbox_runtime"] == "berrry-wine" and published["sandbox_lineage"] == lineage,
                    "Ladybird did not confirm the screenshot's runtime and provenance",
                )
                fetched_frame, headers = mcp.read_artifact(screenshot_id)
                fetched_lineage = json.loads(base64.b64decode(headers["X-Ladybird-Artifact-Lineage"], validate=True))
                require(
                    fetched_frame == frame_bytes
                    and fetched_lineage == lineage
                    and headers["X-Ladybird-Artifact-Runtime"] == "berrry-wine"
                    and headers["X-Ladybird-Artifact-Sha256"] == sha256(frame_bytes),
                    "The Artifact Bus download does not match the published PNG or its provenance",
                )
                (args.output / "published-artifact.json").write_text(
                    json.dumps(published, indent=2) + "\n", encoding="utf-8"
                )
                print(f"Real guest output matched {MARKER} and published {screenshot_id}", flush=True)

                def webmcp(name, **arguments):
                    return decoded_tool_result(
                        mcp.tool(
                            "call_page_tool",
                            {
                                "tab_id": tab_id,
                                "name": name,
                                "arguments": arguments,
                            },
                        ),
                        name,
                    )

                saved = webmcp(
                    "record_win32_run",
                    run_title=TITLE,
                    pe_handle=f"$artifact_handle:{executable_id}",
                    screenshot_handle=f"$artifact_handle:{screenshot_id}",
                    stdout_log=output["content"],
                    stderr_log=result["stderr"],
                    exit_code=result["exit_code"],
                    elapsed_ms=result["elapsed_ms"],
                    out_files=result["out_files"],
                )
                saved_record = find_object(saved, "run_id")
                require(
                    saved_record is not None and saved_record.get("saved_to_kv"),
                    f"The inspector did not persist the run: {saved}",
                )
                recorded = webmcp("list_triage_runs")
                history = find_object(recorded, "runs")
                if history is None or saved_record is None:
                    raise RuntimeError("Inspector did not return the persisted run history")
                found = [run for run in history["runs"] if run["run_id"] == saved_record["run_id"]]
                require(
                    len(found) == 1
                    and found[0]["pe_sha256"] == fingerprints["fixture_sha256"]
                    and found[0]["exit_code"] == 0,
                    "The inspector history does not have the original PE hash and exit status",
                )
                screenshot = found[0]["screenshot"]
                require(found[0]["pe_format"] == "PE32", "The inspector did not recognize the PE32 fixture")
                require(screenshot["sha256"] == sha256(frame_bytes), "The inspector PNG differs from the Wine output")

                result = mcp.tool(
                    "eval_js",
                    {
                        "tab_id": tab_id,
                        "script": "const img = document.querySelector('#preview-img'); img.scrollIntoView({block: 'center'}); "
                        "return {width: img.naturalWidth, height: img.naturalHeight, loaded: img.complete, "
                        "visible: img.classList.contains('visible')};",
                    },
                )
                image_result = decoded_tool_result(result, "eval_js")
                (args.output / "inspector-image-state.json").write_text(
                    json.dumps(image_result, indent=2) + "\n", encoding="utf-8"
                )
                captured = mcp.tool("take_screenshot", {"tab_id": tab_id})
                image = next(item for item in captured["content"] if item["type"] == "image")
                (args.output / "ladybird-inspector.png").write_bytes(base64.b64decode(image["data"], validate=True))
                (args.output / "inspector-run.json").write_text(json.dumps(found[0], indent=2) + "\n", encoding="utf-8")
                state = find_object(image_result, "width")
                require(
                    state
                    and state["visible"]
                    and state["loaded"]
                    and (state["width"], state["height"]) == (screenshot["width"], screenshot["height"]),
                    f"The inspector did not render the Wine PNG: {image_result}",
                )
                print("WIN32_INSPECTOR_E2E_PASSED", flush=True)
            finally:
                try:
                    if sidecar:
                        try:
                            sidecar.tool("win32_reset")
                        finally:
                            stop(sidecar.process)
                finally:
                    stop(browser)
                    browser_log.close()
                    sanitized = browser_log_path.read_bytes().replace(token.encode("ascii"), b"[redacted]")
                    (args.output / "ladybird.log").write_bytes(sanitized)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--repo", type=lambda item: Path(item).resolve(), default=Path(__file__).resolve().parents[3])
    for parameter in ("ladybird", "wine", "fixture", "output"):
        cli.add_argument("--" + parameter, required=True, type=lambda item: Path(item).resolve())
    run(cli.parse_args())
