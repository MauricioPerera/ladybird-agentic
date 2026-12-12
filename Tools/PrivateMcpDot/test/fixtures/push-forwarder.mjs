import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceTextModule, SyntheticModule, createContext, runInContext } from "node:vm";
import { createChatDirectory } from "../../dot-whatsapp-directory.mjs";
import { profileEventParts, profilePattern } from "../../dot-whatsapp-profiles.mjs";

const root = await mkdtemp(join(tmpdir(), "ladybird-push-contract-"));
await mkdir(join(root, "state"));
await writeFile(join(root, "ladybird-native-service"), "fixture-service-token");
const owner = "fixture-owner";
await writeFile(
    join(root, "subscription.json"),
    JSON.stringify({
        owner,
        topic: "fixture-topic",
        notBefore: Math.floor(Date.now() / 1000) - 1,
        subscription: {
            id: "a".repeat(64),
            generation: "b".repeat(32),
            expires: Date.now() + 60_000,
            startedAt: Date.now() - 1000,
        },
    })
);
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
let clockOffset = 0;
let failDelivery = false;
const attempts = [];
class FixtureDate extends Date {
    static now() {
        return Date.now() + clockOffset;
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
    env: {
        STATE_DIRECTORY: join(root, "state"),
        RUNTIME_DIRECTORY: root,
        LISTEN_PID: "1234",
        LISTEN_FDS: "1",
        CREDENTIALS_DIRECTORY: root,
        LADYBIRD_PUBLIC_ORIGIN: "https://browser.customer.example",
    },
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
            return { ...subscription, scopes: [...scopes], legacyBroad: false, nextChange: subscription.expires };
        },
        async deliverEvent(_owner, _subscription, event) {
            attempts.push(event.eventId);
            if (failDelivery) {
                failDelivery = false;
                receipt();
                return 503;
            }
            deliveries.push(event);
            receipt();
            return 200;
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
                            startedAt: Date.now() - 1000,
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
    await new Promise(setImmediate);
    const idleReads = calls.length;
    for (let i = 0; i < 3; i++) await new Promise(setImmediate);
    assert.equal(calls.length, idleReads, "An idle browser must not be queried periodically");
    assert.equal(timers.size, 1, "Only the known subscription expiry is scheduled while idle");
    const message = (remote, id) => ({
        id: { _serialized: id, remote, fromMe: false },
        type: "chat",
        body: "synthetic push text",
        t: Math.ceil(Date.now() / 1000),
    });
    const incoming = message("42@lid", "fixture-message");
    realms.get(1).Msg.emit("add", incoming);
    await received;
    realms.get(1).Msg.emit("add", incoming);
    realms.get(2).Msg.emit("add", message("43@lid", "unselected-work-message"));
    invalidate("ladybird://console/tab/1");
    for (let i = 0; i < 4; i++) await new Promise(setImmediate);
    assert.equal(deliveries.length, 1);
    const envelope = JSON.parse(deliveries[0].data.text);
    assert.equal(envelope.containerId, "personal");
    assert.equal(envelope.texto, "synthetic push text");
    assert.equal(envelope.tipo, "subscribed_message");
    assert.equal(calls.filter(call => call.method === "tools/call" && call.params.name === "list_tabs").length, 1);
    await refreshConnection();
    const again = Promise.withResolvers();
    receipt = again.resolve;
    realms.get(1).Msg.emit("add", message("42@lid", "after-client-refresh"));
    await again.promise;
    assert.equal(deliveries.length, 2, "A refreshed client keeps its browser listeners without restarting or polling");
    assert.notEqual(deliveries[0].eventId, deliveries[1].eventId);
    assert.equal(calls.filter(call => call.method === "initialize").length, 1);
    const selfPdfKey = Symbol.for("ladybird.whatsapp.self-pdfs.v2");
    assert.ok(
        realms.get(1).realm[selfPdfKey]?.notBefore > 0,
        "A verified self-chat scope activates PDFs without a profile environment timestamp"
    );
    assert.equal(realms.get(2).realm[selfPdfKey], undefined);
    const workSelf = await directories
        .get("work")
        .request({ action: "resolve_chat", owner, containerId: "work", self: true });
    scopes.push({ containerId: "work", chatId: workSelf.subscription.id, self: true, startedAt: Date.now() - 1000 });
    await refreshConnection();
    assert.ok(
        realms.get(2).realm[selfPdfKey]?.notBefore > 0,
        "A discovered profile receives the same rules without restart or an env entry"
    );
    const failed = Promise.withResolvers();
    receipt = failed.resolve;
    failDelivery = true;
    realms.get(1).Msg.emit("add", message("42@lid", "retry-without-acquisition"));
    await failed.promise;
    for (let i = 0; i < 4; i++) await new Promise(setImmediate);
    const retry = [...timers].find(([, timer]) => timer.delay <= 5000);
    assert.ok(retry, "Only already queued work schedules a retry");
    const rpcCount = calls.length;
    const retried = Promise.withResolvers();
    receipt = retried.resolve;
    clockOffset = 6000;
    timers.delete(retry[0]);
    retry[1].callback();
    await retried.promise;
    for (let i = 0; i < 4; i++) await new Promise(setImmediate);
    assert.equal(calls.length, rpcCount, "A delivery retry must not acquire messages/PDFs or query native state");
    assert.equal(attempts.at(-1), attempts.at(-2), "Retry keeps the exact queued event identity");
    console.log("push-forwarder-contract: delivered once, idle without scans, no chat interaction");
} finally {
    fakeProcess.emit("SIGTERM");
    await completed?.catch(() => {});
    await rm(root, { recursive: true, force: true });
}
