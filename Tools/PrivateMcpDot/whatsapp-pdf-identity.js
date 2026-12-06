function findPdfIdentity(Chat, Msg, filename) {
    const serialize = id => (typeof id === "string" ? id : id?._serialized);
    const chat = Chat.getActive?.();
    const chatId = serialize(chat?.id);
    if (!chatId) return null;

    const matches = new Map();
    const chatMessages = chat.msgs?.getModelsArray?.() ?? [];
    const loadedMessages = Msg.getModelsArray?.() ?? [];
    for (const message of [...chatMessages, ...loadedMessages]) {
        if (serialize(message?.id?.remote) !== chatId || message.type !== "document" || message.filename !== filename)
            continue;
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
