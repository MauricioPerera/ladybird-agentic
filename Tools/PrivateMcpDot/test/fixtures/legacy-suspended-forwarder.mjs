import { createCipheriv } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceTextModule, SyntheticModule, createContext, runInContext } from "node:vm";
import { createChatDirectory } from "../../dot-whatsapp-directory.mjs";
import { profileEventParts, profilePattern } from "../../dot-whatsapp-profiles.mjs";

// Virtual time advances only at the explicit contract transitions below.
// CPU contention must not silently expire fixtures or change timer identities.
const fixtureEpoch = Date.now();
let clockOffset = 0;
const fixtureNow = () => fixtureEpoch + clockOffset;

const root = await mkdtemp(join(tmpdir(), "ladybird-push-contract-"));
await mkdir(join(root, "state"));
const owner = "fixture-owner";
await writeFile(
    join(root, "subscription.json"),
    JSON.stringify({
        owner,
        topic: "fixture-topic",
        notBefore: Math.floor(fixtureNow() / 1000) - 1,
        subscription: {
            id: "a".repeat(64),
            generation: "b".repeat(32),
            expires: fixtureNow() + 60_000,
            startedAt: fixtureNow() - 1000,
        },
    })
);
const fixtureKey = Buffer.alloc(32, 17);
await writeFile(join(root, "state", "queue-key"), fixtureKey);
function encryptedFixture(id) {
    const nonce = Buffer.alloc(12, 8),
        cipher = createCipheriv("aes-256-gcm", fixtureKey, nonce);
    const event = {
        eventId: id,
        name: "demo.message.created",
        timestamp: new Date(fixtureNow() - 2000).toISOString(),
        cursor: null,
        data: {
            topic: "fixture-topic",
            text: JSON.stringify({
                source: "whatsapp",
                tipo: "subscribed_message",
                containerId: "personal",
                chat_id: "chat_" + "1".repeat(36),
                texto: "synthetic retry descriptor",
            }),
        },
    };
    return Buffer.concat([nonce, cipher.update(JSON.stringify(event), "utf8"), cipher.final(), cipher.getAuthTag()]);
}
const seedDb = new DatabaseSync(join(root, "state", "delivery.sqlite"));
seedDb.exec(
    "CREATE TABLE events(id TEXT PRIMARY KEY,received INTEGER,payload BLOB,due INTEGER,attempts INTEGER DEFAULT 0,watch_id TEXT,generation TEXT,enqueued_at INTEGER)"
);
for (const [id, queuedAt] of [
    ["unknown-before-cutover", null],
    ["known-before-cutover", fixtureNow() - 1000],
])
    seedDb
        .prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?,?)")
        .run(
            id,
            Math.floor(fixtureNow() / 1000),
            encryptedFixture(id),
            fixtureNow() - 1000,
            1,
            null,
            "b".repeat(32),
            queuedAt
        );
seedDb.close();
const legacyCutoffAt = fixtureNow(),
    legacyRetainUntil = legacyCutoffAt + 10000;
const deliveries = [];
const calls = [];
const timers = new Map();
const realms = new Map();
let stream;
let initialized;
const bootstrapped = new Promise(resolve => {
    initialized = resolve;
});
let receipt;
let refreshConnection;
const scopes = [];
const directories = new Map();
let failDelivery = false;
const attempts = [];
class FixtureDate extends Date {
    static now() {
        return fixtureNow();
    }
}
const received = new Promise(resolve => {
    receipt = resolve;
});
const encoder = new TextEncoder();
function invalidate(uri) {
    stream?.enqueue(
        encoder.encode(
            "data: " +
                JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } }) +
                "\n\n"
        )
    );
}
for (const [id, container, remote] of [
    [1, "personal", "42@lid"],
    [2, "work", "43@lid"],
]) {
    const Msg = new EventEmitter();
    Msg.getModelsArray = () => [];
    const Chat = new EventEmitter();
    Chat.getModelsArray = () => [{ id: remote, contact: { isMe: true, id: remote, name: "Fixture self" } }];
    const me = { getMaybeMePnUser: () => remote };
    const realm = createContext({
        console: { debug: () => invalidate(`ladybird://console/tab/${id}`) },
        location: { origin: "https://web.whatsapp.com" },
        window: {
            require(name) {
                if (name === "WAWebCollections") return { Msg, Chat };
                if (name === "WAWebUserPrefsMeUser") return me;
                throw new Error("Unexpected module " + name);
            },
        },
    });
    realms.set(id, { realm, Msg, remote, container });
}
const fakeProcess = new EventEmitter();
Object.assign(fakeProcess, {
    pid: 1234,
    env: { STATE_DIRECTORY: join(root, "state"), RUNTIME_DIRECTORY: root, LISTEN_PID: "1234", LISTEN_FDS: "1" },
});
const context = createContext({
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    console,
    Date: FixtureDate,
    process: fakeProcess,
    setTimeout(callback, delay) {
        const id = Symbol();
        timers.set(id, { callback, delay });
        return id;
    },
    clearTimeout(id) {
        timers.delete(id);
    },
    async fetch(url, options) {
        if (url === "http://127.0.0.1:7331/mcp") {
            const call = JSON.parse(options.body);
            assert.equal(call.params.name, "list_whatsapp_link_completions");
            return new Response(
                JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify({ completions: [] }) }] } })
            );
        }
        assert.equal(url, "http://127.0.0.1:7334/mcp");
        if (!options.method)
            return new Response(
                new ReadableStream({
                    start(controller) {
                        stream = controller;
                        options.signal.addEventListener("abort", () => controller.error(options.signal.reason), {
                            once: true,
                        });
                    },
                }),
                { headers: { "content-type": "text/event-stream" } }
            );
        const input = JSON.parse(options.body);
        calls.push(input);
        let result = {};
        if (input.method === "resources/list") result = { resources: [{ uri: "ladybird://tabs" }] };
        if (input.method === "resources/templates/list")
            result = { resourceTemplates: [{ uriTemplate: "ladybird://console/tab/{tab_id}" }] };
        if (input.method === "tools/call") {
            const { name, arguments: args } = input.params;
            let value;
            if (name === "list_tabs")
                value = {
                    tabs: [...realms].map(([id, page]) => ({
                        id,
                        container_id: page.container,
                        url: "https://web.whatsapp.com/",
                    })),
                };
            else if (name === "list_containers")
                value = { containers: [...realms.values()].map(page => ({ id: page.container })) };
            else if (name === "eval_js") {
                assert.ok(
                    calls.some(
                        call =>
                            call.method === "resources/subscribe" &&
                            call.params.uri === `ladybird://console/tab/${args.tab_id}`
                    ),
                    "The native invalidation must be subscribed before reading/installing"
                );
                value = await runInContext("(async()=>{" + args.script + "})()", realms.get(args.tab_id).realm);
                if (args.tab_id === 1 && value?.message?.installed) initialized();
            } else assert.fail("No chat may be opened or modified: " + name);
            result = { content: [{ type: "text", text: JSON.stringify(value) }] };
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }), {
            headers: { "content-type": "application/json" },
        });
    },
});
const replacements = {
    "node:fs": {
        ...fs,
        readFileSync(path, ...args) {
            if (path === "/run/ladybird-private-mcp/token" || path === "/var/lib/ladybird-ui/mcp-gateway-token")
                return "fixture-token";
            return fs.readFileSync(path, ...args);
        },
        watch() {
            return Object.assign(new EventEmitter(), { close() {} });
        },
    },
    "./mcp-events.ts": { eventName: "demo.message.created" },
    "./dot-event-delivery.mjs": {
        async getEventConnection() {
            const subscription = JSON.parse(fs.readFileSync(join(root, "subscription.json"), "utf8")).subscription;
            return {
                ...subscription,
                scopes: [...scopes],
                legacyBroad: false,
                legacyQuarantined: 1,
                legacyCutoffAt,
                legacyRetainUntil,
                ready: scopes.length > 0,
                status: scopes.length ? "ready" : "legacy_scope_unproven",
                nextChange: subscription.expires,
            };
        },
        async deliverEvent(_owner, _subscription, event, _socket, queuedAt) {
            attempts.push(event.eventId);
            receipt();
            if (queuedAt < legacyCutoffAt) return { status: 423, reason: "legacy_scope_unproven", suspended: true };
            deliveries.push(event);
            return 204;
        },
    },
    "./dot-whatsapp-profiles.mjs": {
        profileEventParts,
        profilePattern,
        whatsappProfiles: () => new Map([["personal", 0]]),
    },
    "./dot-whatsapp-directory.mjs": {
        createChatDirectory(...args) {
            const directory = createChatDirectory(...args);
            const container = args[7];
            directories.set(container, directory);
            if (container === "personal") {
                directory.update([{ remote: "42@lid", name: "Fixture self", isSelf: true }]);
                void directory
                    .request({ action: "resolve_chat", owner, containerId: container, self: true })
                    .then(result =>
                        scopes.push({
                            containerId: container,
                            chatId: result.subscription.id,
                            self: false,
                            startedAt: fixtureNow() - 1000,
                        })
                    );
            }
            return directory;
        },
        createChatDirectoryServer(...args) {
            refreshConnection = args[5];
            return { start: async () => {}, close: async () => {} };
        },
    },
};
const sourceUrl = new URL("../../dot-forwarder.mjs", import.meta.url);
const main = new SourceTextModule(fs.readFileSync(sourceUrl, "utf8"), {
    context,
    identifier: sourceUrl.href,
    initializeImportMeta(meta) {
        meta.url = sourceUrl.href;
    },
});
await main.link(async specifier => {
    const namespace =
        replacements[specifier] ??
        (await import(specifier.startsWith(".") ? new URL(specifier, sourceUrl).href : specifier));
    return new SyntheticModule(
        Object.keys(namespace),
        function () {
            for (const [name, value] of Object.entries(namespace)) this.setExport(name, value);
        },
        { context }
    );
});
let completed;
try {
    completed = main.evaluate();
    completed.catch(() => {});
    await bootstrapped;
    await received;
    await new Promise(setImmediate);
    const inspect = new DatabaseSync(join(root, "state", "delivery.sqlite"));
    try {
        const oldRows = inspect
            .prepare("SELECT * FROM events WHERE id IN ('known-before-cutover','unknown-before-cutover') ORDER BY id")
            .all();
        assert.equal(oldRows.length, 2);
        for (const row of oldRows) {
            assert.ok(row.payload);
            assert.equal(row.retention_deadline, legacyRetainUntil);
            assert.equal(row.suspended_reason, "legacy_scope_unproven");
            assert.equal(row.attempts, 1, "structured suspension must not consume a delivery attempt");
        }
        assert.equal(
            attempts.filter(id => id === "unknown-before-cutover").length,
            0,
            "Unknown historical timing is not fabricated or sent to a new target"
        );
        const next = Promise.withResolvers();
        receipt = next.resolve;
        realms.get(1).Msg.emit("add", {
            id: { _serialized: "new-modern-message", remote: "42@lid", fromMe: false },
            type: "chat",
            body: "synthetic post-cutover text",
            t: Math.ceil(fixtureNow() / 1000),
        });
        await next.promise;
        await new Promise(setImmediate);
        assert.equal(deliveries.length, 1);
        const post = inspect.prepare("SELECT * FROM events WHERE id=?").get(deliveries[0].eventId);
        assert.equal(
            post.payload,
            null,
            "Modern post-cutover data is drained, not archived by the unknown legacy recipient"
        );
        assert.equal(post.scope_hold, 0);
        assert.equal(
            post.retention_deadline,
            Math.min(
                post.enqueued_at + 30 * 60_000,
                JSON.parse(fs.readFileSync(join(root, "subscription.json"), "utf8")).subscription.expires
            )
        );
        assert.ok(post.enqueued_at >= legacyCutoffAt);
        const nativeBefore = calls.length,
            attemptsBefore = attempts.length;
        clockOffset = 5000;
        await new Promise(setImmediate);
        assert.equal(calls.length, nativeBefore);
        assert.equal(attempts.length, attemptsBefore);
        scopes.length = 0;
        await refreshConnection();
        await new Promise(setImmediate);
        const changed = JSON.parse(fs.readFileSync(join(root, "subscription.json"), "utf8"));
        changed.subscription.id = "c".repeat(64);
        changed.subscription.generation = "d".repeat(32);
        await writeFile(join(root, "subscription.json"), JSON.stringify(changed));
        await refreshConnection();
        await new Promise(setImmediate);
        for (const original of oldRows) {
            const row = inspect.prepare("SELECT * FROM events WHERE id=?").get(original.id);
            assert.deepEqual(row.payload, original.payload);
            assert.equal(row.generation, original.generation);
            assert.equal(
                row.retention_deadline,
                legacyRetainUntil,
                "Control, retry and generation changes cannot extend retention"
            );
        }
        const expiry = [...timers].find(([, timer]) => timer.delay <= 15000);
        assert.ok(expiry, "Only the known short retention deadline schedules expiry");
        const nativeAtExpiry = calls.length,
            attemptsAtExpiry = attempts.length;
        clockOffset = legacyRetainUntil - fixtureEpoch;
        timers.delete(expiry[0]);
        expiry[1].callback();
        await new Promise(setImmediate);
        for (const original of oldRows) {
            const row = inspect.prepare("SELECT * FROM events WHERE id=?").get(original.id);
            assert.equal(row.payload, null);
            assert.equal(row.id, original.id);
            assert.equal(row.suspended_reason, "legacy_scope_unproven");
            assert.ok(row.retention_expired_at >= legacyRetainUntil);
        }
        assert.equal(calls.length, nativeAtExpiry, "Deadline expiry must not acquire or scan native state");
        assert.equal(attempts.length, attemptsAtExpiry, "Expiry is not a callback retry");
        assert.equal(deliveries.length, 1);
        console.log(
            "legacy-forwarder-contract: bounded pre-cutover, post-cutover drained, deadline-only expiry, no retarget"
        );
    } finally {
        inspect.close();
    }
} finally {
    fakeProcess.emit("SIGTERM");
    await completed?.catch(() => {});
    await rm(root, { recursive: true, force: true });
}
