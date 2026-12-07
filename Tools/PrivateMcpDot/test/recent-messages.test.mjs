import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createChatDirectory, createChatDirectoryServer } from "../dot-whatsapp-directory.mjs";
import { registerLadybirdChatTools } from "../dot-whatsapp-tools.ts";
import { whatsappProfiles } from "../dot-whatsapp-profiles.mjs";

test("Dot advertises recent messages only when enabled and a call still requires OAuth", async t => {
    const tools = new Map();
    const mcp = {
        registerTool(name, config, handler) {
            tools.set(name, { config, handler });
        },
    };
    const previous = process.env.LADYBIRD_DOT_READ_MESSAGES;
    t.after(() => {
        if (previous === undefined) delete process.env.LADYBIRD_DOT_READ_MESSAGES;
        else process.env.LADYBIRD_DOT_READ_MESSAGES = previous;
    });
    delete process.env.LADYBIRD_DOT_READ_MESSAGES;
    registerLadybirdChatTools(mcp, () => undefined);
    assert.equal(tools.has("read_whatsapp_messages"), false);
    process.env.LADYBIRD_DOT_READ_MESSAGES = "1";
    registerLadybirdChatTools(mcp, () => undefined);
    const reader = tools.get("read_whatsapp_messages");
    assert.equal(reader.config.annotations.readOnlyHint, false);
    const reply = await reader.handler({ chatId: "chat_" + "0".repeat(36) }, {});
    assert.equal(reply.isError, true);
});

test("the chat socket scopes reads to the authorized owner and exact chat", async t => {
    const temporary = mkdtempSync(join(tmpdir(), "ladybird-recent-"));
    const socketPath =
        process.platform === "win32" ? "\\\\.\\pipe\\ladybird-recent-" + randomUUID() : join(temporary, "wa.sock");
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE events (watch_id TEXT, payload BLOB)");
    db.exec(
        "CREATE TABLE chat_subscriptions (" +
            "id TEXT PRIMARY KEY, remote TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, since INTEGER NOT NULL)"
    );
    const read = t.mock.fn((chat, limit) => ({ chat: chat.name, limit }));
    const key = Buffer.alloc(32, 1);
    const legacyKey = createHmac("sha256", key).update("ladybird-whatsapp-directory-v1").digest();
    const legacyId = "chat_" + createHmac("sha256", legacyKey).update("42@lid").digest("hex").slice(0, 36);
    db.prepare("INSERT INTO chat_subscriptions VALUES (?, ?, ?, ?, ?)").run(legacyId, "42@lid", "Fixture", "direct", 1);
    const archive = t.mock.fn(request => ({ selected: request.containerId }));
    const pdf = t.mock.fn((chat, filename, approvalId, mode) => ({ profile: chat.containerId, filename, mode }));
    const directory = createChatDirectory(db, key, "owner", null, pdf, archive, read);
    const otherProfile = createChatDirectory(db, key, "owner", null, pdf, archive, read, "work");
    const nativeCall = t.mock.fn((method, args) => {
        if (method === "list_containers") return { containers: [{ id: "personal" }, { id: "work" }, { id: "other" }] };
        return { method, args };
    });
    const server = createChatDirectoryServer(
        new Map([
            ["personal", directory],
            ["work", otherProfile],
        ]),
        "owner",
        nativeCall
    );
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (options, callback) {
        return listen.call(this, options.fd === 3 ? { path: socketPath } : options, callback);
    });
    t.after(async () => {
        await server.close();
        db.close();
        rmSync(temporary, { recursive: true, force: true });
    });
    const ask = (action, args = {}) =>
        new Promise((resolve, reject) => {
            const socket = createConnection(socketPath);
            socket.setEncoding("utf8");
            socket.on("error", reject);
            socket.on("connect", () =>
                socket.write(JSON.stringify({ owner: "owner", containerId: "personal", action, ...args }) + "\n")
            );
            let reply = "";
            socket.on("data", data => (reply += data));
            socket.on("end", () => resolve(JSON.parse(reply)));
        });

    directory.update([{ remote: "42@lid", name: "Fixture" }]);
    otherProfile.update([{ remote: "42@lid", name: "Fixture" }]);
    await server.start();
    assert.deepEqual(await ask("profiles"), {
        profiles: [
            { containerId: "personal", ready: true },
            { containerId: "work", ready: true },
        ],
    });
    assert.ok((await ask("profiles", { owner: "other" })).error);
    assert.ok((await ask("list", { containerId: "missing" })).error);
    assert.ok((await ask("list", { containerId: undefined })).error);
    assert.deepEqual(await ask("list_containers"), { containers: [{ id: "personal" }, { id: "work" }] });
    const url = "https://example.test/";
    assert.ok((await ask("list_tabs", { owner: "other" })).error);
    assert.ok((await ask("open_tab", { containerId: "other", url })).error);
    assert.ok((await ask("eval_js", { containerId: "work", script: "ignored" })).error);
    assert.equal(nativeCall.mock.callCount(), 1);
    assert.deepEqual(await ask("list_tabs", { containerId: "work" }), {
        method: "list_tabs",
        args: { container_id: "work" },
    });
    assert.deepEqual(await ask("open_tab", { url, activate: false }), {
        method: "open_tab",
        args: { container_id: "personal", url, activate: false },
    });
    const {
        chats: [chat],
    } = await ask("list");
    assert.equal(chat.id, legacyId);
    assert.deepEqual(await ask("read_pdf", { chatId: chat.id, filename: "fixture.pdf", mode: "visual" }), {
        profile: "personal",
        filename: "fixture.pdf",
        mode: "visual",
    });
    assert.ok((await ask("read_pdf", { chatId: chat.id, filename: "fixture.pdf", mode: "invalid" })).error);
    assert.equal(pdf.mock.callCount(), 1);
    assert.equal(chat.subscribed, true);
    assert.equal(otherProfile.watches().length, 0);
    await ask("unsubscribe", { chatId: chat.id });
    assert.ok((await ask("read_messages", { owner: "other", chatId: chat.id })).error);
    assert.ok((await ask("read_messages", { chatId: "unknown" })).error);
    assert.ok((await ask("read_messages", { chatId: chat.id, limit: 11 })).error);
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(await ask("read_messages", { chatId: chat.id }), { chat: "Fixture", limit: 5 });
    assert.equal(read.mock.calls[0].arguments[0].remote, "42@lid");
    directory.update([
        { remote: "42@lid", name: "Fixture" },
        { remote: "43@lid", name: "Fixture" },
    ]);
    assert.ok((await ask("read_messages", { chatId: chat.id })).error);
    assert.equal(read.mock.callCount(), 1);

    otherProfile.markNew("42@lid", 1730000000);
    const {
        chats: [workChat],
    } = await ask("list", { containerId: "work" });
    assert.notEqual(workChat.id, chat.id);
    assert.equal((await ask("resolve_chat", { containerId: "work", remoteId: "42@lid" })).subscription.id, workChat.id);
    assert.equal((await ask("resolve_chat", { remoteId: "42@lid" })).subscription.id, chat.id);

    assert.equal(workChat.state, "new");
    assert.equal((await ask("list")).chats.find(item => item.id === chat.id).state, "existing");
    assert.ok((await ask("read_messages", { containerId: "work", chatId: chat.id })).error);
    assert.ok((await ask("read_messages", { chatId: workChat.id })).error);
    assert.deepEqual(await ask("read_messages", { containerId: "work", chatId: workChat.id }), {
        chat: "Fixture",
        limit: 5,
    });
    assert.equal(read.mock.calls[1].arguments[0].containerId, "work");
    assert.deepEqual(await ask("archive_list", { containerId: "work" }), { selected: "work" });
    assert.ok((await ask("archive_read", { containerId: "missing" })).error);

    otherProfile.applied(Number.MAX_SAFE_INTEGER);
    await ask("subscribe", { containerId: "work", chatId: workChat.id });
    await ask("unsubscribe", { chatId: workChat.id });
    assert.deepEqual(directory.watches(), []);
    assert.equal(otherProfile.watches()[0].id, workChat.id);
    assert.equal(otherProfile.watches()[0].remote, "42@lid");
    assert.equal((await ask("list", { containerId: "work", subscribedOnly: true })).total, 1);
    await ask("unsubscribe", { containerId: "work", chatId: workChat.id });
    assert.deepEqual(otherProfile.watches(), []);
});

test("automatic PDF permission is scoped and existing configuration retains Personal", () => {
    assert.deepEqual([...whatsappProfiles({ LADYBIRD_DOT_SELF_PDF_NOT_BEFORE: "123" })], [["personal", 123]]);
    assert.deepEqual(
        [
            ...whatsappProfiles({
                LADYBIRD_DOT_SELF_PDF_NOT_BEFORE: "123",
                LADYBIRD_DOT_WHATSAPP_PROFILES: JSON.stringify({ personal: 123, work: 0, "my-profile": 456 }),
            }),
        ],
        [
            ["personal", 123],
            ["work", 0],
            ["my-profile", 456],
        ]
    );
    assert.throws(() => whatsappProfiles({ LADYBIRD_DOT_WHATSAPP_PROFILES: '{"work":"123"}' }));
    assert.throws(() => whatsappProfiles({ LADYBIRD_DOT_WHATSAPP_PROFILES: '{"/work":123}' }));
});
