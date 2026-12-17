"""Bind the review input and pixels to the current LinkedIn editor tab."""

import base64
import io
import json
import secrets
import time
from contextlib import nullcontext
from functools import wraps
from urllib.parse import urlsplit

from PIL import Image

ORIGIN = "https://www.linkedin.com"
EDITOR_CONTROLS = r"""
const writing = 'textarea.article-editor-headline__textarea,.ProseMirror[contenteditable="true"]';
const point = REVIEW_POINT;
const dialogs = [...document.querySelectorAll('[role=dialog]')].filter(node => node.getClientRects().length);
const isPublishDialog = dialog => [...dialog.querySelectorAll('button')].some(node =>
    node.getClientRects().length && /^(?:Publicar|Publish)$/i.test(node.innerText.trim())
);
const modal = dialogs.find(isPublishDialog);
const editable = node => !!node && (
    !!node.closest(writing) ||
    (!!modal && modal.contains(node) && !!node.closest('[contenteditable="true"],textarea'))
);
const hit = point === null ? null : document.elementFromPoint(point[0], point[1]);
const button = hit?.closest('button');
const label = button ? (button.innerText.trim() || button.getAttribute('aria-label') || '').trim() : '';
const blocked = !hit || !!hit.closest('a[href],input[type=file],[role=link]');
let action = null;
if (!blocked && editable(hit)) action = 'edit';
else if (!blocked && button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
    if (!modal && button.matches('.article-editor-nav__publish') && /^(?:Siguiente|Next)$/i.test(label)) action = 'next';
    else if (modal?.contains(button) && /^(?:Publicar|Publish)$/i.test(label)) action = 'publish';
    else if (modal?.contains(button) && /^(?:Cancelar|Cerrar|Volver|Atrás|Close|Cancel|Back)$/i.test(label)) action = 'back';
}
return {
    identity: !!identity, width: innerWidth, height: innerHeight,
    editable: editable(document.activeElement), modal: !!modal, action
};
"""

KEYS = {
    0xff08: "Backspace", 0xff09: "Tab", 0xff0d: "Enter", 0xff1b: "Escape",
    0xff50: "Home", 0xff51: "ArrowLeft", 0xff52: "ArrowUp", 0xff53: "ArrowRight",
    0xff54: "ArrowDown", 0xff55: "PageUp", 0xff56: "PageDown", 0xff57: "End", 0xffff: "Delete",
}


def during_input(method):
    @wraps(method)
    def wrapped(self, *args, **kwargs):
        with self.operation_lock:
            return method(self, *args, **kwargs)
    return wrapped


class TabReviewSurface:
    operation_lock = nullcontext()

    def __init__(self, browser, tab, current_browser, allow_input):
        self.browser = browser
        self.tab = tab
        self.current_browser = current_browser
        self.allow_input = allow_input
        self.viewport = None
        self.final_click = False

    @during_input
    def capture(self):
        try:
            state = self.inspect()
            if not state:
                return None, None
            path = self.path
            png = self.browser.tab_screenshot(self.tab, self.origin)
            current = self.inspect()
            if not current or self.path != path or state["modal"] != current["modal"]:
                return None, None
            return png, (path, current["modal"]) if png else None
        except Exception:
            return None, None

    def position(self, point, size):
        if self.viewport and all(0 <= value < edge for value, edge in zip(point, size)):
            return tuple(int(value * output / edge) for value, edge, output in zip(point, size, self.viewport))
        return None

    @during_input
    def click(self, point, size, last_frame, count):
        if not self.allow_input() or self.final_click or not last_frame:
            return
        try:
            if not self.inspect():
                return
            coords = self.position(point, size)
            state = self.inspect(coords) if coords else None
            if not state or not state["action"] or last_frame != (self.path, state["modal"]):
                return
            if state["action"] in ("publish", "send"):
                self.final_click = True
            self.browser.call("click", tab_id=self.tab, x=coords[0], y=coords[1],
                              click_count=count if state["action"] == "edit" else 1)
        except Exception:
            pass

    @during_input
    def drag(self, start, end, size):
        if not self.allow_input() or self.final_click:
            return
        try:
            if not self.inspect():
                return
            first, last = self.position(start, size), self.position(end, size)
            if not first or not last:
                return
            first_state, last_state = self.inspect(first), self.inspect(last)
            if first_state and last_state and first_state["action"] == last_state["action"] == "edit":
                self.browser.call("drag", tab_id=self.tab, from_x=first[0], from_y=first[1], to_x=last[0], to_y=last[1])
        except Exception:
            pass

    @during_input
    def wheel(self, point, size, direction):
        if not self.allow_input() or self.final_click:
            return
        try:
            current = self.inspect()
            coords = self.position(point, size) if current else None
            if coords:
                self.browser.call("wheel", tab_id=self.tab, x=coords[0], y=coords[1], delta_y=direction * 110)
        except Exception:
            pass

    @during_input
    def key(self, symbol, modifiers):
        if not self.allow_input() or self.final_click or {0xffe9, 0xffea, 0xffeb, 0xffec} & modifiers:
            return
        control = bool({0xffe3, 0xffe4} & modifiers)
        shift = bool({0xffe1, 0xffe2} & modifiers)
        try:
            state = self.inspect()
            if not state or not state["editable"]:
                return
            named = KEYS.get(symbol)
            if control:
                command = chr(symbol).lower() if 65 <= symbol <= 122 else ""
                if command in ("a", "c", "x", "z", "y"):
                    self.browser.call("press_key", tab_id=self.tab, key=("Control+Shift+" if shift else "Control+") + command)
            elif named:
                self.browser.call("press_key", tab_id=self.tab, key=("Shift+" if shift else "") + named)
            else:
                codepoint = symbol & 0xffffff if symbol >> 24 == 1 else symbol if symbol <= 0xff else 0
                if codepoint and chr(codepoint).isprintable():
                    self.browser.call("type_text", tab_id=self.tab, text=chr(codepoint), use_keyboard=True)
        except Exception:
            pass

    @during_input
    def paste(self, text):
        if not self.allow_input() or self.final_click:
            return
        try:
            state = self.inspect()
            if state and state["editable"] and text:
                self.browser.call("type_text", tab_id=self.tab, text=text, use_keyboard=True)
        except Exception:
            pass


class LinkedInTabSurface(TabReviewSurface):
    origin = ORIGIN

    def __init__(self, browser, tab, publication, current_browser, allow_input):
        super().__init__(browser, tab, current_browser, allow_input)
        self.publication = publication
        active = next((item for item in browser.tabs() if item["id"] == tab), None)
        if not active:
            raise RuntimeError("Ladybird no conserva la pestaña de revisión.")
        url = urlsplit(active["url"])
        if (url.scheme, url.netloc) != ("https", "www.linkedin.com") or not publication.EDITOR_PATH.fullmatch(url.path):
            raise RuntimeError("La pestaña ya no muestra el editor de LinkedIn.")
        self.path = url.path.rstrip("/")
        self.editor_script = publication.EDITOR_STATE.split("const title =", 1)[0] + EDITOR_CONTROLS

    def inspect(self, point=None):
        if not self.current_browser():
            return None
        self.browser.deadline = time.monotonic() + 6
        tab = next((item for item in self.browser.tabs() if item["id"] == self.tab), None)
        if tab is None:
            return None
        url = urlsplit(tab["url"])
        path = url.path.rstrip("/")
        if (url.scheme, url.netloc) != ("https", "www.linkedin.com"):
            return None
        if path != self.path and (self.path != "/article/new" or not self.publication.SAVED_EDITOR_PATH.fullmatch(path)):
            return None
        guard = "if(location.origin !== " + json.dumps(ORIGIN) + " || location.pathname !== " + json.dumps(url.path) + ") return null;\n"
        script = self.editor_script.replace("REVIEW_POINT", json.dumps(point), 1)
        state = self.browser.call("eval_js", tab_id=self.tab, script=guard + script).get("value")
        if not isinstance(state, dict) or state.get("identity") is not True:
            return None
        self.path = path
        self.viewport = (state["width"], state["height"])
        return state


class WhatsAppSelfTabSurface(TabReviewSurface):
    origin = "https://web.whatsapp.com"
    personal = "personal"
    composer = "#main footer [contenteditable=true][role=textbox]"
    self_row = '#pane-side [data-testid="message-yourself-row"]'

    attachment_name = None

    own_chat_script = r"""
if (location.origin !== 'https://web.whatsapp.com') return null;
const prefs = window.require('WAWebUserPrefsMeUser'), { Chat } = window.require('WAWebCollections');
const jid = value => typeof value === 'string' ? value : value?._serialized;
const own = new Set([prefs.getMaybeMePnUser?.(), prefs.getMaybeMeLidUser?.()].map(jid).filter(Boolean));
if (!own.size) return null;
const identity = own.has(jid(Chat.getActive?.()?.id));
"""

    state_script = own_chat_script + r"""
const visible = node => !!node?.getClientRects().length;
const rows = [...document.querySelectorAll(SELF_ROW)].filter(visible);
if (!identity) return {
    identity, ownRow: rows.length === 1,
    blocked: !!document.querySelector('[aria-modal=true][role=dialog]')
};
const main = document.querySelector('#main');
const composers = [...document.querySelectorAll(COMPOSER)].filter(visible);
const box = composers.length === 1 ? composers[0] : null;
const attachmentName = ATTACHMENT_NAME;
const captions = [...document.querySelectorAll('[data-testid=media-caption-input-container]')].filter(visible);
const drawer = captions.length === 1 ? captions[0].closest('[data-testid=drawer-middle]') : null;
const preview = !!drawer && !!attachmentName && [...drawer.querySelectorAll('span')].some(node =>
    !node.childElementCount && visible(node) && node.textContent.trim() === attachmentName
);
if (!main || !preview && (!box || !main.contains(box))) return {identity, available: false, attachment: !!drawer};
const rect = main.getBoundingClientRect();
const bounds = [Math.ceil(Math.max(0, rect.left)), Math.ceil(Math.max(0, rect.top)),
    Math.floor(Math.min(innerWidth, rect.right)), Math.floor(Math.min(innerHeight, rect.bottom))];
if (bounds[2] <= bounds[0] || bounds[3] <= bounds[1]) return {identity, available: false};
const point = REVIEW_POINT;
const hit = point ? document.elementFromPoint(point[0], point[1]) : null;
const button = hit?.closest('button,[role=button]');
const label = button?.getAttribute('aria-label')?.trim() || '';
const dialog = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].filter(visible).pop();
const discardDialog = preview && !!dialog && [...dialog.querySelectorAll('button')].some(e =>
    /^(?:Descartar|Discard)$/i.test(e.innerText.trim()));
const editable = node => !!node && (preview
    ? !!node.closest('[contenteditable=true]') && captions[0].contains(node)
    : !!box?.contains(node));
const value = box?.innerText.trim() ?? '';
const expected = EXPECTED_TEXT;
let action = null;
if (discardDialog && button && dialog.contains(button)) {
    if (/^(?:Cancelar|Cancel|Descartar|Discard)$/i.test(button.innerText.trim())) action = 'back';
} else if (!dialog && (!drawer || preview)) {
    if (editable(hit)) action = 'edit';
    else if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
        if (preview && drawer.contains(button)) {
            if (/^(?:Enviar 1 seleccionado|Send 1 selected)$/i.test(label)) action = 'send';
            if (/^(?:Cerrar|Close)$/i.test(label)) action = 'back';
        } else if (!drawer && value && button.closest('#main footer') && /^(?:Enviar|Send)$/i.test(label)) {
            action = 'send';
        }
    }
}
return {identity, available: true, bounds, width: innerWidth, height: innerHeight,
    editable: !dialog && editable(document.activeElement), modal: discardDialog ? 'discard' : preview ? 'attachment' : false,
    blocked: (!!dialog && !discardDialog) || (!!drawer && !preview), attachment: !!drawer, preview, action,
    filled: !!value, matches: expected !== null && value === expected};
"""


    def state(self, point=None, expected=None):
        if not self.current_browser():
            return None
        self.browser.deadline = time.monotonic() + 5
        if not any(
            item["id"] == self.tab and item.get("container_id") == self.personal
            and item.get("mcp_access_mode") in ("same_origin", "full")
            and item["url"].rstrip("/") == self.origin
            for item in self.browser.tabs()
        ):
            return None
        script = self.state_script
        for key, value in (("SELF_ROW", self.self_row), ("COMPOSER", self.composer),
                           ("ATTACHMENT_NAME", self.attachment_name), ("REVIEW_POINT", point), ("EXPECTED_TEXT", expected)):
            script = script.replace(key, json.dumps(value), 1)
        state = self.browser.call("eval_js", tab_id=self.tab, script=script).get("value")
        return state if isinstance(state, dict) else None

    def inspect(self, point=None):
        state = self.state(point)
        if not state or not state["identity"] or not state.get("available") or state.get("blocked"):
            return None
        self.viewport = (state["width"], state["height"])
        self.path = tuple(state["bounds"])
        return state

    def compose(self, text):
        current = self.state()
        if not current:
            raise RuntimeError("WhatsApp de Personal no está disponible.")
        if not current["identity"]:
            if current.get("blocked") or not current.get("ownRow"):
                raise RuntimeError("No pude localizar de forma inequívoca el chat contigo mismo en Personal.")
            self.browser.call("click", tab_id=self.tab, selector=self.self_row)
        for _ in range(15):
            current = self.state(expected=text)
            if current and current["identity"] and current.get("available") and not current["modal"] and not current.get("blocked"):
                break
            time.sleep(0.2)
        else:
            raise RuntimeError("No pude verificar el cuadro de tu chat contigo mismo.")
        if text is None or current["matches"]:
            return
        if current["filled"]:
            raise RuntimeError("Tu chat ya tiene un borrador. Conservé el texto que estaba escrito.")
        self.browser.call("type_text", tab_id=self.tab, selector=self.composer, text=text, use_keyboard=True)
        for _ in range(8):
            current = self.state(expected=text)
            if current and current["identity"] and current.get("matches"):
                return
            time.sleep(0.2)
        raise RuntimeError("No pude comprobar que el mensaje quedara escrito en el cuadro de WhatsApp.")


    attach_button = '#main footer button:is([aria-label="Adjuntar"],[aria-label="Attach"])'

    document_option = 'button[role=menuitem]:is([aria-label="Documento"],[aria-label="Document"])'

    fill_document_script = r"""
const picked = [...document.querySelectorAll(option)]
    .filter(el => el.getClientRects().length);
if (picked.length !== 1) return false;
const proto = HTMLInputElement.prototype;
const descriptor = Object.getOwnPropertyDescriptor(proto, 'click');
const originalClick = proto.click;
const fileInputs = [];
try {
    proto.click = function (...args) {
        if (this.type === 'file') { fileInputs.push(this); return; }
        return originalClick.apply(this, args);
    };
    picked[0].click();
} finally {
    if (descriptor) Object.defineProperty(proto, 'click', descriptor);
    else delete proto.click;
}
const input = fileInputs.length === 1 ? fileInputs[0] : null;
if (!input?.isConnected || input.accept !== '*' || !input.multiple) return false;
const transfer = new DataTransfer();
transfer.items.add(new File(parts, filename, {type: mediaType}));
input.files = transfer.files;
if (input.files.length !== 1 || input.files[0].name !== filename) return false;
input.dispatchEvent(new Event('change', {bubbles: true}));
return true;
"""

    def attachment_eval(self, script):
        if not self.allow_input() or not self.current_browser() or self.final_click:
            raise RuntimeError("La vista de WhatsApp terminó.")
        self.browser.deadline = time.monotonic() + 5
        return self.browser.call("eval_js", tab_id=self.tab, script=(
            self.own_chat_script + "if (!identity) return null;\n" + script
        )).get("value")

    @during_input
    def upload_document(self, filename, media_type, content):
        current = self.inspect()
        if not current or self.final_click:
            raise RuntimeError("El chat autorizado ya no está disponible.")
        if current["attachment"] or current["modal"]:
            raise RuntimeError("Cerrá la vista previa actual antes de elegir otro archivo.")

        # The file is selected and sent by the viewer. Build a File in the page
        # from those bytes, without giving the browser a VPS filesystem path.
        key = "ladybird-review-" + secrets.token_hex(16)
        slot = "globalThis[Symbol.for(" + json.dumps(key) + ")]"
        self.attachment_name = filename
        try:
            if self.attachment_eval(slot + " = []; return true;") is not True:
                raise RuntimeError("No pude verificar el chat contigo mismo.")
            for offset in range(0, len(content), 128 * 1024):
                payload = base64.b64encode(content[offset:offset + 128 * 1024]).decode("ascii")
                if self.attachment_eval(
                    f"{slot}?.push(Uint8Array.from(atob({json.dumps(payload)}), x => x.charCodeAt(0))); return true;"
                ) is not True:
                    raise RuntimeError("La conversación cambió al preparar el archivo.")
            if self.attachment_eval(
                f"return document.querySelectorAll({json.dumps(self.attach_button)}).length === 1;"
            ) is not True:
                raise RuntimeError("WhatsApp no muestra el botón Adjuntar.")
            self.browser.call("click", tab_id=self.tab, selector=self.attach_button)
            option = json.dumps(self.document_option)
            for _ in range(12):
                if self.attachment_eval(
                    f"return [...document.querySelectorAll({option})].filter(el => el.getClientRects().length).length === 1;"
                ) is True:
                    break
                time.sleep(0.15)
            else:
                raise RuntimeError("WhatsApp no muestra la opción Documento.")
            prefix = f"const parts = {slot}; delete {slot}; if (!parts?.length) return false;\n"
            prefix += f"const filename = {json.dumps(filename)}, mediaType = {json.dumps(media_type)}, option = {option};\n"
            if self.attachment_eval(prefix + self.fill_document_script) is not True:
                raise RuntimeError("WhatsApp no abrió el selector de documentos.")
            for _ in range(18):
                state = self.inspect()
                if state and state["preview"]:
                    return
                time.sleep(0.2)
            raise RuntimeError("WhatsApp recibió el archivo, pero no pude confirmar su vista previa.")
        finally:
            # A retry uses a fresh slot. Prevent abandoned bytes from remaining
            # in the authorized page when the chat switches or the viewer ends.
            try:
                self.browser.deadline = time.monotonic() + 3
                self.browser.call("eval_js", tab_id=self.tab, script=(
                    "if (location.origin === " + json.dumps(self.origin) + f") delete {slot}; return true;"
                ))
            except Exception:
                pass



    def capture(self):
        png, scope = super().capture()
        if not png:
            return None, None
        bounds, _ = scope
        with Image.open(io.BytesIO(png)) as image:
            # Translate the DOM's CSS pixels to the native screenshot's pixel dimensions.
            crop = tuple(round(value * image.size[index % 2] / self.viewport[index % 2])
                         for index, value in enumerate(bounds))
            output = io.BytesIO()
            image.crop(crop).save(output, "PNG", compress_level=3)
        return output.getvalue(), scope

    def position(self, point, size):
        if not all(0 <= value < edge for value, edge in zip(point, size)):
            return None
        left, top, right, bottom = self.path
        return left + int(point[0] * (right - left) / size[0]), top + int(point[1] * (bottom - top) / size[1])

    def key(self, symbol, modifiers):
        # A click on WhatsApp's real Send control is the only way to submit from this view.
        if symbol in (0xff09, 0xff0d, 0xff1b):
            return
        super().key(symbol, modifiers)

    def paste(self, text):
        super().paste("".join(char if char.isprintable() else " " for char in text))

