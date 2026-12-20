function observeSelfPdfs(Msg, own, notBefore, notify = () => {}) {
    const key = Symbol.for("ladybird.whatsapp.self-pdfs.v2");
    globalThis[Symbol.for("ladybird.whatsapp.self-pdfs.v1")]?.stop();
    const existing = globalThis[key];
    const identity = JSON.stringify([...own].sort());
    if (existing?.identity === identity && existing.notBefore === notBefore) {
        existing.setNotifier(notify);
        return existing;
    }
    existing?.stop();
    if (!Msg?.on || !Msg?.off || !own.size) return null;

    const serialize = id =>
        typeof id === "string"
            ? id
            : (id?._serialized ??
              (typeof id?.$1 === "string" ? id.$1 : null) ??
              (id?.user && id?.server ? id.user + "@" + id.server : null));
    const pending = new Map();
    const prepared = new Map();
    const seen = new Set();
    const blockSize = 128 * 1024;

    function eligible(message) {
        const id = serialize(message?.id);
        return (
            typeof id === "string" &&
            id.length <= 256 &&
            own.has(serialize(message.id.remote)) &&
            typeof message.id.fromMe === "boolean" &&
            (message.id.fromMe === false || message.ack > 0) &&
            message.type === "document" &&
            (message.mimetype === "application/pdf" || /\.pdf$/i.test(message.filename ?? "")) &&
            Number.isSafeInteger(message.t) &&
            message.t >= notBefore &&
            !message.isViewOnce &&
            !message.isViewOnceV2 &&
            !message.isEphemeral &&
            !(Number(message.ephemeralDuration) > 0)
        );
    }

    function collect(message) {
        if (!eligible(message)) return;
        const id = serialize(message.id);
        if (seen.has(id) || pending.has(id)) return;
        pending.set(id, message);
        if (pending.size > 256) pending.delete(pending.keys().next().value);
        notify();
    }

    const events = ["add", "change:type", "change:ack", "change:mimetype"];
    const observer = Object.freeze({
        identity,
        notBefore,
        setNotifier(callback) {
            notify = callback;
        },
        read() {
            return [...pending.values()].filter(eligible).map(message => ({
                id: serialize(message.id),
                timestamp: message.t,
                filename: typeof message.filename === "string" ? message.filename.slice(0, 120) : "",
            }));
        },
        acknowledge(ids) {
            for (const id of ids) {
                pending.delete(id);
                seen.add(id);
            }
            while (seen.size > 1024) seen.delete(seen.values().next().value);
        },
        async begin(id, timestamp, limit) {
            const message = Msg.get(id) ?? Msg.getModelsArray().find(item => serialize(item.id) === id);
            if (!eligible(message) || message.t !== timestamp) return null;
            if (Number(message.size) > limit) return { tooLarge: true };
            await message.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: false });
            if (!eligible(message)) return null;
            const media = message.mediaObject ?? message.mediaData;
            if (!media) return null;
            let blob;
            try {
                blob = window
                    .require("WAWebMediaInMemoryBlobCache")
                    .InMemoryMediaBlobCache.get(media.filehash ?? message.filehash);
            } catch {
                // Some versions only expose the blob on the message model.
            }
            blob ??= await media.mediaBlob?.forceToBlob?.();
            blob ??= media.mediaBlob;
            if (
                !(blob instanceof Blob) ||
                !blob.size ||
                (Number(message.size) > 0 && Number(message.size) !== blob.size)
            )
                return null;
            if (blob.size > limit) return { tooLarge: true };
            prepared.set(id, { blob, message });
            return { size: blob.size, hash: message.filehash ?? media.filehash };
        },
        async part(id, offset) {
            const result = prepared.get(id);
            if (!result || !eligible(result.message) || offset < 0 || offset >= result.blob.size) return null;
            const slice = result.blob.slice(offset, offset + blockSize);
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(slice);
            });
        },
        release(id) {
            prepared.delete(id);
        },
        stop() {
            for (const event of events) Msg.off(event, collect);
            pending.clear();
            prepared.clear();
            delete globalThis[key];
        },
    });
    for (const event of events) Msg.on(event, collect);
    Object.defineProperty(globalThis, key, { value: observer, configurable: true });
    // One initial snapshot closes the gap before the listener was installed.
    // Further reads only drain events; they never rescan message models.
    for (const message of Msg.getModelsArray()) collect(message);
    return observer;
}
