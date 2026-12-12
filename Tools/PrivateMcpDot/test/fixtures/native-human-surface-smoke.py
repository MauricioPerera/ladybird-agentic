"""Private companion of native-browser-smoke; never connects to a user browser.

Uses that fixture's actual original OAuth/TOTP human cookie and native private
credential. No synthetic human guard, Qt presenter or renderer is substituted.
The credential remains in the parent's private pipe, never in the receipt.
"""

import hashlib
import io
import json
import queue
import threading
import time

from PIL import Image
from PIL import ImageChops


def run(module, account, native_port, human_token, tab, origin, output):
    output.mkdir(parents=True, exist_ok=True)
    cookie = account["humanCookie"].split("=", 1)[1]
    session = module.ExistingHumanSessionTransport(account["port"], cookie)
    guard = module.HumanSessionGuard.from_current(session.current)
    guard.watch_events(session.open_events, session.close_events)

    class ObservedTransport(module.LoopbackHumanTransport):
        last_status = None
        last_input_status = None

        def post(self, action, payload):
            reply = super().post(action, payload)
            if action == "present":
                self.last_status = reply.status
            if action in ("click", "input"):
                self.last_input_status = reply.status
            return reply

    transport = ObservedTransport(native_port, human_token)
    relay = module.ApprovalRelay(transport, guard.actor, human_authorized=guard)
    try:
        relay.start()
        relay.arm(
            tab_id=tab, container_id="agent", kind="vault_entry", operation_scope="page", page_url=origin + "/fixture"
        )
        try:
            relay.present()
        except module.ProtocolError:
            raise AssertionError(f"Native surface presentation HTTP status: {transport.last_status}") from None
        deadline = time.monotonic() + 15
        # Consume actual publication events, not a timer/status/read loop.
        # about:blank's initial all-white backing store is not a Vault form.
        while True:
            assert relay.frame_published.wait(max(0, deadline - time.monotonic())), "No real Vault form arrived"
            with relay.lock:
                relay.frame_published.clear()
                png, scope = relay.surface.capture()
                assert not relay.closed.is_set(), "Vault closed before its form arrived"
                if scope is None:
                    continue
                with Image.open(io.BytesIO(png)) as image:
                    colors = image.crop((30, 80, 760, 530)).convert("RGB").getcolors(800 * 600)
                if colors and len(colors) > 25:
                    previous_serial = relay.surface.metadata["serial"]
                    break
        # Only this fresh fictitious Vault may be saved as smoke evidence.
        (output / "native-vault.png").write_bytes(png)
        # Initial WebUI state may invalidate the image while it is written.
        # Wait for its next native publication rather than reading metadata
        # separately from the image that supplied it.
        with relay.lock:
            png, scope = relay.surface.capture()
        if scope is None:
            assert relay.frame_published.wait(10), "Vault initial state did not finish"
            with relay.lock:
                png, scope = relay.surface.capture()
                assert scope is not None
                previous_serial = relay.surface.metadata["serial"]
        relay.frame_published.clear()
        assert relay.surface.wheel_with_frame((600, 480), (800, 600), 1, scope), "Owned Vault wheel was rejected"
        deadline = time.monotonic() + 10
        while True:
            assert relay.frame_published.wait(max(0, deadline - time.monotonic())), (
                "No renderer frame after Vault input"
            )
            with relay.lock:
                relay.frame_published.clear()
                png_after, next_scope = relay.surface.capture()
                if next_scope is not None and relay.surface.metadata["serial"] > previous_serial:
                    initial = Image.open(io.BytesIO(png)).convert("RGB").crop((30, 80, 760, 530))
                    updated = Image.open(io.BytesIO(png_after)).convert("RGB").crop((30, 80, 760, 530))
                    if ImageChops.difference(initial, updated).getbbox() is not None:
                        break
        (output / "native-vault-edit.png").write_bytes(png_after)
        with relay.lock:
            relay.frame_published.clear()
        assert relay.surface.key_with_frame(0xFF57, set(), next_scope), "Owned Vault End key was not dispatched"
        deadline = time.monotonic() + 10
        original = Image.open(io.BytesIO(png_after)).convert("RGB").crop((30, 80, 760, 530))
        while True:
            assert relay.frame_published.wait(max(0, deadline - time.monotonic())), "No visual Vault scroll arrived"
            with relay.lock:
                relay.frame_published.clear()
                scrolled, scrolled_scope = relay.surface.capture()
                if scrolled_scope is None:
                    continue
                current = Image.open(io.BytesIO(scrolled)).convert("RGB").crop((30, 80, 760, 530))
                if ImageChops.difference(original, current).getbbox() is not None:
                    break
        (output / "native-vault-scrolled.png").write_bytes(scrolled)

        def input_once(action, message, *, changed=False):
            with relay.lock:
                before_png, frame_scope = relay.surface.capture()
                assert frame_scope is not None, "No current owned frame before input"
                serial = relay.surface.metadata["serial"]
                relay.frame_published.clear()
            accepted = action(frame_scope)
            assert accepted, (
                message
                + " "
                + repr(
                    {
                        "native_status": transport.last_input_status,
                        "input_ack": relay.input_ack,
                        "terminal_reason": relay.terminal_reason,
                        "closed": relay.closed.is_set(),
                    }
                )
            )
            deadline = time.monotonic() + 10
            while True:
                assert relay.frame_published.wait(max(0, deadline - time.monotonic())), message
                with relay.lock:
                    relay.frame_published.clear()
                    after_png, after_scope = relay.surface.capture()
                    if after_scope is None or relay.surface.metadata["serial"] <= serial:
                        continue
                    if changed:
                        before_image = Image.open(io.BytesIO(before_png)).convert("RGB").crop((30, 80, 760, 530))
                        after_image = Image.open(io.BytesIO(after_png)).convert("RGB").crop((30, 80, 760, 530))
                        if ImageChops.difference(before_image, after_image).getbbox() is None:
                            continue
                    return after_png

        # Coordinates belong only to the original form above, in the fixed
        # native canvas. Every action consumes its own delivered frame once.
        input_once(lambda frame: relay.surface.click((200, 244), (800, 600), frame), "Username focus rejected")
        input_once(
            lambda frame: relay.surface.paste_with_frame("qa-user", frame),
            "Fictitious username not rendered",
            changed=True,
        )
        input_once(lambda frame: relay.surface.click((200, 302), (800, 600), frame), "Password focus rejected")
        input_once(
            lambda frame: relay.surface.paste_with_frame("qa-password-isolated", frame),
            "Fictitious password not rendered",
            changed=True,
        )
        input_once(lambda frame: relay.surface.click((120, 446), (800, 600), frame), "Original Save Encrypted rejected")
        return {
            "real_native_vault_form_png": True,
            "real_human_session_guard": True,
            "native_vault_png_sha256": hashlib.sha256(png).hexdigest(),
            "native_owned_key_dispatched": True,
            "native_owned_wheel_changed_page": True,
            "native_owned_text_rendered": True,
            "native_vault_save_clicked": True,
        }
    finally:
        relay.close()
        guard.close()


def notifications(module, account, native_port, human_token, tab, origin, output, native_call):
    cookie = account["humanCookie"].split("=", 1)[1]
    session = module.ExistingHumanSessionTransport(account["port"], cookie)
    guard = module.HumanSessionGuard.from_current(session.current)
    guard.watch_events(session.open_events, session.close_events)
    relay = module.ApprovalRelay(
        module.LoopbackHumanTransport(native_port, human_token), guard.actor, human_authorized=guard
    )
    try:
        native_call("click", tab_id=tab, selector="#notifications")
        relay.start()
        relay.arm(
            tab_id=tab,
            container_id="agent",
            kind="site_permission_notifications",
            operation_scope="page",
            page_url=origin + "/fixture",
        )
        try:
            relay.present()
        except module.ProtocolError:
            snapshot = native_call("get_page_snapshot", tab_id=tab)
            (output / "notification-source.json").write_text(json.dumps(snapshot))
            raise
        deadline = time.monotonic() + 10
        while True:
            assert relay.frame_published.wait(max(0, deadline - time.monotonic())), (
                "No readable original notification popover arrived"
            )
            with relay.lock:
                relay.frame_published.clear()
                png, scope = relay.surface.capture()
                if scope is not None:
                    (output / "native-notifications-last.png").write_bytes(png)
                    colors = Image.open(io.BytesIO(png)).convert("RGB").getcolors(800 * 600)
                    if colors and len(colors) > 25:
                        break
        (output / "native-notifications.png").write_bytes(png)
        # The exported whole-popover image retains its native shadow margins.
        # This is the visible Allow button in the fixed synthetic 800x600 frame,
        # not the title position from the old card-only capture.
        assert relay.surface.click((400, 262), (800, 600), scope), "Visible original Allow button was not dispatched"
        assert relay.closed.wait(10), "Original notification decision did not finish"
        snapshot = native_call("get_page_snapshot", tab_id=tab)
        assert "granted" in snapshot["text_excerpt"], "Original Notification permission callback did not grant"
        assert relay.native_decision is True, "Native binding did not record the allowed decision"
        return {"real_native_notification_popover_png": True, "native_notification_allowed": True}
    finally:
        relay.close()
        guard.close()


def large_dialogue(module, account, native_port, human_token, tab, origin, output, dispatch, *, approve=False):
    cookie = account["humanCookie"].split("=", 1)[1]
    session = module.ExistingHumanSessionTransport(account["port"], cookie)
    guard = module.HumanSessionGuard.from_current(session.current)
    guard.watch_events(session.open_events, session.close_events)
    relay = module.ApprovalRelay(
        module.LoopbackHumanTransport(native_port, human_token), guard.actor, human_authorized=guard
    )
    results = queue.Queue()
    worker = None
    try:
        relay.start()
        relay.arm(
            tab_id=tab,
            container_id="agent",
            kind="call_page_tool",
            operation_scope="page",
            page_url=origin + "/fixture",
        )
        headers = relay.dispatch_headers()
        arguments = {"tab_id": tab, "name": "qa_echo", "arguments": {"value": "Isolated detail line. " * 120}}

        def invoke():
            try:
                results.put(dispatch(arguments, headers))
            except Exception as error:
                results.put(error)

        worker = threading.Thread(target=invoke, daemon=True)
        worker.start()
        deadline = time.monotonic() + 10
        while True:
            assert relay.frame_published.wait(max(0, deadline - time.monotonic())), (
                "No original large native dialog arrived"
            )
            with relay.lock:
                relay.frame_published.clear()
                png, scope = relay.surface.capture()
                if scope is not None:
                    break
        (output / "native-large-first.png").write_bytes(png)
        if approve:

            def has_enabled_approve(frame):
                # Original light Qt fixture: the disabled label has no dark
                # glyphs. Inspect pixels, never private Qt button metadata.
                image = Image.open(io.BytesIO(frame)).convert("L")
                return sum(value < 96 for value in image.crop((580, 154, 645, 171)).tobytes()) > 8

            assert not has_enabled_approve(png), "Approve must start visibly disabled for this long document"
            pages = 1
            while not has_enabled_approve(png):
                assert pages < 10 and results.empty(), "Native tool ran before the final detail page"
                with relay.lock:
                    png, scope = relay.surface.capture()
                    assert scope is not None, "No delivered detail page before navigation"
                    previous = relay.surface.metadata["serial"]
                    relay.frame_published.clear()
                assert relay.surface.click((470, 492), (800, 600), scope), "Original Next details rejected"
                deadline = time.monotonic() + 10
                while True:
                    assert relay.frame_published.wait(max(0, deadline - time.monotonic())), "No next detail page"
                    with relay.lock:
                        relay.frame_published.clear()
                        png, scope = relay.surface.capture()
                        if scope is not None and relay.surface.metadata["serial"] > previous:
                            break
                pages += 1
                (output / f"native-large-page-{pages}.png").write_bytes(png)
            assert pages > 1 and results.empty(), "Paging must precede the only decision"
            assert relay.surface.click((610, 163), (800, 600), scope), "Visible original Approve rejected"
            response = results.get(timeout=10)
            assert isinstance(response, dict) and not response.get("isError"), "Original approved tool failed"
            value = json.loads(response["content"][0]["text"])
            assert value.get("ok") is True and value.get("result") == arguments["arguments"], (
                "Original WebMCP did not return the complete fictitious value"
            )
            assert relay.closed.wait(10), "Original native decision did not finish"
            return {"native_large_pages": pages, "native_large_approved_exact_result": True}
        relay.close()
        response = results.get(timeout=10)
        assert isinstance(response, dict) and response.get("isError"), "Closing must cancel the original page tool"
        return {"real_native_large_dialog_png": True, "native_large_cancelled_without_execution": True}
    finally:
        relay.close()
        guard.close()
        if worker is not None:
            worker.join(timeout=2)
            assert not worker.is_alive(), "Page-tool completion did not finish"


def approved_tool(module, account, native_port, human_token, tab, origin, output, name, arguments, dispatch):
    """One original blind-Vault approval, only in this fresh synthetic browser."""
    assert name in ("fill_credential", "login_with_credential")
    session = module.ExistingHumanSessionTransport(account["port"], account["humanCookie"].split("=", 1)[1])
    guard = module.HumanSessionGuard.from_current(session.current)
    guard.watch_events(session.open_events, session.close_events)
    relay = module.ApprovalRelay(
        module.LoopbackHumanTransport(native_port, human_token), guard.actor, human_authorized=guard
    )
    results = queue.Queue()
    worker = None
    try:
        relay.start()
        relay.arm(tab_id=tab, container_id="agent", kind=name, operation_scope="page", page_url=origin + "/fixture")
        headers = relay.dispatch_headers()

        def invoke():
            try:
                results.put(dispatch(name, arguments, headers))
            except Exception as error:
                results.put(error)

        worker = threading.Thread(target=invoke, daemon=True)
        worker.start()
        deadline = time.monotonic() + 10
        while True:
            assert relay.frame_published.wait(max(0, deadline - time.monotonic())), "No original blind-Vault dialog"
            with relay.lock:
                relay.frame_published.clear()
                png, scope = relay.surface.capture()
                if scope is not None:
                    x, y, width, _height = relay.surface.metadata["rect"]
                    break
        (output / ("native-" + name + ".png")).write_bytes(png)
        assert results.empty(), "Sensitive Vault tool completed before its decision"
        assert relay.surface.click((x + width - 140, y + 77), (800, 600), scope), (
            "Original blind-Vault Approve rejected"
        )
        response = results.get(timeout=15)
        assert isinstance(response, dict) and not response.get("isError"), "Original approved blind-Vault tool failed"
        serialized = json.dumps(response)
        assert "qa-password-isolated" not in serialized and "qa-user" not in serialized, (
            "Blind response disclosed a field"
        )
        assert relay.closed.wait(10), "Blind-Vault decision did not close"
        return {"native_" + name + "_approved_without_secret_response": True}
    finally:
        relay.close()
        guard.close()
        if worker is not None:
            worker.join(timeout=2)
            assert not worker.is_alive(), "Blind-Vault operation did not finish"
