function findPdfIdentity(Chat, Msg, filename) {
    const serialize = id => {
        if (typeof id === "string") return id;
        const serialized = typeof id?._serialized === "string" ? id._serialized : null;
        const alternate = typeof id?.$1 === "string" ? id.$1 : null;
        if (serialized && alternate && serialized !== alternate) return null;
        return serialized ?? alternate;
    };
    const chat = Chat.getActive?.();
    const chatId = serialize(chat?.id);
    if (!chatId) return null;

    const matches = new Map();
    const chatMessages = chat.msgs?.getModelsArray?.() ?? [];
    const loadedMessages = Msg.getModelsArray?.() ?? [];
    for (const message of [...chatMessages, ...loadedMessages]) {
        if (message?.type !== "document" || message.filename !== filename) continue;
        const remote = message.id?.remote;
        const remoteId = serialize(remote);
        if (remoteId !== chatId) {
            // An inconsistent ID that names this chat cannot safely be skipped
            // when deciding whether the filename identifies a unique document.
            if (!remoteId && (remote?._serialized === chatId || remote?.$1 === chatId)) return null;
            continue;
        }
        const messageId = serialize(message.id);
        if (!messageId || typeof message.filehash !== "string") return null;
        const hash = matches.get(messageId);
        if (hash !== undefined && hash !== message.filehash) return null;
        matches.set(messageId, message.filehash);
    }
    if (matches.size !== 1) return null;
    const [[messageId, hash]] = matches;
    return { chatId, messageId, hash };
}
