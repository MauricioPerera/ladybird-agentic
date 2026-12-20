import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, mock } from "node:test";
import { Webhook } from "standardwebhooks";

// These are transport fixtures, not real callbacks: no DNS or HTTPS connection
// can leave this process. Production postSigned still performs its own URL/IP
// checks and constructs the signed HTTP request, then this adapter takes it to
// a local HTTP receiver so its exact bytes and headers can be inspected.
let receiver;
let dnsCalls = 0;
let dnsGate;
const dnsModule = mock.module("node:dns/promises", {
    namedExports: {
        async lookup() {
            dnsCalls++;
            if (dnsGate) await dnsGate.promise;
            return [{ address: "93.184.216.34", family: 4 }];
        },
    },
});
const httpsModule = mock.module("node:https", {
    namedExports: {
        request(options, callback) {
            assert.equal(options.hostname, "93.184.216.34");
            assert.ok(options.servername.endsWith(".customer.example"));
            assert.ok(receiver, "Only the local callback fixture may receive requests");
            return httpRequest({ ...options, hostname: "127.0.0.1", port: receiver.address().port }, callback);
        },
    },
});
after(() => {
    dnsModule.restore();
    httpsModule.restore();
});
const { createEventDelivery } = await import("../event-delivery.ts");
const { registerMcpEvents, postSigned, eventName } = await import("../mcp-events.ts");
const { ensureEventChannel } = await import("../event-routing.ts");
const owner = "fixture-owner",
    topic = "fixture-topic";
const chatId = "chat_" + "1".repeat(36);
const maxBytes = 262144,
    maxAttempts = 5,
    rotationMs = 300000;
const secret = () => "whsec_" + randomBytes(32).toString("base64");

async function fixture(t, handler = () => 204, path = ":memory:") {
    const arrivals = [],
        verifications = [];
    const previous = process.env.LADYBIRD_PERMISSIONS_FILE;
    delete process.env.LADYBIRD_PERMISSIONS_FILE;
    let db = new DatabaseSync(path);
    const state = { db, delivery: createEventDelivery(db) };
    receiver = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString("utf8");
        const value = JSON.parse(raw);
        const arrival = { raw, value, headers: req.headers, path: req.url };
        if (value.type === "verification") {
            verifications.push(arrival);
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ challenge: state.rejectVerification ? "wrong-challenge" : value.challenge }));
            return;
        }
        arrivals.push(arrival);
        const status = await handler(arrival, arrivals);
        if (status === "disconnect") req.socket.destroy();
        else res.writeHead(status).end();
    });
    await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        receiver.closeAllConnections();
        await new Promise(resolve => receiver.close(resolve));
        receiver = undefined;
        state.db.close();
        if (previous === undefined) delete process.env.LADYBIRD_PERMISSIONS_FILE;
        else process.env.LADYBIRD_PERMISSIONS_FILE = previous;
    });
    const handlers = new Map();
    const mcp = {
        server: {
            registerCapabilities() {},
            setRequestHandler(schema, callback) {
                handlers.set(schema.shape.method.value, { schema, callback });
            },
        },
    };
    registerMcpEvents(
        mcp,
        db,
        () => owner,
        state.delivery,
        undefined,
        async () => ({ event: { arguments: { topic } } }),
        async () => {}
    );
    return {
        state,
        arrivals,
        verifications,
        async subscribe(key, suffix = "a", args = { topic, containerId: "personal", chatId }) {
            const method = "events/subscribe";
            const { schema, callback } = handlers.get(method);
            return callback(
                schema.parse({
                    method,
                    params: {
                        name: eventName,
                        arguments: args,
                        delivery: {
                            mode: "webhook",
                            url: `https://client-${suffix}.customer.example/${suffix}`,
                            secret: key,
                        },
                    },
                }),
                { authInfo: { clientId: "client-" + suffix } }
            );
        },
        channel() {
            return state.db.prepare("SELECT * FROM mcp_event_channels WHERE owner=? AND topic=?").get(owner, topic);
        },
        async publish(event, subscription) {
            const target = subscription ?? this.channel();
            return state.delivery.deliver({ owner, subscriptionId: target.id, generation: target.generation, event });
        },
        reopen() {
            state.db.close();
            state.db = db = new DatabaseSync(path);
            state.delivery = createEventDelivery(db);
        },
    };
}

function event(id, text = "synthetic fixture") {
    return {
        eventId: id,
        name: eventName,
        timestamp: new Date().toISOString(),
        data: { topic, text: envelope(text) },
        cursor: null,
    };
}
function envelope(text) {
    return JSON.stringify({
        source: "whatsapp",
        containerId: "personal",
        chat_id: chatId,
        tipo: "subscribed_message",
        texto: text,
    });
}
function verify(arrival, key) {
    return new Webhook(key).verify(arrival.raw, {
        "webhook-id": arrival.headers["webhook-id"],
        "webhook-timestamp": arrival.headers["webhook-timestamp"],
        "webhook-signature": arrival.headers["webhook-signature"],
    });
}

test("413 is terminal for one destination/event while another destination can retry", async t => {
    let b = 0;
    const f = await fixture(t, arrival => (arrival.path === "/a" ? 413 : ++b === 1 ? 503 : 204));
    await f.subscribe(secret(), "a");
    await f.subscribe(secret(), "b");
    const value = event("terminal-413");
    assert.equal(await f.publish(value), 503);
    assert.equal(await f.publish(value), 204);
    assert.equal(await f.publish(value), 204);
    assert.equal(f.arrivals.filter(x => x.path === "/a").length, 1);
    assert.equal(f.arrivals.filter(x => x.path === "/b").length, 2);
    const rejected = f.state.db
        .prepare("SELECT * FROM mcp_event_delivery_attempts WHERE terminal_reason='callback_rejected'")
        .get();
    assert.equal(rejected.terminal_status, 413);
    assert.equal(
        f.state.db.prepare("SELECT count(*) n FROM mcp_event_delivery_receipts").get().n,
        1,
        "Terminal rejection is not a delivery receipt"
    );
    assert.equal(
        f.state.db.prepare("SELECT count(*) n FROM demo_subscriptions").get().n,
        2,
        "A large event must not cancel either client's subscription"
    );
    const a = f.state.db
        .prepare(
            "SELECT sub.id,grant.generation FROM demo_subscriptions sub JOIN demo_subscription_grants grant ON grant.id=sub.id WHERE sub.url LIKE '%/a'"
        )
        .get();
    assert.equal(await f.publish(value, a), 204);
    assert.equal(f.arrivals.length, 3);
    assert.equal(await f.publish(event("new-small-event")), 204);
    assert.equal(f.arrivals.filter(x => x.value.eventId === "new-small-event").length, 2);
});

test("five total transient attempts are durable, include disconnects and do not cancel the subscription", async t => {
    const folder = mkdtempSync(join(tmpdir(), "lb-protocol-"));
    const f = await fixture(
        t,
        (_arrival, arrivals) => (arrivals.length === 2 ? "disconnect" : 503),
        join(folder, "delivery.sqlite")
    );
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    await f.subscribe(secret());
    const value = event("bounded-transient");
    for (let i = 0; i < 3; i++) assert.equal(await f.publish(value), 503);
    f.reopen();
    assert.equal(await f.publish(value), 503);
    assert.equal(await f.publish(value), 204);
    for (let i = 0; i < 3; i++) assert.equal(await f.publish(value), 204);
    assert.equal(f.arrivals.length, maxAttempts);
    const terminal = f.state.db
        .prepare("SELECT * FROM mcp_event_delivery_attempts WHERE event_id=?")
        .get(value.eventId);
    assert.equal(terminal.attempts, maxAttempts);
    assert.equal(terminal.terminal_reason, "retry_exhausted");
    assert.equal(f.state.db.prepare("SELECT count(*) n FROM demo_subscriptions").get().n, 1);
    assert.equal(f.state.db.prepare("SELECT count(*) n FROM mcp_event_delivery_receipts").get().n, 0);
});

test("concurrent retry calls share one request and consume one durable attempt", async t => {
    const gate = Promise.withResolvers(),
        started = Promise.withResolvers();
    const f = await fixture(t, async () => {
        started.resolve();
        await gate.promise;
        return 503;
    });
    await f.subscribe(secret());
    const value = event("concurrent-budget");
    const first = f.publish(value);
    await started.promise;
    const second = f.publish(value);
    gate.resolve();
    assert.deepEqual(await Promise.all([first, second]), [503, 503]);
    assert.equal(f.arrivals.length, 1);
    assert.equal(f.state.db.prepare("SELECT attempts FROM mcp_event_delivery_attempts").get().attempts, 1);
});

test("the 256 KiB limit counts the complete serialized UTF-8 body, before DNS or connection", async t => {
    const f = await fixture(t);
    await f.subscribe(secret());
    const exact = event("exact-limit", "");
    const overhead = Buffer.byteLength(JSON.stringify(exact));
    let text = "🦊".repeat(Math.floor((maxBytes - overhead) / 4));
    exact.data.text = envelope(text);
    text += "x".repeat(maxBytes - Buffer.byteLength(JSON.stringify(exact)));
    exact.data.text = envelope(text);
    assert.equal(Buffer.byteLength(JSON.stringify(exact)), maxBytes);
    assert.equal(await f.publish(exact), 204);
    assert.equal(Buffer.byteLength(f.arrivals[0].raw), maxBytes);
    const oversized = { ...exact, eventId: "above-limit", data: { ...exact.data } };
    oversized.data.text = envelope(text + "x".repeat(maxBytes + 1 - Buffer.byteLength(JSON.stringify(oversized))));
    const before = dnsCalls;
    assert.equal(
        await f.publish(oversized),
        204,
        "Internal acknowledgement drains a terminal payload; it is not a webhook receipt"
    );
    assert.equal(await f.publish(oversized), 204);
    assert.equal(dnsCalls, before);
    assert.equal(f.arrivals.length, 1);
    assert.equal(f.state.db.prepare("SELECT count(*) n FROM mcp_event_delivery_receipts").get().n, 1);
    assert.equal(
        f.state.db
            .prepare("SELECT terminal_reason FROM mcp_event_delivery_attempts WHERE event_id=?")
            .get(oversized.eventId).terminal_reason,
        "payload_too_large"
    );
    await assert.rejects(
        postSigned(
            new URL("https://direct.customer.example/test"),
            { id: "fixture", secret: secret() },
            "too-big",
            "x".repeat(maxBytes + 1)
        ),
        RangeError
    );
    assert.equal(dnsCalls, before, "Direct transport also rejects size before DNS");
});

test("rotation preserves identity/grant/start and signs exact bytes with old and new keys for five minutes", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await fixture(t);
    const oldKey = secret(),
        newKey = secret();
    const initial = await f.subscribe(oldKey, "a", { topic, containerId: "personal", chatId });
    const identityBefore = f.state.db
        .prepare(
            "SELECT grant.generation,started.started_at FROM demo_subscription_grants grant JOIN demo_subscription_starts started ON grant.id=started.id WHERE grant.id=?"
        )
        .get(initial.id);
    t.mock.timers.tick(1000);
    const refreshed = await f.subscribe(newKey, "a", { chatId, containerId: "personal", topic });
    assert.equal(refreshed.id, initial.id);
    assert.deepEqual(
        f.state.db
            .prepare(
                "SELECT grant.generation,started.started_at FROM demo_subscription_grants grant JOIN demo_subscription_starts started ON grant.id=started.id WHERE grant.id=?"
            )
            .get(initial.id),
        identityBefore
    );
    const window = f.state.db.prepare("SELECT * FROM mcp_subscription_secret_rotation WHERE id=?").get(initial.id);
    assert.equal(window.valid_until - Date.now(), rotationMs);
    verify(f.verifications.at(-1), newKey);
    assert.throws(() => verify(f.verifications.at(-1), oldKey), "New challenges use only the proposed key");
    // Scoped payload, so this also checks the rotation patch retains filtering.
    const text = "rotación 🦊";
    assert.equal(await f.publish(event("dual-signature", text)), 204);
    let arrival = f.arrivals.at(-1);
    assert.equal(arrival.headers["webhook-signature"].split(" ").length, 2);
    assert.equal(verify(arrival, oldKey).data.text, envelope(text));
    assert.equal(verify(arrival, newKey).data.text, envelope(text));
    t.mock.timers.tick(rotationMs - 1);
    await f.subscribe(newKey, "a", { topic, containerId: "personal", chatId });
    assert.equal(
        f.state.db.prepare("SELECT valid_until FROM mcp_subscription_secret_rotation WHERE id=?").get(initial.id)
            .valid_until,
        window.valid_until,
        "Idempotent renewal cannot extend old-key authority"
    );
    t.mock.timers.tick(1);
    await f.publish(event("after-window", text));
    arrival = f.arrivals.at(-1);
    assert.equal(arrival.headers["webhook-signature"].split(" ").length, 1);
    verify(arrival, newKey);
    assert.throws(() => verify(arrival, oldKey));
});

test("an event held in DNS observes a completed key refresh before signing", async t => {
    const f = await fixture(t);
    const oldKey = secret(),
        newKey = secret();
    const sub = await f.subscribe(oldKey);
    dnsGate = Promise.withResolvers();
    const pending = f.publish(event("refresh-in-dns"));
    // postSigned has synchronously reached lookup before the first suspension.
    await Promise.resolve();
    const held = dnsGate;
    dnsGate = undefined;
    await f.subscribe(newKey);
    held.resolve();
    assert.equal(await pending, 204);
    verify(f.arrivals[0], oldKey);
    verify(f.arrivals[0], newKey);
    assert.equal(f.arrivals[0].headers["x-mcp-subscription-id"], sub.id);
});

test("a failed challenge cannot rotate keys and cancel removes the private rotation state", async t => {
    const f = await fixture(t);
    const first = secret(),
        replacement = secret();
    const sub = await f.subscribe(first);
    f.state.rejectVerification = true;
    await assert.rejects(f.subscribe(replacement), error => error.code === -32015);
    assert.equal(f.state.db.prepare("SELECT secret FROM demo_subscriptions WHERE id=?").get(sub.id).secret, first);
    assert.equal(f.state.db.prepare("SELECT count(*) n FROM mcp_subscription_secret_rotation").get().n, 0);
    f.state.rejectVerification = false;
    await f.subscribe(replacement);
    assert.equal(f.state.db.prepare("SELECT count(*) n FROM mcp_subscription_secret_rotation").get().n, 1);
    f.state.delivery.revoke(sub.id, owner);
    assert.equal(f.state.db.prepare("SELECT count(*) n FROM mcp_subscription_secret_rotation").get().n, 0);
    assert.equal(await f.publish(event("after-revoke")), undefined);
    assert.equal(f.arrivals.length, 0);
});

test("the rotation window and both signing keys survive closing and reopening SQLite", async t => {
    const folder = mkdtempSync(join(tmpdir(), "lb-key-rotation-"));
    const f = await fixture(t, () => 204, join(folder, "delivery.sqlite"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const previous = secret(),
        current = secret();
    const sub = await f.subscribe(previous);
    await f.subscribe(current);
    const before = f.state.db
        .prepare("SELECT valid_until FROM mcp_subscription_secret_rotation WHERE id=?")
        .get(sub.id);
    f.reopen();
    assert.deepEqual(
        f.state.db.prepare("SELECT valid_until FROM mcp_subscription_secret_rotation WHERE id=?").get(sub.id),
        before
    );
    assert.equal(await f.publish(event("after-key-store-reopen")), 204);
    verify(f.arrivals[0], previous);
    verify(f.arrivals[0], current);
});
