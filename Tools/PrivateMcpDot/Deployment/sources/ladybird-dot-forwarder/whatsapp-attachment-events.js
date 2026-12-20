function observeWhatsAppAttachments(Msg, own, notify = () => {}) {
    const key = Symbol.for("ladybird.whatsapp.attachment-links.v3");
    const identity = JSON.stringify([...own].sort());
    if (globalThis[key]?.active && globalThis[key].apiVersion === 5 && globalThis[key].identity === identity) {
        globalThis[key].setNotifier(notify);
        return globalThis[key];
    }
    globalThis[key]?.stop();
    if (!Msg?.on || !Msg?.off || !own.size) return null;
    globalThis[Symbol.for("ladybird.whatsapp.attachment-links.v1")]?.stop();
    globalThis[Symbol.for("ladybird.whatsapp.attachment-links.v2")]?.stop();

    const kinds = new Set(["document", "image", "video", "audio", "ptt", "sticker"]);
    const serialize = value => (typeof value === "string" ? value : (value?._serialized ?? value?.$1));
    const records = new Map();
    const prepared = new Map();
    const acknowledged = new Set();
    let watches = new Map();
    let floor = Infinity;
    let pdfCutover = 0;
    let selection;

    function entry(message) {
        const remote = serialize(message?.id?.remote);
        const messageId = serialize(message?.id);
        if (
            !remote ||
            !messageId ||
            !kinds.has(message.type) ||
            !Number.isSafeInteger(message.t) ||
            message.isViewOnce ||
            message.isViewOnceV2 ||
            message.isEphemeral ||
            Number(message.ephemeralDuration) > 0
        )
            return null;
        if(message.isViewOnceV2Extension || message.chat?.ephemeralDuration>0)return null;
        const multi=!own.has(remote) && !message.chat?.contact?.isMe && /@(g\.us|lid|c\.us|s\.whatsapp\.net)$/.test(remote) ? watches.get('@personal-inbox'):undefined;
        const watch = multi || watches.get(remote);
        if (!watch) return null;
        const self = own.has(remote);
        if (
            self &&
            pdfCutover &&
            message.t >= pdfCutover &&
            message.type === "document" &&
            (message.mimetype === "application/pdf" || /\.pdf$/i.test(message.filename ?? ""))
        )
            return null;
        if (self) {
            if (message.id.fromMe === true && !(message.ack > 0)) return null;
        } else if (multi) {
            if(typeof message.id.fromMe!=='boolean'||(message.id.fromMe && !(message.ack>0)))return null;
        } else if (message.id.fromMe !== false) {
            return null;
        }
        if (message.t * 1000 < Math.max(floor, watch.since)) return null;
        return {
            contextRemote: remote,
            contextId: message.id.id || messageId,
            messageId,
            watchId: watch.id,
            ...(multi?{remote,mid:message.id.id,scope:remote.endsWith('@g.us')?'group':'direct',sent:message.id.fromMe,
             sender:String(message.notifyName??'').slice(0,140),title:String(message.chat?.groupMetadata?.subject??message.chat?.formattedTitle??'').slice(0,140),
             caption:String(message.caption??'').slice(0,4096)}:{}),
            self,
            timestamp: message.t,
            kind: message.type,
            filename: typeof message.filename === "string" ? message.filename : null,
        };
    }

    function observe(message) {
        const details = entry(message);
        if (!details || acknowledged.has(details.messageId) || records.has(details.messageId)) return;
        records.set(details.messageId, { message, details });
        if (records.size > 256) records.delete(records.keys().next().value);
        notify();
    }

    // Acquisition is push. Only a changed selection takes an initial snapshot
    // of models already loaded; read and job retries never scan the collection.
    const onUpdate = message => observe(message);
    const events = ["add", "change:type", "change:ack", "change:mimetype"];
    for (const event of events) Msg.on(event, onUpdate);

    const observer = Object.freeze({
        active: true,
        apiVersion: 5,
        identity,
        setNotifier(callback) {
            notify = callback;
        },
        update(selected, notBefore, selfPdfNotBefore = 0) {
            if (
                !Array.isArray(selected) ||
                !Number.isSafeInteger(notBefore) ||
                notBefore < 0 ||
                !Number.isSafeInteger(selfPdfNotBefore) ||
                selfPdfNotBefore < 0
            )
                throw new Error("Invalid selection");
            const valid = selected.filter(
                watch =>
                    typeof watch?.id === "string" &&
                    /^chat_[a-f0-9]{36}$/.test(watch.id) &&
                    typeof watch.remote === "string" &&
                    Number.isSafeInteger(watch.since) &&
                    watch.since >= 0
            );
            const next = JSON.stringify([valid, notBefore, selfPdfNotBefore]);
            if (selection === next) return false;
            selection = next;
            pdfCutover = selfPdfNotBefore;
            watches = new Map();
            for (const watch of valid) {
                watches.set(watch.remote, watch);
                if (watch.alias && !watches.has(watch.alias)) watches.set(watch.alias, watch);
            }
            floor = notBefore;
            for (const message of Msg.getModelsArray()) observe(message);
            return true;
        },
        read() {
            return [...records.values()].flatMap(({ message }) => {
                const details = entry(message);
                return details ? [details] : [];
            });
        },
        acknowledge(ids) {
            for (const id of ids) {
                records.delete(id);
                acknowledged.add(id);
                if (acknowledged.size > 1024) acknowledged.delete(acknowledged.values().next().value);
            }
        },
        async begin(messageId, expected) {
            const message = Msg.get?.(messageId) ?? (await Msg.getMessagesById?.([messageId]))?.messages?.[0];
            const matched = entry(message);
            if (
                !matched ||
                matched.watchId !== expected.watchId ||
                matched.timestamp !== expected.timestamp ||
                matched.messageId !== messageId ||
                matched.kind !== expected.kind
            )
                return { status: "unavailable" };
            if (Number(message.size) > expected.limit) return { status: "too_large" };
            await message.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: false });
            const media = message.mediaObject ?? message.mediaData;
            const current = entry(message);
            if (
                !media ||
                !current ||
                current.watchId !== expected.watchId ||
                current.timestamp !== expected.timestamp ||
                current.kind !== expected.kind
            )
                return { status: "unavailable" };
            let blob;
            try {
                blob = window
                    .require("WAWebMediaInMemoryBlobCache")
                    .InMemoryMediaBlobCache.get(media.filehash ?? message.filehash);
            } catch {}
            blob ??= await media.mediaBlob?.forceToBlob?.();
            blob ??= media.mediaBlob;
            if (!(blob instanceof Blob) || !blob.size) return { status: "pending" };
            if (blob.size > expected.limit) return { status: "too_large" };
            if (Number(message.size) > 0 && Number(message.size) !== blob.size) return { status: "pending" };
            prepared.set(messageId, { blob, message, expected });
            return {
                status: "ready",
                size: blob.size,
                mime: message.mimetype || blob.type,
                filename: matched.filename,
                filehash: message.filehash !== undefined ? message.filehash : media.filehash,
            };
        },
        async part(messageId, offset) {
            const item = prepared.get(messageId);
            const current = item && entry(item.message);
            if (
                !item ||
                !current ||
                current.watchId !== item.expected.watchId ||
                current.timestamp !== item.expected.timestamp ||
                current.kind !== item.expected.kind ||
                !Number.isSafeInteger(offset) ||
                offset < 0 ||
                offset >= item.blob.size
            )
                return null;
            const slice = item.blob.slice(offset, offset + 196608);
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(slice);
            });
        },
        release(messageId) {
            prepared.delete(messageId);
        },
        stop() {
            for (const event of events) Msg.off(event, onUpdate);
            prepared.clear();
            records.clear();
            delete globalThis[key];
        },
    });
    Object.defineProperty(globalThis, key, { value: observer, configurable: true });
    return observer;
}
