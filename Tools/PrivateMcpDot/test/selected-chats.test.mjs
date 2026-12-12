import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createChatDirectory } from "../dot-whatsapp-directory.mjs";
import { registerLadybirdChatTools } from "../dot-whatsapp-tools.ts";
import { selectedChatEvent } from "../selected-chat-event.mjs";

test("physical watches advance to the remaining callbacks' start without resetting an idempotent selection", async () => {
    const db = new DatabaseSync(":memory:");
    try {
        db.exec("CREATE TABLE events(watch_id TEXT,payload BLOB)");
        const directory = createChatDirectory(db, Buffer.alloc(32, 1), "owner");
        directory.update([{ remote: "42@lid", name: "Fixture self", isSelf: true }]);
        const resolved = await directory.request({
            owner: "owner",
            containerId: "personal",
            action: "resolve_chat",
            self: true,
        });
        const chatId = resolved.subscription.id;
        assert.equal(directory.reconcile([{ chatId, startedAt: 1000 }]), true);
        const first = directory.version;
        assert.equal(directory.reconcile([{ chatId, startedAt: 1000 }]), true);
        assert.equal(directory.version, first);
        assert.equal(directory.reconcile([{ chatId, startedAt: 3000 }]), true);
        assert.equal(directory.watches()[0].since, 3000);
        assert.ok(directory.version > first);
        directory.reconcile([]);
        assert.equal(directory.watches().length, 0);
    } finally {
        db.close();
    }
});

test("selected messages include text, delayed decryption and acknowledged self messages without opening chats", () => {
    const msg = new EventEmitter();
    const models = [];
    msg.getModelsArray = () => models;
    const key = Symbol.for("ladybird.whatsapp.selected-chats.observer.v3");
    let pushes = 0;
    const context = { Msg: msg, notify: () => pushes++ };
    runInNewContext(
        "(" + readFileSync(new URL("../whatsapp-selected-chats.js", import.meta.url), "utf8") + ")(Msg, notify)",
        context
    );
    const observer = context[key];
    const since = Date.now();
    const message = (id, changes = {}) => ({
        id: { $1: id, remote: { $1: "42@lid" }, fromMe: false },
        t: Math.ceil(since / 1000),
        type: "chat",
        body: "synthetic text",
        ...changes,
    });
    observer.update([{ id: "watch", remote: "42@lid", alias: "43@lid", since }], ["42@lid"], true);
    const incoming = message("incoming");
    msg.emit("add", incoming);
    msg.emit("add", incoming);
    const encrypted = message("delayed", { type: "ciphertext", body: undefined });
    msg.emit("add", encrypted);
    encrypted.type = "chat";
    msg.emit("change:type", encrypted);
    encrypted.body = "decrypted synthetic text";
    msg.emit("change:body", encrypted);
    const self = message("self", { id: { $1: "self", remote: "42@lid", fromMe: true }, ack: 0 });
    msg.emit("add", self);
    self.ack = 1;
    msg.emit("change:ack", self);
    msg.emit("add", message("alias", { id: { $1: "alias", remote: "43@lid", fromMe: false } }));
    msg.emit("add", message("old", { t: Math.floor(since / 1000) - 1 }));
    msg.emit("add", message("other", { id: { $1: "other", remote: "99@lid", fromMe: false } }));
    msg.emit("add", message("ephemeral", { isEphemeral: true }));
    msg.emit("add", message("view-once", { isViewOnce: true }));
    msg.emit("add", message("protocol", { type: "protocol" }));
    msg.emit("add", message("pdf", { type: "document", mimetype: "application/pdf" }));
    models.push(message("missed-event"));
    const result = observer.read();
    assert.deepEqual(
        Array.from(result, row => row.messageId),
        ["incoming", "delayed", "self", "alias"]
    );
    assert.equal(result[1].text, encrypted.body);
    assert.equal(result[2].fromMe, true);
    assert.equal(pushes, 4);
    // Reading a queue must never scan the application's models or recover
    // historical content behind an event subscription.
    msg.getModelsArray = () => {
        throw new Error("Polling is forbidden");
    };
    assert.equal(observer.read().length, 4);
    observer.update([]);
    msg.emit("add", message("unsubscribed"));
    assert.equal(observer.read().length, 4);
    observer.stop();
    assert.equal(msg.eventNames().length, 0);
});

test("read-only catalogue resolves names without exposing messages or mixing profiles", async () => {
    const db = new DatabaseSync(":memory:");
    try {
        db.exec("CREATE TABLE events (watch_id TEXT, payload BLOB)");
        const directory = createChatDirectory(db, Buffer.alloc(32, 1), "owner");
        directory.update([
            { remote: "42@lid", name: "Self", isSelf: true },
            { remote: "43@lid", name: "Team A" },
            { remote: "44@lid", name: "Team B" },
        ]);
        const ask = (action, extra = {}) =>
            directory.request({ action, owner: "owner", containerId: "personal", ...extra });
        assert.ok((await ask("resolve_chat", { containerId: "work", query: "Self" })).error);
        assert.ok((await ask("resolve_chat", { owner: "other", query: "Self" })).error);
        const found = await ask("resolve_chat", { query: "self" });
        assert.match(found.subscription.id, /^chat_[a-f0-9]{36}$/);
        assert.equal(found.subscription.name, "Self");
        assert.equal((await ask("resolve_chat", { self: true })).subscription.id, found.subscription.id);
        assert.equal(JSON.stringify(found).includes("42@lid"), false);
        const ambiguous = await ask("resolve_chat", { query: "team" });
        assert.equal(ambiguous.total, 2);
        assert.equal(ambiguous.subscription, undefined);
        assert.equal((await ask("resolve_chat")).total, 3);
        const first = await ask("resolve_chat", { limit: 1 });
        assert.equal(first.nextOffset, 1);
        assert.equal(first.subscription, undefined);
        const second = await ask("resolve_chat", { offset: 1, limit: 1 });
        assert.notEqual(second.chats[0].id, first.chats[0].id);
        assert.equal(second.total, 3);
        directory.applied(Number.MAX_SAFE_INTEGER);
        const response = await ask("subscribe", { chatId: found.subscription.id });
        assert.equal(response.delivery, "new_messages_with_content");
        assert.equal(response.listening, true);
        const watch = directory.active(found.subscription.id);
        const message = {
            watchId: watch.id,
            messageId: "fixture",
            timestamp: Math.ceil(watch.since / 1000),
            observed: Date.now(),
            text: "x".repeat(5000),
            messageType: "chat",
        };
        const event = selectedChatEvent(directory, "personal", message);
        assert.equal(event.envelope.tipo, "subscribed_message");
        assert.equal(event.envelope.texto.length, 5000);
        assert.equal(event.id, selectedChatEvent(directory, "personal", message).id);
        const legacy = { ...message, self: true, stanzaId: "stanza", messageId: "serialized-one" };
        assert.equal(
            selectedChatEvent(directory, "personal", legacy).id,
            selectedChatEvent(directory, "personal", { ...legacy, messageId: "serialized-two" }).id
        );
        assert.notEqual(
            selectedChatEvent(directory, "personal", legacy).id,
            selectedChatEvent(directory, "work", legacy).id
        );
        assert.equal(selectedChatEvent(directory, "personal", { ...message, timestamp: 1 }), null);
        await ask("unsubscribe", { chatId: watch.id });
        assert.equal(selectedChatEvent(directory, "personal", message), null);
    } finally {
        db.close();
    }
});

test("a deleted or replaced Dot cannot be reported as active from a stale forwarder connection", async () => {
    const tools = new Map();
    let current;
    registerLadybirdChatTools(
        { registerTool: (name, config, handler) => tools.set(name, { config, handler }) },
        () => "owner",
        {
            current: () => ({ mode: "read_only", events: true }),
            request: () => {
                throw new Error("No grant needed");
            },
        },
        async () => ({
            subscription: { id: "chat" },
            listening: true,
            connectionId: "old-dot",
            event: { name: "demo.message.created", arguments: { topic: "operator-topic" } },
        }),
        (owner, topic) => {
            assert.equal(owner, "owner");
            assert.equal(topic, "operator-topic");
            return current;
        }
    );
    const handler = tools.get("set_whatsapp_chat_subscription").handler;
    const subscribe = async () =>
        JSON.parse((await handler({ action: "subscribe", containerId: "work" }, { authInfo: {} })).content[0].text);
    let result = await subscribe();
    assert.equal(result.status, "event_subscription_required");
    assert.equal(result.next_action.actor, "requesting_mcp_client");
    assert.equal(result.next_action.method, "events/subscribe");
    assert.deepEqual(result.next_action.params.arguments, {
        topic: "operator-topic",
        containerId: "work",
        chatId: "chat",
    });
    assert.equal(result.delivery_scope.transport, "authenticated_account_installation");
    assert.equal(result.delivery_scope.conversation_filter.containerId, "work");
    assert.equal(result.listening, false);
    assert.equal(result.event.arguments.topic, "operator-topic");
    assert.equal(result.connectionId, undefined);
    current = "new-dot";
    result = await subscribe();
    assert.equal(result.status, "event_subscription_required");
    assert.equal(result.listening, false);
    current = "old-dot";
    result = await subscribe();
    assert.equal(result.status, "event_subscription_required");
    assert.equal(result.listening, false);
});

test("read-only subscription uses the directory; missing event permission returns an A2F link, never JS", async () => {
    const tools = new Map();
    let events = true;
    const calls = [];
    const grants = [];
    registerLadybirdChatTools(
        { registerTool: (name, config, handler) => tools.set(name, { config, handler }) },
        () => "owner",
        {
            current: () => ({ mode: "read_only", documents: true, events }),
            request: (...args) => {
                grants.push(args);
                return { settings_url: "https://example.test/permissions/fixture" };
            },
        },
        async request => {
            calls.push(request);
            return request.action === "resolve_chat"
                ? { subscription: { id: request.chatId ?? "chat_" + "0".repeat(36), isSelf: false } }
                : { event: { name: "demo.message.created", arguments: { topic: "operator-topic" } } };
        }
    );
    const handler = tools.get("set_whatsapp_chat_subscription").handler;
    const ctx = { authInfo: {} };
    await handler({ action: "resolve", containerId: "personal", query: "Self" }, ctx);
    await handler({ action: "subscribe", containerId: "personal", chatId: "chat_" + "0".repeat(36) }, ctx);
    assert.equal(calls.filter(call => call.action === "subscribe").length, 0);
    assert.equal(calls[0].action, "resolve_chat");
    assert.equal(calls[0].query, "Self");
    assert.equal(grants.length, 0);
    events = false;
    const reply = await handler(
        { action: "subscribe", containerId: "personal", chatId: "chat_" + "0".repeat(36) },
        ctx
    );
    const result = JSON.parse(reply.content[0].text);
    assert.equal(result.status, "permission_required");
    assert.match(result.settings_url, /^https:/);
    assert.deepEqual(grants[0][3], {
        events: true,
        continuation: {
            action: "subscribe",
            containerId: "personal",
            chatId: "chat_" + "0".repeat(36),
            tool: "set_whatsapp_chat_subscription",
            self: false,
        },
    });
    assert.equal(calls.at(-1).action, "delivery_info");
    assert.equal(calls.filter(call => call.action === "subscribe").length, 0);
    const missingProfile = await handler({ action: "subscribe" }, ctx);
    assert.equal(missingProfile.isError, true);
    assert.equal(calls.filter(call => call.action === "subscribe").length, 0);
});

test("read-only catalogue refresh does not require permission to observe message events", async () => {
    const source = readFileSync(new URL("../dot-forwarder.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const start = source.indexOf("async function observe(profile, tabs)");
    const end = source.indexOf("\n}\n", start) + 2;
    let refreshed = 0,
        stopped = 0;
    const profile = { containerId: "fixture", tabId: 7, directory: { ready: false, watches: () => [] } };
    await runInNewContext("(" + source.slice(start, end) + ")(profile,tabs)", {
        profile,
        tabs: [{ id: 7, container_id: "fixture", url: "https://web.whatsapp.com/" }],
        readingAllowed: () => true,
        resolveTab: async () => 7,
        extract: value => value,
        tool: async (name, args) => {
            assert.equal(name, "eval_js");
            assert.equal(args.tab_id, 7);
            return { ready: true };
        },
        socketEnabled: true,
        refreshDirectory: async () => {
            refreshed++;
        },
        eventPermission: () => false,
        reconcileProfileSubscriptions: () => true,
        stopPageMonitoring: async () => {
            stopped++;
        },
        invalidate: () => assert.fail("The readable directory must remain available"),
    });
    assert.equal(refreshed, 1);
    assert.equal(stopped, 1);
    assert.equal(profile.monitoringDisabled, true);
});
