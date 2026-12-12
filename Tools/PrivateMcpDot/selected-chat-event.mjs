import { createHash } from "node:crypto";

export function selectedChatEvent(directory, containerId, message) {
    const watch = typeof message?.watchId === "string" ? directory.active(message.watchId) : null;
    if (
        !watch ||
        typeof message.messageId !== "string" ||
        !Number.isSafeInteger(message.timestamp) ||
        !Number.isSafeInteger(message.observed) ||
        message.observed < watch.since ||
        message.timestamp < Math.floor(watch.since / 1000) ||
        typeof message.text !== "string" ||
        message.text.length > 65536 ||
        typeof message.messageType !== "string"
    )
        return null;
    // Preserve the deployed Personal Signal route's ID so one message cannot
    // produce a second event when the collection observer also sees it.
    const identity =
        containerId === "personal" && message.self === true && typeof message.stanzaId === "string"
            ? ["ladybird-personal-self-chat", message.stanzaId]
            : ["ladybird-selected-chat", watch.id, message.messageId];
    const id = "wa_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    return {
        id,
        watchId: watch.id,
        timestamp: message.timestamp,
        envelope: {
            source: "whatsapp",
            tipo: "subscribed_message",
            containerId,
            chat_id: watch.id,
            [watch.kind === "group" ? "grupo" : "chat"]: watch.name,
            wa_message_id: id,
            texto: message.text,
            message_type: message.messageType,
            from_me: message.fromMe === true,
            truncated: message.truncated === true,
            sender: typeof message.sender === "string" ? message.sender.slice(0, 140) : "",
            filename: typeof message.filename === "string" ? message.filename.slice(0, 240) : "",
        },
    };
}
