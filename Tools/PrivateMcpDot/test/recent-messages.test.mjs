import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createChatDirectory } from "../dot-whatsapp-directory.mjs";
import { registerLadybirdChatTools } from "../dot-whatsapp-tools.ts";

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
    const read = t.mock.fn((chat, limit) => ({ chat: chat.name, limit }));
    const directory = createChatDirectory(db, Buffer.alloc(32, 1), "owner", null, null, null, read);
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (options, callback) {
        return listen.call(this, options.fd === 3 ? { path: socketPath } : options, callback);
    });
    t.after(async () => {
        await directory.close();
        db.close();
        rmSync(temporary, { recursive: true, force: true });
    });
    const ask = (action, args = {}) =>
        new Promise((resolve, reject) => {
            const socket = createConnection(socketPath);
            socket.setEncoding("utf8");
            socket.on("error", reject);
            socket.on("connect", () => socket.write(JSON.stringify({ owner: "owner", action, ...args }) + "\n"));
            let reply = "";
            socket.on("data", data => (reply += data));
            socket.on("end", () => resolve(JSON.parse(reply)));
        });

    directory.update([{ remote: "42@lid", name: "Fixture" }]);
    await directory.start();
    const {
        chats: [chat],
    } = await ask("list");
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
});
