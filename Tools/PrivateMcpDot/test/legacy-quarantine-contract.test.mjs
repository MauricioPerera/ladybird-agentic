import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test, { after, mock } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

let callback;
const dns = mock.module("node:dns/promises", {
    namedExports: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] },
});
const https = mock.module("node:https", {
    namedExports: {
        request(options, done) {
            assert.equal(options.hostname, "93.184.216.34");
            return httpRequest({ ...options, hostname: "127.0.0.1", port: callback.address().port }, done);
        },
    },
});
after(() => {
    dns.restore();
    https.restore();
});

const { createEventDelivery, createEventDeliveryApp } = await import("../event-delivery.ts");
const { initializeEventSubscriptions, registerMcpEvents, eventName } = await import("../mcp-events.ts");
const { eventMatchesScope } = await import("../event-routing.ts");
const { deliverEvent } = await import("../dot-event-delivery.mjs");
const { legacySubscriptionIdentity, installFrozenLegacyScopeBindings } = await import("../legacy-event-scopes.ts");
const { createChatDirectory } = await import("../dot-whatsapp-directory.mjs");
const { createQueueSuspension } = await import("../event-queue-suspension.mjs");

const owner = "fixture-owner",
    topic = "fixture-topic",
    oldUrl = "https://fixture.customer.example/old";
const oldId = legacySubscriptionIdentity(owner, oldUrl, eventName, topic),
    oldGen = "a".repeat(32);
const chat = "chat_" + "1".repeat(36),
    otherChat = "chat_" + "2".repeat(36);
const signingKey = () => "whsec_" + randomBytes(32).toString("base64");
const suspended = { status: 423, reason: "legacy_scope_unproven", suspended: true };
const event = (id = "fixture-event", chatId = chat) => ({
    eventId: id,
    name: eventName,
    timestamp: new Date().toISOString(),
    cursor: null,
    data: {
        topic,
        text: JSON.stringify({
            source: "whatsapp",
            tipo: "subscribed_message",
            containerId: "qa",
            chat_id: chatId,
            texto: "synthetic",
        }),
    },
});

async function fixture(t, { legacy = true, status = 204 } = {}) {
    const db = new DatabaseSync(":memory:");
    initializeEventSubscriptions(db);
    function seedLegacy() {
        db.prepare("INSERT INTO demo_subscriptions VALUES(?,?,?,?,?,?)").run(
            oldId,
            owner,
            topic,
            oldUrl,
            signingKey(),
            Date.now() + 60000
        );
        db.prepare("INSERT INTO demo_subscription_starts VALUES(?,?)").run(oldId, Date.now() - 10000);
        db.prepare("INSERT INTO demo_subscription_grants VALUES(?,?)").run(oldId, oldGen);
        // No scope row represents the actual old format, not a modern grant.
    }
    if (legacy) seedLegacy();
    const previous = process.env.LADYBIRD_PERMISSIONS_FILE;
    delete process.env.LADYBIRD_PERMISSIONS_FILE;
    const received = [];
    callback = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const value = JSON.parse(Buffer.concat(chunks).toString());
        if (value.type === "verification") res.end(JSON.stringify({ challenge: value.challenge }));
        else {
            received.push({ path: req.url, value });
            res.writeHead(status).end();
        }
    });
    await new Promise(resolve => callback.listen(0, "127.0.0.1", resolve));
    const delivery = createEventDelivery(db);
    const handlers = new Map();
    registerMcpEvents(
        {
            server: {
                registerCapabilities() {},
                setRequestHandler(schema, fn) {
                    handlers.set(schema.shape.method.value, { schema, fn });
                },
            },
        },
        db,
        auth => auth.extra.accountId,
        delivery,
        async () => {},
        async () => ({ event: { arguments: { topic } } }),
        async () => {}
    );
    t.after(async () => {
        callback.closeAllConnections();
        await new Promise(resolve => callback.close(resolve));
        db.close();
        if (previous === undefined) delete process.env.LADYBIRD_PERMISSIONS_FILE;
        else process.env.LADYBIRD_PERMISSIONS_FILE = previous;
    });
    return {
        db,
        delivery,
        received,
        seedLegacy,
        async call(method, args, url = oldUrl, clientId = "client-a", account = owner) {
            const { schema, fn } = handlers.get(method);
            return fn(
                schema.parse({
                    method,
                    params: {
                        name: eventName,
                        arguments: args,
                        delivery: {
                            mode: "webhook",
                            url,
                            ...(method === "events/subscribe" ? { secret: signingKey() } : {}),
                        },
                    },
                }),
                { authInfo: { clientId, extra: { accountId: account } } }
            );
        },
        channel() {
            return delivery.connection(owner, topic);
        },
        publish(
            value = event(),
            target,
            queuedAt = this.channel().legacyQuarantined > 0 ? this.channel().legacyCutoffAt - 1 : Date.now()
        ) {
            const channel = target ?? this.channel();
            return delivery.deliver({
                owner,
                subscriptionId: channel.id,
                generation: channel.generation,
                event: value,
                queuedAt,
            });
        },
    };
}

test("unproven legacy has no active state, producer scope, file access or accepted delivery", async t => {
    const f = await fixture(t),
        channel = f.channel();
    assert.equal(channel.ready, false);
    assert.equal(channel.legacyBroad, false);
    assert.equal(channel.legacyQuarantined, 1);
    assert.equal(channel.status, "legacy_scope_unproven");
    assert.deepEqual(channel.scopes, []);
    assert.equal(f.delivery.isActive(oldId, owner, topic, oldGen), false);
    assert.equal(f.delivery.isActive(channel.id, owner, topic, channel.generation), false);
    assert.deepEqual(await f.publish(), suspended);
    assert.deepEqual(await f.publish(event(), { id: oldId, generation: oldGen }), suspended);
    assert.equal(f.received.length, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM mcp_event_delivery_receipts").get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM mcp_event_delivery_attempts").get().n, 0);
    assert.equal(eventMatchesScope({}, event().data.text), false);
});

test("post-cutover modern content is delivered once without a legacy suspension or legacy receipt", async t => {
    const f = await fixture(t);
    await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: chat },
        "https://fixture.customer.example/modern"
    );
    const queuedAt = Date.now(),
        cutoff = f.channel().legacyCutoffAt;
    assert.ok(Number.isSafeInteger(cutoff) && queuedAt >= cutoff);
    const value = event("new-post-cutover");
    assert.equal(await f.publish(value, undefined, queuedAt), 204);
    assert.equal(await f.publish(value, undefined, queuedAt), 204);
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].path, "/modern");
    assert.equal(
        f.db.prepare("SELECT count(*) n FROM mcp_event_delivery_receipts WHERE subscription_id=?").get(oldId).n,
        0
    );
});

test("a delayed WhatsApp occurrence timestamp does not turn newly queued modern work into legacy history", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const began = Date.now(),
        f = await fixture(t, { legacy: false });
    await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: chat },
        "https://fixture.customer.example/modern"
    );
    t.mock.timers.tick(10000);
    f.seedLegacy();
    const cutoff = f.channel().legacyCutoffAt;
    t.mock.timers.tick(1000);
    const value = { ...event("delayed-source-clock"), timestamp: new Date(began + 1000).toISOString() };
    assert.ok(Date.parse(value.timestamp) < cutoff);
    assert.equal(await f.publish(value, undefined, Date.now()), 204);
    assert.equal(f.received.length, 1);
});

test("new PNG/PDF envelopes without private queue timing ignore unknown legacy recipients", async t => {
    const f = await fixture(t);
    await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: chat },
        "https://fixture.customer.example/modern"
    );
    for (const mime of ["image/png", "application/pdf"]) {
        const channel = f.channel(),
            value = event("file-" + mime.split("/")[1]);
        value.data.text = JSON.stringify({
            source: "whatsapp",
            tipo: "whatsapp_attachment",
            containerId: "qa",
            chat_id: chat,
            mime,
            enlace: "https://fixture.customer.example/synthetic",
        });
        assert.equal(
            await f.delivery.deliver({
                owner,
                subscriptionId: channel.id,
                generation: channel.generation,
                event: value,
            }),
            204
        );
    }
    assert.equal(f.received.length, 2);
    assert.ok(f.received.every(item => item.path === "/modern"));
    assert.equal(f.delivery.isActive(oldId, owner, topic, oldGen), false);
    assert.deepEqual(
        await f.publish(event("explicit-direct-old"), { id: oldId, generation: oldGen }, Date.now()),
        suspended
    );
});

test("legacy cutover is immutable and a bounded retention deadline cannot restart or extend", async t => {
    const f = await fixture(t),
        initial = f.channel();
    assert.ok(Number.isSafeInteger(initial.legacyCutoffAt));
    assert.ok(initial.legacyRetainUntil <= initial.legacyCutoffAt + 30 * 60000);
    const before = f.db.prepare("SELECT * FROM mcp_legacy_cutovers WHERE owner=? AND topic=?").get(owner, topic);
    createEventDelivery(f.db);
    assert.deepEqual(
        f.db.prepare("SELECT * FROM mcp_legacy_cutovers WHERE owner=? AND topic=?").get(owner, topic),
        before
    );
    assert.throws(
        () => f.db.prepare("UPDATE mcp_legacy_cutovers SET quarantined_at=quarantined_at+1").run(),
        /immutable/
    );
});

test("Unix/named-pipe delivery preserves a structured suspension distinct from callback HTTP423", async t => {
    const f = await fixture(t),
        folder = await mkdtemp(join(tmpdir(), "lb-legacy-pipe-"));
    const pipe = process.platform === "win32" ? "\\\\.\\pipe\\lb-legacy-" + randomUUID() : join(folder, "broker.sock");
    const server = createServer(createEventDeliveryApp(f.delivery));
    await new Promise(resolve => server.listen(pipe, resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(folder, { recursive: true, force: true });
    });
    assert.deepEqual(await deliverEvent(owner, f.channel(), event(), pipe, f.channel().legacyCutoffAt - 1), suspended);
});

test("a modern matching client receives once while the unknown legacy recipient remains suspended", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await fixture(t, { legacy: false });
    const result = await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: chat },
        "https://fixture.customer.example/modern"
    );
    // This retained event was queued after the modern subscription began and
    // before legacy cutover. Distinct logical instants avoid a millisecond race.
    t.mock.timers.tick(10);
    f.seedLegacy();
    assert.notEqual(result.id, oldId);
    assert.deepEqual(await f.publish(), suspended);
    assert.deepEqual(await f.publish(), suspended);
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].path, "/modern");
    assert.equal(f.db.prepare("SELECT count(*) n FROM mcp_event_delivery_receipts").get().n, 1);
    assert.deepEqual(
        f.channel().scopes.map(x => x.chatId),
        [chat]
    );
});

test("a real callback HTTP423 stays numeric/transient and is not a migration suspension", async t => {
    const f = await fixture(t, { legacy: false, status: 423 });
    const result = await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: chat },
        "https://fixture.customer.example/modern"
    );
    const grant = f.db.prepare("SELECT generation FROM demo_subscription_grants WHERE id=?").get(result.id);
    assert.equal(await f.publish(event(), { id: result.id, generation: grant.generation }), 423);
    assert.equal(f.received.length, 1);
});

test("missing client bindings fail closed even if stray profile/chat fields are present", async t => {
    const f = await fixture(t);
    f.db.prepare("DELETE FROM mcp_subscription_scopes WHERE id=?").run(oldId);
    assert.equal(f.delivery.isActive(oldId, owner, topic, oldGen, { containerId: "qa", chat_id: chat }), false);
    assert.deepEqual(await f.publish(), suspended);
    assert.equal(eventMatchesScope({ container_id: "qa", chat_id: chat }, event().data.text), false);
});

test("a legitimately verified generic OAuth client literally called legacy is still a modern client", async t => {
    const f = await fixture(t, { legacy: false });
    const result = await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: chat },
        "https://fixture.customer.example/modern",
        "legacy"
    );
    assert.equal(f.channel().legacyQuarantined, 0);
    assert.equal(await f.publish(), 204);
    assert.equal(f.received.length, 1);
    assert.ok(result.id);
});

test("an original-format unsubscribe revokes only its exact v1 destination and current client's matching modern identity", async t => {
    const f = await fixture(t, { legacy: false });
    const a = await f.call("events/subscribe", { topic }, oldUrl, "client-a");
    const b = await f.call("events/subscribe", { topic }, oldUrl, "client-b");
    // Represents a partially upgraded database that already contained both
    // identities. The new implementation does not create this ambiguity.
    f.seedLegacy();
    const other = await f.call(
        "events/subscribe",
        { topic, containerId: "qa", chatId: otherChat },
        "https://fixture.customer.example/other",
        "client-a"
    );
    await f.call("events/unsubscribe", { topic }, oldUrl, "client-a");
    await f.call("events/unsubscribe", { topic }, oldUrl, "client-a");
    assert.equal(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(oldId), undefined);
    assert.equal(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(a.id), undefined);
    assert.ok(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(b.id));
    assert.ok(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(other.id));
});

test("a filtered unsubscribe never revokes the old logical channel; wrong owner/URL/topic never finds it", async t => {
    const f = await fixture(t),
        args = { topic, containerId: "qa", chatId: chat };
    const modern = await f.call("events/subscribe", args, oldUrl);
    const original = f.db.prepare("SELECT * FROM demo_subscriptions WHERE id=?").get(oldId);
    await f.call("events/unsubscribe", args, oldUrl);
    assert.ok(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(oldId));
    assert.equal(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(modern.id), undefined);
    await f.call("events/unsubscribe", { topic }, "https://fixture.customer.example/wrong");
    await f.call("events/unsubscribe", { topic: "other-topic" }, oldUrl);
    await f.call("events/unsubscribe", { topic }, oldUrl, "client-a", "other-owner");
    assert.deepEqual(f.db.prepare("SELECT * FROM demo_subscriptions WHERE id=?").get(oldId), original);
    await f.call("events/unsubscribe", { topic }, oldUrl);
    assert.equal(f.db.prepare("SELECT id FROM demo_subscriptions WHERE id=?").get(oldId), undefined);
});

test("modern subscribe does not adopt the legacy ID, secret, lifetime or scope", async t => {
    const f = await fixture(t);
    const old = f.db.prepare("SELECT * FROM demo_subscriptions WHERE id=?").get(oldId);
    const result = await f.call("events/subscribe", { topic, containerId: "qa", chatId: chat }, oldUrl);
    assert.notEqual(result.id, oldId);
    assert.deepEqual(f.db.prepare("SELECT * FROM demo_subscriptions WHERE id=?").get(oldId), old);
    assert.equal(f.channel().legacyQuarantined, 1);
});

test("binding migration is closed: a boolean/digest cannot establish historical authority", async t => {
    const f = await fixture(t);
    assert.throws(
        () =>
            installFrozenLegacyScopeBindings(f.db, {
                writersFrozen: true,
                digest: "0".repeat(64),
                bindings: [{ containerId: "qa", chatId: chat }],
            }),
        error => error.code === "legacy_migration_evidence_verifier_pending"
    );
    assert.equal(f.db.prepare("SELECT count(*) n FROM mcp_legacy_scope_bindings").get().n, 0);
    assert.equal(f.delivery.isActive(oldId, owner, topic, oldGen), false);
    for (const selected of [chat, otherChat])
        f.db
            .prepare("INSERT INTO mcp_legacy_scope_bindings VALUES(?,?,?,?,?,?,?)")
            .run(oldId, oldGen, "synthetic-inert-snapshot", "qa", selected, Date.now() - 1000, 0);
    assert.throws(
        () =>
            f.db
                .prepare("UPDATE mcp_legacy_scope_bindings SET chat_id=? WHERE chat_id=?")
                .run("chat_" + "3".repeat(36), chat),
        /immutable/
    );
    assert.throws(
        () => f.db.prepare("DELETE FROM mcp_legacy_scope_bindings WHERE subscription_id=?").run(oldId),
        /immutable/
    );
    assert.equal(
        f.delivery.isActive(oldId, owner, topic, oldGen),
        false,
        "Reserved bindings alone are not an evidence certificate"
    );
});

test("an original-format refresh fails explicitly instead of inventing a new active metadata subscription", async t => {
    const f = await fixture(t),
        before = f.db.prepare("SELECT * FROM demo_subscriptions").all();
    await assert.rejects(
        f.call("events/subscribe", { topic }, oldUrl),
        error => error.code === -32017 && error.data.reason === "legacy_scope_unproven"
    );
    assert.deepEqual(f.db.prepare("SELECT * FROM demo_subscriptions").all(), before);
    assert.equal(f.received.length, 0);
});

test("the real forwarder suspends a retained payload without a retry timer and only retries it after explicit control", async () => {
    const { stdout } = await promisify(execFile)(
        process.execPath,
        [
            "--experimental-vm-modules",
            fileURLToPath(new URL("./fixtures/legacy-suspended-forwarder.mjs", import.meta.url)),
        ],
        { timeout: 30000, env: { ...process.env, LADYBIRD_PERMISSIONS_FILE: "" } }
    );
    assert.match(
        stdout,
        /legacy-forwarder-contract: bounded pre-cutover, post-cutover drained, deadline-only expiry, no retarget/
    );
});

test("queue suspension retains exact rows, removes due timers, resists reconciliation purge and wakes only on control", () => {
    const db = new DatabaseSync(":memory:");
    try {
        db.exec(
            "CREATE TABLE events(id TEXT PRIMARY KEY,payload BLOB,due INTEGER,attempts INTEGER,watch_id TEXT,generation TEXT)"
        );
        const bytes = Buffer.from("encrypted synthetic payload");
        const directory = createChatDirectory(
            db,
            Buffer.alloc(32),
            owner,
            () => {},
            () => {},
            () => {},
            () => {},
            "qa"
        );
        directory.update([{ remote: "42@lid", name: "Synthetic self", isSelf: true }]);
        const self = directory.selfChat();
        directory.reconcile([{ chatId: self.id, startedAt: Date.now() - 1000 }], false);
        db.prepare(
            "INSERT INTO events(id,payload,due,attempts,watch_id,generation,enqueued_at) VALUES(?,?,?,?,?,?,?)"
        ).run("held", bytes, 10, 3, self.id, oldGen, 10);
        const queue = createQueueSuspension(db, () => 20);
        queue.holdPreCutover(oldGen, 30, 100, 20);
        queue.suspendEvent("held", 20);
        directory.reconcile([], false);
        let row = db.prepare("SELECT * FROM events WHERE id='held'").get();
        assert.ok(row.payload);
        assert.deepEqual(Buffer.from(row.payload), bytes);
        assert.equal(row.due, 10);
        assert.equal(row.attempts, 3);
        assert.equal(row.generation, oldGen);
        assert.equal(row.suspended_reason, "legacy_scope_unproven");
        assert.equal(queue.nextDue(oldGen), undefined);
        queue.resumeOnControl(oldGen);
        row = db.prepare("SELECT * FROM events WHERE id='held'").get();
        assert.equal(row.suspended_reason, null);
        assert.equal(queue.nextDue(oldGen), 10);
        assert.deepEqual(Buffer.from(row.payload), bytes);
    } finally {
        db.close();
    }
});
