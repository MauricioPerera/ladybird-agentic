"""Opt-in real Qt/renderer + OAuth/TOTP + viewer/SSE smoke on disposable data.

Run with the packaged AppRun and the viewer venv on Linux with Xvfb/noVNC.
This never connects to an existing browser, user account, Dot or VPS service.
"""

import argparse
import hashlib
import http.client
import importlib.util
import json
import os
import queue
import re
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import threading

from email.message import Message
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer
from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs

ROOT = Path(__file__).resolve().parents[2]
MARKER = "QA-BROWSER-CLICK-OK"


class Page(BaseHTTPRequestHandler):
    login_accepted = threading.Event()

    def do_GET(self):
        body = b"""<!doctype html><title>Isolated browser fixture</title>
<button id="action" style="margin:40px" onclick="document.querySelector('#result').textContent='QA-BROWSER-CLICK-OK';console.debug('QA-BROWSER-CLICK-OK')">Synthetic action</button>
<p id="result">Waiting for the isolated click</p>
<button id="notifications" onclick="Notification.requestPermission().then(result=>document.querySelector('#permission').textContent=result)">Request fictitious notification permission</button>
<p id="permission">not requested</p>
<form method="post" action="/fixture-login"><input id="qa-username" name="username" autocomplete="username"><input id="qa-password" name="password" type="password" autocomplete="current-password"><button id="qa-submit" type="submit">Fictitious login</button></form>
<script>
function registerFixture(){
 const context=navigator.modelContext;
 if(!context)return;
 context.registerTool({name:'qa_echo',description:'Return fictitious input without external effects.',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value']},execute:({value})=>({value})});
}
if(navigator.modelContext)registerFixture();else window.addEventListener('ladybird:webmcp-ready',registerFixture,{once:true});
</script>"""
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        assert self.path == "/fixture-login" and 0 < length <= 4096
        values = parse_qs(self.rfile.read(length).decode())
        accepted = values == {"username": ["qa-user"], "password": ["qa-password-isolated"]}
        body = (
            b"<!doctype html><title>Fictitious login</title><p>QA-VAULT-LOGIN-OK</p>"
            if accepted
            else b"Fixture rejected"
        )
        self.send_response(200 if accepted else 403)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        if accepted:
            self.login_accepted.set()

    def log_message(self, format, *args):
        pass


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + ".py"))
    assert spec is not None and isinstance(spec.loader, SourceFileLoader)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def rpc(port, token, method, params, session=None, *, dispatch=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    try:
        headers = {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if session:
            headers["Mcp-Session-Id"] = session
        if dispatch:
            headers.update(dispatch)
        connection.request(
            "POST",
            "/mcp/service" if dispatch else "/mcp",
            json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)),
            headers,
        )
        response = connection.getresponse()
        result = json.loads(response.read())
        assert response.status == 200 and "error" not in result, "Fixture RPC failed"
        return result["result"], response.getheader("Mcp-Session-Id")
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app-run", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--human-surfaces", action="store_true")
    parser.add_argument("--human-surface", choices=("all", "vault", "notifications", "dialogue"), default="all")
    args = parser.parse_args()
    assert sys.platform == "linux" and args.app_run.is_file()
    with tempfile.TemporaryDirectory(prefix="ladybird-isolated-resource-") as temporary:
        home = Path(temporary)
        runtime = home / "runtime"
        runtime.mkdir(mode=0o700)
        credentials = home / "credentials"
        credentials.mkdir(mode=0o700)
        document_token = secrets.token_urlsafe(32)
        (credentials / "ladybird-document-approval").write_text(document_token)
        (credentials / "ladybird-document-approval").chmod(0o600)
        token = secrets.token_hex(32)
        human_token = secrets.token_hex(32)
        human_token_file = credentials / "native-human"
        human_token_file.write_text(human_token)
        human_token_file.chmod(0o600)
        service_token = secrets.token_hex(32)
        service_token_file = credentials / "native-service"
        service_token_file.write_text(service_token)
        service_token_file.chmod(0o600)
        page = ThreadingHTTPServer(("127.0.0.1", 0), Page)
        threading.Thread(target=page.serve_forever, daemon=True).start()
        origin = "http://127.0.0.1:" + str(page.server_port)
        policy = home / "permissions.json"
        policy.write_text(
            json.dumps(
                {
                    "version": 1,
                    "revision": 1,
                    "administration": False,
                    "rules": [
                        {
                            "container_id": "agent",
                            "origin": origin,
                            "path": "/",
                            "mode": "full",
                            "documents": False,
                            "events": True,
                        }
                    ],
                }
            )
        )
        display = ":" + str(20000 + secrets.randbelow(10000))
        authority = home / "Xauthority"
        authority.touch(mode=0o600)
        subprocess.run(["xauth", "-f", str(authority), "add", display, ".", secrets.token_hex(16)], check=True)
        read, write = os.pipe()
        xserver = subprocess.Popen(
            [
                "Xvfb",
                display,
                "-auth",
                str(authority),
                "-nolisten",
                "tcp",
                "-screen",
                "0",
                "1024x768x24",
                "-displayfd",
                str(write),
            ],
            pass_fds=(write,),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        os.close(write)
        browser = frontend = gateway_server = stream = view = item = None
        resource_thread = stream_socket = receipt = None
        resource_stop = threading.Event()
        reader_errors = queue.Queue()
        native_trace = []
        processes = []
        try:
            display_ready = threading.Event()

            def on_display():
                if os.read(read, 64).strip() == display[1:].encode():
                    display_ready.set()
                os.close(read)

            threading.Thread(target=on_display, daemon=True).start()
            assert display_ready.wait(10), "No Xvfb readiness event"
            env = {
                key: value
                for key, value in os.environ.items()
                if not key.startswith("LADYBIRD_") and key not in ("CREDENTIALS_DIRECTORY", "NOTIFY_SOCKET")
            }
            env.update(
                HOME=str(home),
                XDG_CONFIG_HOME=str(home / "config"),
                XDG_DATA_HOME=str(home / "data"),
                XDG_RUNTIME_DIR=str(runtime),
                DISPLAY=display,
                XAUTHORITY=str(authority),
                QT_QPA_PLATFORM="xcb",
            )
            provisioner = load("reference_update")
            provisioner.seed_skills(home / "profile", ROOT / "native-skills")
            browser = subprocess.Popen(
                [
                    str(args.app_run.resolve()),
                    "--profile-path",
                    str(home / "profile"),
                    "--mcp=0",
                    "--mcp-token=" + token,
                    "--mcp-human-approval-token-file=" + str(human_token_file),
                    "--mcp-service-token-file=" + str(service_token_file),
                    "--mcp-container-policies=agent=full",
                    "--mcp-allow-private-network",
                    "--mcp-permissions-file",
                    str(policy),
                ],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                start_new_session=True,
            )
            processes.append(browser)
            native_ready = threading.Event()
            ports = []

            def on_browser():
                assert browser.stdout is not None
                with (home / "browser.log").open("w") as log:
                    for line in browser.stdout:
                        log.write(line.replace(token, "synthetic-token-redacted"))
                        log.flush()
                        match = re.search(r"MCP server listening on http://127\.0\.0\.1:(\d+)/mcp", line)
                        if match:
                            ports.append(int(match[1]))
                            native_ready.set()

            threading.Thread(target=on_browser, daemon=True).start()
            assert native_ready.wait(30), "No native MCP readiness event"
            browser_hash = hashlib.sha256(Path(f"/proc/{browser.pid}/exe").read_bytes()).hexdigest()
            assert browser_hash == hashlib.sha256(args.app_run.resolve().read_bytes()).hexdigest(), (
                "Wrong Qt executable"
            )

            def descendants(pid):
                children = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
                for child in children:
                    yield child
                    yield from descendants(child)

            hub_pids = [
                pid for pid in descendants(browser.pid) if Path(f"/proc/{pid}/comm").read_text().strip() == "Hub"
            ]
            assert len(hub_pids) == 1, "No unique native Hub in the isolated process tree"
            hub_hash = hashlib.sha256(Path(f"/proc/{hub_pids[0]}/exe").read_bytes()).hexdigest()
            assert (
                hub_hash == hashlib.sha256((args.app_run.resolve().parents[1] / "libexec/Hub").read_bytes()).hexdigest()
            ), "Wrong Hub executable"
            initialization = {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "isolated-fixture", "version": "1"},
            }
            result, _ = rpc(ports[0], token, "initialize", initialization)
            assert result["capabilities"]["extensions"]["io.ladybird/resource-streams"]["version"] == 1
            os.environ.pop("LADYBIRD_PERMISSIONS_FILE", None)
            module = load("whatsapp-read-mcp")
            assert "BACKEND_URL" in vars(module)
            vars(module)["BACKEND_URL"] = f"http://127.0.0.1:{ports[0]}/mcp"

            class RecordedBrowser(module.Browser):
                def rpc(self, method, params, notification=False):
                    entry = {"method": method, "tool": params.get("name") if method == "tools/call" else None}
                    native_trace.append(entry)
                    try:
                        result = super().rpc(method, params, notification)
                        entry["native_error"] = bool(result and result.get("isError"))
                        if entry["native_error"] and entry["tool"] == "take_screenshot":
                            text = json.dumps(result)
                            entry["cause"] = "inactive_or_hidden" if "inactive or hidden" in text else "other_rejection"
                            messages = " ".join(
                                block.get("text", "")
                                for block in result.get("content", [])
                                if block.get("type") == "text"
                            )
                            for private in (token, human_token, service_token):
                                messages = messages.replace(private, "fixture-credential-redacted")
                            entry["synthetic_native_error"] = messages[:350]
                        return result
                    except Exception as error:
                        entry["exception_type"] = type(error).__name__
                        raise

            native = RecordedBrowser(token)
            # Cold renderer startup is an asynchronous document load. Use the
            # fixture's existing real 20s native transport for this operation;
            # keep the production gateway's short metadata budget unchanged.
            opened_reply, _ = rpc(
                ports[0],
                token,
                "tools/call",
                {
                    "name": "open_tab",
                    "arguments": dict(url=origin + "/fixture", container_id="agent", activate=True, wait_for_load=True),
                },
            )
            assert not opened_reply.get("isError"), "Initial isolated native navigation failed"
            opened = json.loads(opened_reply["content"][0]["text"])
            tab = opened["tab_id"]
            fragment = native.call("navigate", tab_id=tab, url=origin + "/fixture#native-scope")
            assert fragment.get("same_document") is True, "Fragment navigation must keep its original native fast path"
            native.call("navigate", tab_id=tab, url=origin + "/fixture")
            skills_reply, _ = rpc(ports[0], token, "skills/list", {})
            connector_skill = next(
                (
                    skill
                    for skill in skills_reply["skills"]
                    if skill["frontmatter"]["name"] == "ladybird-connector-guide"
                ),
                None,
            )
            assert connector_skill is not None, "First-start packaged skills were not discovered by the native protocol"
            skill_file = next(item for item in connector_skill["resources"] if item["uri"].endswith("/SKILL.md"))
            skill_reply, _ = rpc(ports[0], token, "resources/read", {"uri": skill_file["uri"]})
            skill_bytes = skill_reply["contents"][0]["text"].encode()
            assert "sha256:" + hashlib.sha256(skill_bytes).hexdigest() == skill_file["digest"]
            assert len(skill_bytes) == skill_file["size"] and b"nativeSurface" in skill_bytes
            gateway = module.Gateway.__new__(module.Gateway)
            gateway.connect = lambda: native
            gateway.backend = native
            gateway.lock = threading.Lock()
            gateway.document_approval_token = document_token
            gateway.native_review_module = load("native_human_glue")
            gateway.human_relay_module = load("human_approval_relay")
            live = load("live_form_view")
            rfb = load("tab_review_rfb")
            view = live.ReviewView("https://native-fixture.example.test", rfb.TabFramebuffer)
            gateway.live_forms = view
            gateway_server = module.GatewayServer(("127.0.0.1", 7331), module.Handler)
            gateway_server.gateway = gateway
            threading.Thread(target=gateway_server.serve_forever, daemon=True).start()
            frontend = subprocess.Popen(
                ["node", str(Path(__file__).with_name("native-browser-frontend.mjs"))],
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                start_new_session=True,
            )
            processes.append(frontend)
            assert frontend.stdin is not None and frontend.stdout is not None
            frontend.stdin.write(
                json.dumps(
                    {
                        "nativePort": ports[0],
                        "nativeToken": token,
                        "policy": str(policy),
                        "credentials": str(credentials),
                        "socket": str(home / "native.sock"),
                    }
                )
            )
            frontend.stdin.close()
            ready = frontend.stdout.readline()
            if not ready:
                # The private pipe must never echo credentials or arbitrary
                # upstream HTML/errors. Only a test-file line and class help
                # locate a component failure without disclosing those values.
                assert frontend.stderr is not None
                diagnostic = frontend.stderr.read()
                location = re.search(r"native-browser-frontend\.mjs:(\d+):\d+", diagnostic)
                raise AssertionError(
                    json.dumps(
                        {
                            "frontend_contract_failed": True,
                            "frontend_line": int(location[1]) if location else None,
                            "assertion": "AssertionError" in diagnostic,
                            "type_error": "TypeError" in diagnostic,
                        }
                    )
                )
            account = json.loads(ready)
            assert account["nativeResourceWebhook"] and account["distinctNativeErrorCauses"]
            gateway.native_reviews = SimpleNamespace(
                session_factory=lambda cookie: gateway.human_relay_module.ExistingHumanSessionTransport(
                    account["port"], cookie
                )
            )
            before = policy.read_bytes()
            result, session = rpc(account["port"], account["accessToken"], "initialize", initialization)
            assert result["capabilities"]["resources"]["subscribe"] is True
            assert session is not None
            stream = http.client.HTTPConnection("127.0.0.1", account["port"], timeout=15)
            stream.request(
                "GET",
                "/mcp",
                headers={
                    "Authorization": "Bearer " + account["accessToken"],
                    "Mcp-Session-Id": session,
                    "Accept": "text/event-stream",
                },
            )
            stream_socket = stream.sock
            response = stream.getresponse()
            assert response.status == 200
            events = queue.Queue()

            def on_resource():
                try:
                    for line in response:
                        if line.startswith(b"data:"):
                            message = json.loads(line[5:])
                            if message.get("method") == "notifications/resources/updated":
                                events.put(message["params"]["uri"])
                except Exception:
                    if not resource_stop.is_set():
                        reader_errors.put("Resource reader failed before cleanup")
                finally:
                    response.close()
                    stream.close()

            resource_thread = threading.Thread(target=on_resource, daemon=True)
            resource_thread.start()
            uri = "ladybird://console/tab/" + str(tab)
            rpc(account["port"], account["accessToken"], "resources/subscribe", {"uri": uri}, session)
            result, _ = rpc(
                account["port"],
                account["accessToken"],
                "tools/call",
                {"name": "open_tab_review", "arguments": {"container_id": "agent", "tab_id": tab}},
                session,
            )
            assert not result.get("isError"), "Normal review preparation failed: " + json.dumps(result)
            descriptor = json.loads(result["content"][0]["text"])
            assert descriptor["review_state"] == "ready"
            item = view.current
            assert item is not None
            headers = Message()
            assert view.claim(item["ticket"], SimpleNamespace(headers=headers)) is None
            headers["Cookie"] = account["humanCookie"]
            assert view.claim(item["ticket"], SimpleNamespace(headers=headers)), "Actual human session was not accepted"
            surface = item["framebuffer"].surface
            png, scope = surface.capture()
            assert png[:8] == b"\x89PNG\r\n\x1a\n" and scope[0:2] == ("agent", tab)
            assert surface.click((50, 50), surface.viewport, ("foreign-profile", tab, scope[2])) is False
            snapshot = native.call("get_page_snapshot", tab_id=tab)
            button = next(element for element in snapshot["elements"] if element.get("role") == "button")
            bounds = button["bounds"]
            point = (int(bounds["x"] + bounds["width"] / 2), int(bounds["y"] + bounds["height"] / 2))
            assert surface.click(point, surface.viewport, scope) is True
            assert events.get(timeout=10) == uri, "No actual renderer event reached the public MCP stream"
            logs, _ = rpc(account["port"], account["accessToken"], "resources/read", {"uri": uri}, session)
            assert MARKER in json.dumps(logs)
            assert MARKER in json.dumps(native.call("get_page_snapshot", tab_id=tab))
            rpc(account["port"], account["accessToken"], "resources/unsubscribe", {"uri": uri}, session)
            assert policy.read_bytes() == before, "The smoke changed its page grants"
            human_receipt = {}
            if args.human_surfaces:
                view.end(item, "normal_review_finished")
                spec = importlib.util.spec_from_file_location(
                    "native_human_surface_smoke", Path(__file__).with_name("native-human-surface-smoke.py")
                )
                assert spec is not None and isinstance(spec.loader, SourceFileLoader)
                human_smoke = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(human_smoke)
                credential = None

                def dispatch_native(name, arguments, headers):
                    response, _ = rpc(
                        ports[0], service_token, "tools/call", {"name": name, "arguments": arguments}, dispatch=headers
                    )
                    return response

                if args.human_surface in ("all", "vault"):
                    human_receipt = human_smoke.run(
                        gateway.human_relay_module, account, ports[0], human_token, tab, origin, args.output.parent
                    )
                    saved = native.call("list_credentials", tab_id=tab)
                    assert saved["count"] == 1, "Original Vault did not save the fictitious credential"
                    credential = saved["credentials"][0]
                    assert credential["container_id"] == "agent" and credential["allowed_origins"] == [origin]
                    assert set(credential["fields"]) == {"username", "password"}, "Owned text did not reach VaultStore"
                    human_receipt["native_vault_saved_scoped_metadata"] = True
                    (args.output.parent / "post-vault-tabs.json").write_text(
                        json.dumps(
                            [
                                {key: row.get(key) for key in ("id", "container_id", "is_active")}
                                for row in native.call("list_tabs")["tabs"]
                            ]
                        )
                    )
                if args.human_surface in ("all", "notifications"):
                    human_receipt.update(
                        human_smoke.notifications(
                            gateway.human_relay_module,
                            account,
                            ports[0],
                            human_token,
                            tab,
                            origin,
                            args.output.parent,
                            native.call,
                        )
                    )
                if args.human_surface in ("all", "dialogue"):
                    tools = native.call("list_page_tools", tab_id=tab)
                    assert any(tool["name"] == "qa_echo" for tool in tools["tools"]), (
                        "Native WebMCP fixture not registered"
                    )

                    def dispatch(arguments, headers):
                        response, _ = rpc(
                            ports[0],
                            service_token,
                            "tools/call",
                            {"name": "call_page_tool", "arguments": arguments},
                            dispatch=headers,
                        )
                        return response

                    human_receipt.update(
                        human_smoke.large_dialogue(
                            gateway.human_relay_module,
                            account,
                            ports[0],
                            human_token,
                            tab,
                            origin,
                            args.output.parent,
                            dispatch,
                        )
                    )
                    human_receipt.update(
                        human_smoke.large_dialogue(
                            gateway.human_relay_module,
                            account,
                            ports[0],
                            human_token,
                            tab,
                            origin,
                            args.output.parent,
                            dispatch,
                            approve=True,
                        )
                    )
                if args.human_surface in ("all", "vault"):
                    assert credential is not None
                    filled = native.call(
                        "fill_credential",
                        tab_id=tab,
                        credential_id=credential["id"],
                        field="username",
                        selector="#qa-username",
                    )
                    assert filled["filled"] is True
                    human_receipt.update(
                        human_smoke.approved_tool(
                            gateway.human_relay_module,
                            account,
                            ports[0],
                            human_token,
                            tab,
                            origin,
                            args.output.parent,
                            "fill_credential",
                            {
                                "tab_id": tab,
                                "credential_id": credential["id"],
                                "field": "password",
                                "selector": "#qa-password",
                            },
                            dispatch_native,
                        )
                    )
                    blocked, _ = rpc(
                        ports[0], token, "tools/call", {"name": "get_page_snapshot", "arguments": {"tab_id": tab}}
                    )
                    assert blocked.get("isError") is True, "Blind secret injection must quarantine page reads"
                    navigation = native.call("navigate", tab_id=tab, url=origin + "/fixture")
                    assert navigation.get("same_document") is not True, (
                        "A URL without a fragment must await its new document"
                    )
                    human_receipt.update(
                        human_smoke.approved_tool(
                            gateway.human_relay_module,
                            account,
                            ports[0],
                            human_token,
                            tab,
                            origin,
                            args.output.parent,
                            "login_with_credential",
                            {
                                "tab_id": tab,
                                "credential_id": credential["id"],
                                "username_selector": "#qa-username",
                                "password_selector": "#qa-password",
                                "submit_selector": "#qa-submit",
                                "wait_for_navigation": True,
                            },
                            dispatch_native,
                        )
                    )
                    assert Page.login_accepted.wait(10), "Original blind login did not reach the fictitious form"
                    assert "QA-VAULT-LOGIN-OK" in native.call("get_page_snapshot", tab_id=tab)["text_excerpt"]
                    human_receipt["native_blind_login_verified_by_fictitious_server"] = True
                assert policy.read_bytes() == before, "The human smoke changed its page grants"
            receipt = {
                "real_qt_renderer": True,
                "qt_executable_sha256": browser_hash,
                "hub_executable_sha256": hub_hash,
                "real_oauth_totp": True,
                "normal_review_route": True,
                "native_packaged_skills_protocol_verified": True,
                "unauthenticated_claim_denied": True,
                "wrong_profile_click_denied": True,
                "scoped_browser_click": True,
                "native_to_public_sse": True,
                "native_to_verified_resource_events": account["nativeResourceWebhook"],
                "distinct_native_error_causes": account["distinctNativeErrorCauses"],
                "marker": MARKER,
                "png_sha256": hashlib.sha256(png).hexdigest(),
                "unchanged_fixture_permissions": True,
                "dot_tested": False,
                "production_accessed": False,
                **human_receipt,
            }
        except BaseException:
            # This browser/profile is created solely by this fixture. Preserve
            # diagnostics without its private bearer credentials.
            browser_log = home / "browser.log"
            if browser_log.exists():
                safe = browser_log.read_text(errors="replace")
                for credential in (token, human_token, service_token):
                    safe = safe.replace(credential, "fixture-credential-redacted")
                (args.output.parent / "browser-diagnostic.log").write_text(safe)
            raise
        finally:
            (args.output.parent / "native-rpc-diagnostic.json").write_text(json.dumps(native_trace, indent=2))
            if view is not None and item is not None:
                view.end(item, "fixture_finished")
            resource_stop.set()
            if stream_socket is not None:
                try:
                    stream_socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            if resource_thread is not None:
                resource_thread.join(timeout=3)
                assert not resource_thread.is_alive(), "Resource reader cleanup did not finish"
            elif stream is not None:
                stream.close()
            if gateway_server is not None:
                gateway_server.shutdown()
                gateway_server.server_close()
            for process in reversed(processes):
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=5)
            xserver.terminate()
            try:
                xserver.wait(timeout=5)
            except subprocess.TimeoutExpired:
                xserver.kill()
                xserver.wait(timeout=5)
            page.shutdown()
            page.server_close()
        assert reader_errors.empty(), "Unexpected resource reader failure"
        assert receipt is not None
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
