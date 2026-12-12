function observeNewChats(Chat, Msg, own, floor, notify = () => {}) {
    const key = Symbol.for("ladybird.whatsapp.chat-events.observer.v1");
    if (globalThis[key]?.active) {
        globalThis[key].setNotifier(notify);
        return true;
    }
    if (!Chat?.on || !Chat?.off || !Msg?.on || !Msg?.off || !own.size) return false;

    const serialize = id =>
        typeof id === "string" ? id : (id?._serialized ?? (id?.user && id?.server ? id.user + "@" + id.server : null));
    const isDirect = id => /@(?:c\.us|s\.whatsapp\.net|lid)$/.test(id ?? "");
    const isGroup = id => (id ?? "").endsWith("@g.us");
    const excluded = new Set([
        "protocol",
        "revoked",
        "notification",
        "notification_template",
        "e2e_notification",
        "call_log",
    ]);
    const joined = new Set(["add", "invite", "linked_group_join"]);
    const known = new Set();
    const seen = new Set();
    const records = [];
    let directoryChanged = false;

    function remember(chat) {
        const id = serialize(chat?.id);
        if (isDirect(id)) known.add(id);
    }
    Chat.getModelsArray().forEach(remember);

    function onChatLoaded(chat) {
        if (Number(chat?.t) > 0 && Number(chat.t) < floor) remember(chat);
        directoryChanged = true;
        notify();
    }

    function publish(type, id, timestamp, title) {
        const identity = type + ":" + id;
        if (seen.has(identity)) return;
        seen.add(identity);
        if (seen.size > 256) seen.delete(seen.values().next().value);
        records.push({ type, id, timestamp, title: typeof title === "string" ? title.trim().slice(0, 140) : "" });
        if (records.length > 100) records.shift();
        notify();
    }

    function onMessage(message) {
        if (!message?.isNewMsg || !Number.isSafeInteger(message.t) || message.t < floor) return;
        const remote = serialize(message.id?.remote) ?? serialize(message.id?.fromMe ? message.to : message.from);
        if (!remote) return;

        if (isGroup(remote) && message.type === "gp2" && joined.has(message.subtype)) {
            const recipients = Array.isArray(message.recipients) ? message.recipients : [];
            if (!recipients.some(recipient => own.has(serialize(recipient) ?? serialize(recipient?.id)))) return;
            const changeId = message.id?._serialized ?? message.id?.id;
            if (typeof changeId !== "string") return;
            const chat = Chat.get(remote);
            publish(
                "group_joined",
                remote + ":" + changeId,
                message.t,
                chat?.groupMetadata?.subject ?? chat?.name ?? chat?.formattedTitle
            );
            return;
        }

        if (
            !isDirect(remote) ||
            own.has(remote) ||
            known.has(remote) ||
            message.id?.fromMe !== false ||
            !message.type ||
            excluded.has(message.type)
        )
            return;
        const chat = Chat.get(remote);
        const chatId = serialize(chat?.id);
        const contactId = serialize(chat?.contact?.id);
        const alreadyKnown = known.has(chatId) || known.has(contactId);
        const hadEarlierActivity = chat?.msgs
            ?.getModelsArray?.()
            .some(item => Number(item?.t) > 0 && Number(item.t) < message.t && !excluded.has(item.type));
        known.add(remote);
        if (isDirect(chatId)) known.add(chatId);
        if (isDirect(contactId)) known.add(contactId);
        if (alreadyKnown || hadEarlierActivity) return;
        publish(
            "new_conversation",
            chatId ?? remote,
            message.t,
            chat?.contact?.name ?? chat?.name ?? chat?.formattedTitle ?? message.notifyName
        );
    }

    Chat.on("add", onChatLoaded);
    try {
        Msg.on("add", onMessage);
    } catch (error) {
        Chat.off("add", onChatLoaded);
        throw error;
    }
    const observer = Object.freeze({
        active: true,
        setNotifier(callback) {
            notify = callback;
        },
        read() {
            return records.map(item => ({ ...item }));
        },
        takeDirectoryChanged() {
            const changed = directoryChanged;
            directoryChanged = false;
            return changed;
        },
        stop() {
            Chat.off("add", onChatLoaded);
            Msg.off("add", onMessage);
            records.length = 0;
            seen.clear();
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
