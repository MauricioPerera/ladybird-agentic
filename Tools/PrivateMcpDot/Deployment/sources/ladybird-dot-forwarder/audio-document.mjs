import { createHash } from "node:crypto";

// Also serialized into the WhatsApp observer. A filename is only a fallback
// for missing/generic MIME. The private decoder must still validate the bytes.
export function audioDocument(mime, filename) {
    const type = String(mime ?? "").split(";", 1)[0].trim().toLowerCase();
    if (/^audio\/[a-z0-9.+_-]+$/.test(type) || type === "application/ogg") return true;
    return ["", "application/octet-stream", "binary/octet-stream"].includes(type) &&
        /\.(?:ogg|oga|opus|m4a|mp3|wav|flac|aac|amr|wma|aiff|caf|mka|weba)$/i.test(String(filename ?? "").trim());
}

export function folioContext(event, file) {
    if (!event.contextRemote || !event.contextId) return {};
    const digest = value => createHash("sha256").update(value).digest("hex");
    const audio = ["ptt", "audio"].includes(event.kind) ||
        (event.kind === "document" && audioDocument(file.mime, file.nombre));
    return {
        folio_origin: "wa-" + digest(event.contextRemote + "|" + event.contextId).slice(0, 32),
        folio_chat: digest(event.contextRemote).slice(0, 16),
        folio_type: audio ? "audio" : event.kind,
    };
}
