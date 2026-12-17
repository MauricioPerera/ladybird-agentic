"""Reuse the existing one-tab review surface for a tab already prepared by MCP."""

import hashlib
import threading
import time

from urllib.parse import urlsplit


def linkedin_surface(gateway, browser, tab, current_browser, allow_input):

    class NativeEditorSurface(gateway.linkedin_tab_surface.TabReviewSurface):
        origin = "https://www.linkedin.com"
        path = ""
        editing = False
        editor_verified = False
        next_requested = False

        def inspect(self, point=None):
            if not self.current_browser():
                return None
            self.browser.deadline = time.monotonic() + 8
            current = next((item for item in self.browser.tabs() if item["id"] == self.tab), None)
            if not current:
                return None
            address = urlsplit(current["url"])
            if address.scheme != "https" or address.netloc != "www.linkedin.com":
                return None
            if not gateway.linkedin_publication_module.EDITOR_PATH.fullmatch(address.path):
                return None
            snapshot = self.browser.call("get_page_snapshot", tab_id=self.tab)
            elements = snapshot.get("elements", [])
            fields = [item for item in elements if item.get("role") == "textbox"]
            # Pin the authenticated tab's editor structure, not a particular
            # person's name or newsletter. The profile and URL are checked above.
            identity = len(fields) >= 2 and any(
                item.get("role") == "button" and item.get("text", "").strip() in ("Siguiente", "Next")
                for item in elements
            )
            modal = any(
                item.get("role") == "button" and item.get("text", "").strip() in ("Publicar", "Publish")
                for item in elements
            )
            if not identity and not (
                modal and self.editor_verified and self.next_requested and self.path == address.path.rstrip("/")
            ):
                return None
            # Snapshot handles carry same-origin iframe provenance and viewport bounds.
            # This avoids evaluating page scripts against the parent document.
            if not fields and not modal:
                return None
            viewport = snapshot.get("viewport", {})
            width, height = viewport.get("width"), viewport.get("height")
            if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
                return None
            self.editor_verified = True
            action = None
            if point:
                for item in elements:
                    bounds = item.get("bounds", {})
                    if not all(key in bounds for key in ("x", "y", "width", "height")):
                        continue
                    if not (
                        bounds["x"] <= point[0] < bounds["x"] + bounds["width"]
                        and bounds["y"] <= point[1] < bounds["y"] + bounds["height"]
                    ):
                        continue
                    if (
                        item.get("role") == "textbox"
                        or item.get("tag") == "p"
                        and any(
                            field["bounds"]["x"] <= point[0] < field["bounds"]["x"] + field["bounds"]["width"]
                            and field["bounds"]["y"] <= point[1] < field["bounds"]["y"] + field["bounds"]["height"]
                            for field in fields
                        )
                    ):
                        action = "edit"
                    elif item.get("role") == "button" and not item.get("disabled"):
                        label = item.get("text", "").strip()
                        if label in ("Siguiente", "Next"):
                            action = "next"
                            self.next_requested = True
                        elif modal and label in ("Publicar", "Publish"):
                            action = "publish"
                        elif modal and label in ("Cancelar", "Cerrar", "Volver", "Atrás", "Close", "Cancel", "Back"):
                            action = "back"
                            self.next_requested = False
                self.editing = action == "edit"
            self.path = address.path.rstrip("/")
            self.viewport = (width, height)
            return {
                "identity": True,
                "width": width,
                "height": height,
                "editable": self.editing,
                "modal": modal,
                "action": action,
            }

    return NativeEditorSurface(browser, tab, current_browser, allow_input)


def open_tab_review(gateway, browser, container, tab, current_browser):
    module = gateway.linkedin_publication_module
    error = module.PublicationError
    if not isinstance(container, str) or type(tab) is not int:
        raise error("Indica el perfil y la pestaña exactos.")
    if not any(profile["id"] == container for profile in browser.containers()):
        raise error("El perfil no está autorizado.")
    browser.container_id = container
    selected = next(
        (item for item in browser.tabs() if item["id"] == tab and item.get("container_id") == container), None
    )
    if not selected or selected.get("mcp_access_mode") not in ("same_origin", "full"):
        raise error("La pestaña no permite revisión interactiva en ese perfil.")
    origin = "https://" + selected["url"].split("/")[2]
    reference = hashlib.sha256(f"native-tab:{container}:{tab}".encode()).hexdigest()
    view = gateway.live_forms
    with view.issue_lock:
        existing = view.status(reference)
        if existing and existing.get("review_state") == "ready":
            return {**existing, "container_id": container, "tab_id": tab}
        lease = None

        def allowed():
            return bool(lease and view.phase(lease) == "ready" and not lease["closed"].is_set())

        if origin == "https://www.linkedin.com" and container == "personal":
            if gateway.linkedin_publication.settings()["mode"] == "read_only":
                raise error("LinkedIn está en solo lectura.")
            surface = linkedin_surface(
                gateway,
                browser,
                tab,
                current_browser,
                lambda: allowed() and gateway.linkedin_publication.settings()["mode"] != "read_only",
            )
        elif origin == "https://web.whatsapp.com":
            surface = gateway.linkedin_tab_surface.WhatsAppSelfTabSurface(browser, tab, current_browser, allowed)
            surface.personal = container
        else:
            raise error("La página no tiene una superficie de revisión configurada.")
        surface.operation_lock = gateway.lock
        if not surface.inspect():
            raise error("La pestaña aún no muestra un editor válido para revisar.")
        browser.call("switch_tab", tab_id=tab)
        lease = view.issue(reference, tab, surface)
        view.ready(lease)

        def expire():
            if not lease["closed"].wait(max(0, lease["expires"] - time.monotonic())):
                view.end(lease, "expired")

        threading.Thread(target=expire, daemon=True).start()
        return {**view.status(reference), "container_id": container, "tab_id": tab}
