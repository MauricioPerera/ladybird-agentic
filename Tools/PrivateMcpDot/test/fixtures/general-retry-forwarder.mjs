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
            expires: fixtureNow() + 365 * 86400_000,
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
            if (failDelivery === "connection-outage") throw new Error("synthetic lookup socket down");
            if (failDelivery === "no-target") return null;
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
            const durable = new DatabaseSync(join(root, "state", "delivery.sqlite"));
            try {
                assert.equal(
                    durable.prepare("SELECT attempts FROM events WHERE id=?").get(event.eventId).attempts,
                    attempts.length,
                    "reserve private attempt durably before awaiting broker"
                );
            } finally {
                durable.close();
            }
            receipt();
            if (failDelivery === "outage") throw new Error("synthetic private socket down");
            if (failDelivery === "transient") return 423;
            if (failDelivery === "permanent") return 410;
            if (failDelivery === "legacy") return { status: 423, reason: "legacy_scope_unproven", suspended: true };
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
const mode = process.argv[2] ?? "deadline";
const tick = async () => {
    for (let i = 0; i < 6; i++) await new Promise(setImmediate);
};
try {
    completed = main.evaluate();
    completed.catch(() => {});
    await bootstrapped;
    await tick();
    failDelivery = mode === "transient" ? "transient" : mode === "permanent" ? "permanent" : "outage";
    const next = Promise.withResolvers();
    receipt = next.resolve;
    realms.get(1).Msg.emit("add", {
        id: { _serialized: "normal-retry-message", remote: "42@lid", fromMe: false },
        type: "chat",
        body: "synthetic retry text",
        t: Math.ceil(fixtureNow() / 1000),
    });
    await next.promise;
    await tick();
    const inspect = new DatabaseSync(join(root, "state", "delivery.sqlite"));
    try {
        const get = () =>
            inspect
                .prepare("SELECT * FROM events WHERE payload IS NOT NULL OR id LIKE 'wa_%' ORDER BY rowid DESC LIMIT 1")
                .get();
        let row = get();
        assert.ok(row, "real forwarder must enqueue a synthetic event");
        const original = { id: row.id, generation: row.generation, enqueued_at: row.enqueued_at };
        if (mode === "deadline") {
            assert.equal(
                row.retention_deadline,
                row.enqueued_at + 30 * 60_000,
                "new queue work needs a finite deadline independent of broker"
            );
            const exact = [...timers].find(([, t]) => t.delay === row.retention_deadline - fixtureNow());
            assert.ok(exact, "known deadline must be armed without scanning");
            const nativeBefore = calls.length,
                attemptsBefore = attempts.length;
            clockOffset = row.retention_deadline - fixtureEpoch;
            timers.delete(exact[0]);
            exact[1].callback();
            await tick();
            row = get();
            assert.equal(row.payload, null);
            assert.equal(row.suspended_reason, "retry_retention_expired");
            assert.equal(row.id, original.id);
            assert.equal(row.generation, original.generation);
            assert.equal(calls.length, nativeBefore, "expiry must not query/acquire from browser");
            assert.equal(attempts.length, attemptsBefore, "expiry must not retry broker");
        } else if (mode === "no-target" || mode === "connection-outage") {
            failDelivery = mode;
            let rejected = false;
            try {
                await refreshConnection();
            } catch {
                rejected = true;
            }
            await tick();
            row = get();
            if (mode === "connection-outage") {
                assert.equal(rejected, true);
                assert.ok(row.payload, "a failed lookup is not proof of cancellation");
                assert.equal(row.retention_deadline, row.enqueued_at + 30 * 60_000);
            } else {
                assert.equal(rejected, false);
                assert.equal(row.payload, null, "successful no-target lookup must retire modern retry payload");
                assert.equal(row.suspended_reason, "delivery_destination_unavailable");
            }
        } else if (mode === "permanent") {
            assert.equal(row.payload, null, "permanent target loss must not be retried indefinitely");
            assert.equal(row.suspended_reason, "delivery_destination_unavailable");
            assert.equal(row.attempts, 1);
        } else {
            for (let i = 1; i < 6 && row.payload !== null; i++) {
                const pending = [...timers].find(([, t]) => t.delay === row.due - fixtureNow());
                assert.ok(pending, "transient work should use known retry timer");
                clockOffset = row.due - fixtureEpoch;
                timers.delete(pending[0]);
                pending[1].callback();
                await tick();
                row = get();
            }
            assert.equal(attempts.length, 5, "outer private delivery budget is five even with broker offline/HTTP423");
            assert.equal(row.attempts, 5);
            assert.equal(row.payload, null);
            assert.equal(row.suspended_reason, "retry_exhausted");
            assert.equal(row.id, original.id);
            assert.equal(row.generation, original.generation);
        }
        console.log("general-retention-contract: " + mode + " passed");
    } finally {
        inspect.close();
    }
} finally {
    fakeProcess.emit("SIGTERM");
    await completed?.catch(() => {});
    await rm(root, { recursive: true, force: true });
}
