function observeSelectedChats(Msg, notify = () => {}) {
    const key = Symbol.for("ladybird.whatsapp.selected-chats.observer.v3");
    globalThis[Symbol.for("ladybird.whatsapp.selected-chats.observer.v1")]?.stop();
    globalThis[Symbol.for("ladybird.whatsapp.selected-chats.observer.v2")]?.stop();
    if (globalThis[key]?.active) {
        globalThis[key].setNotifier(notify);
        return true;
    }
    if (typeof Msg?.on !== "function" || typeof Msg?.off !== "function") return false;
    const serialize = id =>
        typeof id === "string"
            ? id
            : (id?._serialized ?? id?.$1 ?? (id?.user && id?.server ? id.user + "@" + id.server : null));
    let byRemote = new Map();
    let pdfOwn = new Set();
    let own = new Set();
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
        if (typeof message?.id?.fromMe !== "boolean" || !Number.isSafeInteger(message.t)) return null;
        if (message.isViewOnce || message.isViewOnceV2 || message.isEphemeral || Number(message.ephemeralDuration) > 0)
            return null;
        const remote = serialize(message.id.remote) ?? serialize(message.from);
        const watch = byRemote.get(remote);
        if (!watch || message.t < Math.floor(watch.since / 1000)) return null;
        if (message.id.fromMe && !(message.ack > 0)) return null;
        const messageId = serialize(message.id) ?? message.id.id;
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
        const text =
            typeof message.body === "string"
                ? message.body
                : typeof message.caption === "string"
                  ? message.caption
                  : "";
        if (message.type === "chat" && !text) return;
        seen.add(identity);
        if (seen.size > 512) seen.delete(seen.values().next().value);
        messages.push({
            watchId: watch.id,
            messageId,
            stanzaId: typeof message.id.id === "string" ? message.id.id : messageId,
            self: own.has(remote),
            timestamp: message.t,
            observed,
            text: text.slice(0, 65536),
            truncated: text.length > 65536,
            messageType: message.type,
            fromMe: message.id.fromMe,
            sender: typeof message.notifyName === "string" ? message.notifyName.slice(0, 140) : "",
            filename: typeof message.filename === "string" ? message.filename.slice(0, 240) : "",
        });
        if (messages.length > 150) messages.shift();
        notify();
    }

    function onAdd(message) {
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
        if (observed !== undefined) collect(message, match, observed);
        else onAdd(message);
    }

    Msg.on("add", onAdd);
    try {
        Msg.on("change:type", onType);
        Msg.on("change:body", onType);
        Msg.on("change:ack", onType);
    } catch (error) {
        Msg.off("add", onAdd);
        Msg.off("change:type", onType);
        Msg.off("change:body", onType);
        Msg.off("change:ack", onType);
        throw error;
    }
    const observer = Object.freeze({
        active: true,
        setNotifier(callback) {
            notify = callback;
        },
        update(watches, self = [], automaticSelfPdfs = false) {
            own = new Set(self);
            pdfOwn = new Set(automaticSelfPdfs ? self : []);
            const lookup = new Map();
            for (const watch of watches) {
                lookup.set(watch.remote, watch);
                if (watch.alias && !lookup.has(watch.alias)) lookup.set(watch.alias, watch);
            }
            byRemote = lookup;
            // One snapshot at activation closes the race between callback
            // verification and installing the listener. Reads never rescan.
            if (lookup.size) for (const message of Msg.getModelsArray()) onAdd(message);
        },
        read() {
            return messages.map(message => ({ ...message }));
        },
        stop() {
            Msg.off("add", onAdd);
            Msg.off("change:type", onType);
            Msg.off("change:body", onType);
            Msg.off("change:ack", onType);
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
