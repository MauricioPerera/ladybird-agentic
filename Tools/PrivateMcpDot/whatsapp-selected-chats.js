function observeSelectedChats(Msg) {
    const key = Symbol.for("ladybird.whatsapp.selected-chats.observer.v2");
    globalThis[Symbol.for("ladybird.whatsapp.selected-chats.observer.v1")]?.stop();
    if (globalThis[key]?.active) return true;
    if (typeof Msg?.on !== "function" || typeof Msg?.off !== "function") return false;
    const serialize = id =>
        typeof id === "string" ? id : (id?._serialized ?? (id?.user && id?.server ? id.user + "@" + id.server : null));
    let byRemote = new Map();
    let pdfOwn = new Set();
    const pending = new Map();
    const seen = new Set();
    const messages = [];
    const excluded = new Set([
        "gp2",
        "protocol",
        "revoked",
        "notification",
        "notification_template",
        "e2e_notification",
        "call_log",
    ]);

    function selected(message) {
        if (message?.id?.fromMe !== false || !Number.isSafeInteger(message.t)) return null;
        const remote = serialize(message.id.remote) ?? serialize(message.from);
        const watch = byRemote.get(remote);
        if (!watch || message.t < Math.floor(watch.since / 1000)) return null;
        const messageId = message.id._serialized ?? message.id.id;
        return typeof messageId === "string" ? { watch, messageId } : null;
    }

    function collect(message, match, observed) {
        if (typeof message.type !== "string" || excluded.has(message.type)) return;
        const remote = serialize(message.id.remote) ?? serialize(message.from);
        if (
            pdfOwn.has(remote) &&
            message.type === "document" &&
            (message.mimetype === "application/pdf" || /\.pdf$/i.test(message.filename ?? ""))
        )
            return;
        const { watch, messageId } = match;
        if (observed < watch.since) return;
        const identity = watch.id + ":" + messageId;
        if (seen.has(identity)) return;
        seen.add(identity);
        if (seen.size > 512) seen.delete(seen.values().next().value);
        messages.push({ watchId: watch.id, messageId, timestamp: message.t, observed });
        if (messages.length > 150) messages.shift();
    }

    function onAdd(message) {
        if (!message?.isNewMsg) return;
        const match = selected(message);
        if (!match) return;
        const observed = Date.now();
        const identity = match.watch.id + ":" + match.messageId;
        if (message.type === "ciphertext") {
            if (!seen.has(identity)) pending.set(identity, observed);
            if (pending.size > 256) pending.delete(pending.keys().next().value);
        } else {
            pending.delete(identity);
            collect(message, match, observed);
        }
    }

    function onType(message) {
        const match = selected(message);
        if (!match || message.type === "ciphertext") return;
        const identity = match.watch.id + ":" + match.messageId;
        const observed = pending.get(identity);
        pending.delete(identity);
        if (observed !== undefined) collect(message, match, observed);
    }

    Msg.on("add", onAdd);
    try {
        Msg.on("change:type", onType);
    } catch (error) {
        Msg.off("add", onAdd);
        throw error;
    }
    const observer = Object.freeze({
        active: true,
        update(watches, own = []) {
            pdfOwn = new Set(own);
            const lookup = new Map();
            for (const watch of watches) {
                lookup.set(watch.remote, watch);
                if (watch.alias && !lookup.has(watch.alias)) lookup.set(watch.alias, watch);
            }
            byRemote = lookup;
        },
        read() {
            return messages.map(message => ({ ...message }));
        },
        stop() {
            Msg.off("add", onAdd);
            Msg.off("change:type", onType);
            delete globalThis[key];
        },
    });
    try {
        Object.defineProperty(globalThis, key, { value: observer, configurable: true });
    } catch (error) {
        observer.stop();
        throw error;
    }
    return true;
}
