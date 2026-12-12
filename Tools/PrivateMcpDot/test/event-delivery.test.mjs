import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { deliverEvent, deliverSelfPdf, getEventConnection } from "../dot-event-delivery.mjs";
import { createSelfPdfForwarder } from "../dot-self-pdf-forwarder.mjs";
import { createPdfEvents } from "../dot-pdf-event.ts";
import { createEventDelivery, createEventDeliveryApp } from "../event-delivery.ts";
import { eventCallback, postSigned, eventName, initializeEventSubscriptions } from "../mcp-events.ts";
import { createConnector } from "../server.ts";

const sha = value => createHash("sha256").update(value).digest();

test("PDF metadata is scoped to the active chat and a unique stable document", () => {
    const source = readFileSync(new URL("../whatsapp-pdf-identity.js", import.meta.url), "utf8");
    const fixture = {
        id: { _serialized: "false_42@lid_fixture", remote: { _serialized: "42@lid" } },
        type: "document",
        filename: "fixture.pdf",
        filehash: sha("synthetic PDF").toString("base64"),
    };
    const read = (messages, chatId = { _serialized: "42@lid" }, chatMessages = [fixture]) =>
        runInNewContext("(" + source + ")(Chat, Msg, filename)", {
            Chat: { getActive: () => ({ id: chatId, msgs: { getModelsArray: () => chatMessages } }) },
            Msg: { getModelsArray: () => messages },
            filename: fixture.filename,
        });
    assert.equal(read([fixture]).messageId, fixture.id._serialized);
    assert.equal(read([fixture]).hash, fixture.filehash);
    assert.equal(
        read([{ ...fixture, id: { _serialized: "other", remote: "48@lid" } }]).messageId,
        fixture.id._serialized
    );
    assert.equal(read([{ ...fixture, id: { _serialized: "second", remote: "42@lid" } }]), null);
    assert.equal(read([{ ...fixture, filehash: null }]), null);
    const alternate = { ...fixture, id: { $1: fixture.id._serialized, remote: { $1: "42@lid" } } };
    assert.equal(read([fixture], { $1: "42@lid" }, [alternate]).messageId, fixture.id._serialized);
    assert.equal(read([{ ...alternate, id: { ...alternate.id, _serialized: "another" } }]), null);
    assert.equal(
        read([{ ...alternate, id: { ...alternate.id, remote: { $1: "42@lid", _serialized: "48@lid" } } }]),
        null
    );
});

test("upgrading preserves the old grant and start while quarantining an unproven subscription", () => {
    const db = new DatabaseSync(":memory:");
    try {
        db.exec(`CREATE TABLE demo_subscriptions (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL,
            url TEXT NOT NULL, secret TEXT NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE TABLE demo_subscription_starts (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL)`);
        const id = "a".repeat(64);
        const target = "https://connectors.api.openai.com/fixture";
        db.prepare("INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)").run(
            id,
            "demo-user",
            "fixture",
            target,
            "fixture-secret",
            Date.now() + 60_000
        );
        db.prepare("INSERT INTO demo_subscription_starts VALUES (?, ?)").run(id, 1000);

        const delivery = createEventDelivery(db);
        const grant = db.prepare("SELECT generation FROM demo_subscription_grants WHERE id = ?").get(id).generation;
        assert.match(grant, /^[a-f0-9]{32}$/);
        assert.equal(delivery.isActive(id, "demo-user", "fixture", grant), false);
        const connection = delivery.connection("demo-user", "fixture");
        assert.equal(connection.ready, false);
        assert.equal(connection.status, "legacy_scope_unproven");
        assert.equal(connection.legacyQuarantined, 1);
        assert.deepEqual(connection.scopes, []);
        assert.equal(db.prepare("SELECT count(*) n FROM demo_subscriptions").get().n, 1);
        initializeEventSubscriptions(db);
        assert.equal(
            db.prepare("SELECT generation FROM demo_subscription_grants WHERE id = ?").get(id).generation,
            grant
        );
        assert.equal(
            db.prepare("SELECT started_at FROM demo_subscription_starts WHERE id = ?").get(id).started_at,
            1000
        );
    } finally {
        db.close();
    }
});

async function listen(server, ...args) {
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(...args, resolve);
    });
    return server;
}

test("a new self PDF is readable at the configured origin in its first and only event", async () => {
    const work = mkdtempSync(join(tmpdir(), "lb-pdf-event-"));
    const socket = process.platform === "win32" ? "\\\\.\\pipe\\ladybird-" + randomUUID() : join(work, "broker.sock");
    const db = new DatabaseSync(":memory:");
    const jobs = new DatabaseSync(":memory:");
    const origin = new URL("https://ana-pdf.example.test");
    const owner = "operator-ana";
    const topic = "ana-whatsapp";
    const target = "https://events.customer.example/test-self-pdf";
    const chatIds = { personal: "chat_" + "1".repeat(36), work: "chat_" + "2".repeat(36) };
    const subscriptionIds = Object.fromEntries(
        Object.entries(chatIds).map(([containerId, chatId]) => [
            containerId,
            sha(
                JSON.stringify([owner, "fixture-client", target, eventName, { topic, containerId, chatId, self: true }])
            ).toString("hex"),
        ])
    );
    const subscriptionId = subscriptionIds.personal;
    const generation = randomBytes(16).toString("hex");
    const key = randomBytes(32).toString("base64url");
    const pdf = Buffer.from("%PDF-1.4\n% Synthetic fixture\n");
    const startedAt = Date.now() - 10_000;
    const now = Math.floor(Date.now() / 1000);
    const arrivals = [];
    const servers = [];
    let local;
    const delivery = createEventDelivery(db, async (_url, _subscription, id, body) => {
        const event = JSON.parse(body);
        const attachment = JSON.parse(event.data.text);
        const link = new URL(attachment.enlace);
        assert.equal(id, event.eventId);
        assert.equal(link.origin, origin.origin);
        assert.equal(event.data.topic, topic);
        assert.equal(attachment.nombre, "nuevo.pdf");
        assert.equal(attachment.tipo, "whatsapp_attachment");
        assert.equal(attachment.chat_id, chatIds[attachment.containerId]);
        const response = await fetch(local + link.pathname);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("cache-control"), /no-store/);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
        assert.ok(["personal", "work"].includes(attachment.containerId));
        arrivals.push({ path: link.pathname, profile: attachment.containerId, id });
        return { status: 204, body: "" };
    });
    const links = createPdfEvents(
        origin,
        join(work, "spool"),
        key,
        delivery,
        new Map([
            ["personal", now - 50],
            ["work", now - 50],
            ["banking", 0],
        ])
    );
    const self = "123456@lid";
    const makePdf = (name, remote = self, timestamp = now) => ({
        id: { $1: remote + "/" + name, remote, fromMe: true },
        ack: 1,
        t: timestamp,
        type: "document",
        mimetype: "application/pdf",
        filename: name + ".pdf",
        size: pdf.length,
        filehash: sha(pdf).toString("base64"),
        mediaData: { mediaBlob: new Blob([pdf]) },
        async downloadMedia() {},
    });
    const messages = [
        makePdf("nuevo"),
        makePdf("ajeno", "987@lid"),
        makePdf("viejo", self, now - 60),
        { ...makePdf("efimero"), isEphemeral: true },
    ];
    const msg = Object.assign(new EventEmitter(), {
        getModelsArray: () => messages,
        get: id => messages.find(message => message.id.$1 === id),
    });
    const browser = {
        location: { origin: "https://web.whatsapp.com" },
        Blob,
        FileReader: class {
            async readAsDataURL(blob) {
                this.result = "data:application/pdf;base64," + Buffer.from(await blob.arrayBuffer()).toString("base64");
                this.onload();
            }
        },
        window: {
            require(name) {
                if (name === "WAWebCollections") return { Msg: msg };
                if (name === "WAWebUserPrefsMeUser") return { getMaybeMeLidUser: () => self };
                throw new Error("Unknown browser module");
            },
        },
    };
    const workMsg = Object.assign(new EventEmitter(), {
        getModelsArray: msg.getModelsArray,
        get: msg.get,
    });
    const workBrowser = {
        ...browser,
        window: { require: name => (name === "WAWebCollections" ? { Msg: workMsg } : browser.window.require(name)) },
    };
    const config = {
        owner,
        topic,
        selfChatId: chatIds.personal,
        selfPdfNotBefore: now - 50,
        subscription: { startedAt, generation },
    };
    const options = {
        db: jobs,
        config,
        subscriptionId,
        tool: (_tool, { script }) => runInNewContext("(async () => {" + script + "})()", browser),
        extract: value => value?.message,
        encrypt: value => value,
        decrypt: value => value,
        status: () => {},
        sendPdf: (value, metadata) => deliverSelfPdf(value, metadata, socket),
    };
    try {
        const connector = await listen(
            createServer(createConnector(db, origin, key, delivery, owner, links)),
            0,
            "127.0.0.1"
        );
        servers.push(connector);
        local = "http://127.0.0.1:" + connector.address().port;
        const broker = await listen(createServer(createEventDeliveryApp(delivery, links)), socket);
        servers.push(broker);
        const insertSubscription = db.prepare("INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)");
        const insertGrant = db.prepare("INSERT INTO demo_subscription_grants VALUES (?, ?)");
        const provision = grant => {
            for (const [containerId, chatId] of Object.entries(chatIds)) {
                const id = subscriptionIds[containerId];
                insertSubscription.run(
                    id,
                    owner,
                    topic,
                    target,
                    "whsec_" + randomBytes(32).toString("base64"),
                    Date.now() + 60_000
                );
                insertGrant.run(id, grant);
                db.prepare("INSERT INTO demo_subscription_starts VALUES(?,?)").run(id, startedAt);
                db.prepare("INSERT INTO mcp_subscription_scopes VALUES(?,?,?,?,?)").run(
                    id,
                    "fixture-client",
                    containerId,
                    chatId,
                    1
                );
                db.prepare("INSERT INTO mcp_verified_event_registrations VALUES(?,?,?,?)").run(
                    id,
                    owner,
                    topic,
                    "fixture-client"
                );
            }
        };
        provision(generation);
        const wrongOwnerBody = {
            id: "wa_" + "1".repeat(64),
            owner: "different",
            subscriptionId,
            generation,
            topic,
            timestamp: now,
            name: "fixture.pdf",
        };
        assert.equal(await deliverSelfPdf(pdf, wrongOwnerBody, socket), 410);
        assert.equal(await deliverSelfPdf(pdf, { ...wrongOwnerBody, owner, containerId: "banking" }, socket), 410);
        assert.equal(await deliverSelfPdf(pdf, { ...wrongOwnerBody, owner, containerId: "unknown" }, socket), 410);
        assert.equal(
            await deliverSelfPdf(pdf, { ...wrongOwnerBody, owner, containerId: "work", timestamp: now - 60 }, socket),
            410
        );
        assert.equal(await deliverSelfPdf(Buffer.from("not a PDF"), { ...wrongOwnerBody, owner }, socket), 422);
        const forwarder = createSelfPdfForwarder(options);
        await forwarder.run(77);
        await forwarder.run(77);
        const newForwarder = createSelfPdfForwarder(options);
        await newForwarder.run(77);
        assert.equal(arrivals.length, 1);
        assert.equal(jobs.prepare("SELECT COUNT(*) AS count FROM self_pdf_jobs").get().count, 1);
        assert.equal(jobs.prepare("SELECT payload FROM self_pdf_jobs").get().payload, null);
        const workForwarder = createSelfPdfForwarder({
            ...options,
            containerId: "work",
            subscriptionId: subscriptionIds.work,
            config: { ...config, selfChatId: chatIds.work },
            tool: (_tool, { tab_id, script }) => {
                assert.equal(tab_id, 88);
                return runInNewContext("(async () => {" + script + "})()", workBrowser);
            },
        });
        await workForwarder.run(88);
        await workForwarder.run(88);
        assert.equal(arrivals.length, 2);
        assert.equal(arrivals[0].profile, "personal");
        assert.equal(arrivals[1].profile, "work");
        assert.notEqual(arrivals[0].id, arrivals[1].id);
        assert.notEqual(arrivals[0].path, arrivals[1].path);
        assert.equal((await fetch(local + arrivals[0].path, { method: "HEAD" })).status, 200);
        delivery.revoke(subscriptionId, owner);
        assert.equal((await fetch(local + arrivals[0].path)).status, 404);
        assert.equal((await fetch(local + arrivals[1].path)).status, 200);
        delivery.revoke(subscriptionIds.work, owner);
        assert.equal((await fetch(local + arrivals[1].path)).status, 404);
        provision(randomBytes(16).toString("hex"));
        assert.equal((await fetch(local + arrivals[0].path)).status, 404);
        assert.equal(await deliverSelfPdf(pdf, { ...wrongOwnerBody, owner }, socket), 410);
    } finally {
        links.close();
        for (const server of servers.reverse()) {
            const closed = new Promise(resolve => server.close(resolve));
            server.closeAllConnections();
            await closed;
        }
        db.close();
        jobs.close();
        rmSync(work, { recursive: true, force: true });
    }
});

test("the Unix broker stops delivery after the connector acknowledges unsubscribe", async () => {
    const work = mkdtempSync(join(tmpdir(), "lb-delivery-"));
    const socket = process.platform === "win32" ? "\\\\.\\pipe\\ladybird-" + randomUUID() : join(work, "broker.sock");
    const db = new DatabaseSync(":memory:");
    const origin = new URL("https://ladybird.example.test");
    const owner = "demo-user";
    const topic = "synthetic";
    const target = "https://events.customer.example/test-fixture";
    const id = sha(JSON.stringify([owner, "fixture-client", target, eventName, { topic }])).toString("hex");
    const token = randomBytes(32).toString("base64url");
    const event = (letter, text) => ({
        eventId: "wa_" + letter.repeat(64),
        name: eventName,
        timestamp: new Date().toISOString(),
        data: { topic, text },
        cursor: null,
    });
    const held = Promise.withResolvers();
    const startedVerification = Promise.withResolvers();
    const finishVerification = Promise.withResolvers();
    let holdVerification = false;
    let verifications = 0;
    const arrivals = [];
    const servers = [];
    try {
        const receiver = await listen(
            createServer(async (req, res) => {
                try {
                    let body = "";
                    for await (const chunk of req) body += chunk;
                    const label = JSON.parse(body).data.text;
                    arrivals.push(label);
                    if (label === "in-flight") held.resolve();
                    else res.writeHead(204).end();
                } catch {
                    res.destroy();
                }
            }),
            0,
            "127.0.0.1"
        );
        servers.push(receiver);
        const endpoint = "http://127.0.0.1:" + receiver.address().port;
        const delivery = createEventDelivery(db, async (_url, _subscription, _id, body, signal) => {
            const payload = JSON.parse(body);
            if (payload.type === "verification") {
                verifications++;
                if (holdVerification) {
                    startedVerification.resolve();
                    await finishVerification.promise;
                }
                // The stub may return a reply after cancellation. The handler
                // must check the verification is still current before writing.
                return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
            }
            const response = await fetch(endpoint, { method: "POST", body, signal });
            return { status: response.status, body: await response.text() };
        });
        const broker = await listen(createServer(createEventDeliveryApp(delivery)), socket);
        servers.push(broker);
        const connector = await listen(
            createServer(
                createConnector(db, origin, token, delivery, owner, undefined, async () => ({
                    refreshed: true,
                    event: { arguments: { topic } },
                }))
            ),
            0,
            "127.0.0.1"
        );
        servers.push(connector);
        const resource = new URL("/mcp", origin).href;
        db.prepare("INSERT INTO demo_oauth_tokens VALUES (?, ?, ?, ?, ?)").run(
            resource,
            sha(token),
            "access",
            "fixture-client",
            Math.floor(Date.now() / 1000) + 60
        );
        const secret = "whsec_" + randomBytes(32).toString("base64");
        let requestId = 0;
        async function mcp(method, url, selectedTopic = topic) {
            const request = await fetch("http://127.0.0.1:" + connector.address().port + "/mcp", {
                method: "POST",
                signal: AbortSignal.timeout(5000),
                headers: {
                    Authorization: "Bearer " + token,
                    Accept: "application/json, text/event-stream",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: ++requestId,
                    method,
                    params: {
                        name: eventName,
                        arguments: { topic: selectedTopic },
                        delivery: { mode: "webhook", url, ...(method === "events/subscribe" ? { secret } : {}) },
                    },
                }),
            });
            assert.equal(request.status, 200);
            return request.json();
        }
        const generation = db.prepare("SELECT generation FROM demo_subscription_grants WHERE id = ?");
        const subscribe = (url = target) => mcp("events/subscribe", url);
        const definitions = await mcp("events/list");
        assert.equal(definitions.result.events[0].inputSchema.properties.topic.const, topic);
        assert.equal((await mcp("events/subscribe", target, "wrong-topic")).error.code, -32602);
        assert.equal(verifications, 0);
        assert.equal((await subscribe()).result.id, id);
        const oldGrant = { id, generation: generation.get(id).generation };
        const channel = await getEventConnection(owner, topic, socket);
        assert.match(channel.id, /^[a-f0-9]{64}$/);
        assert.notEqual(channel.id, id);
        assert.match(channel.generation, /^[a-f0-9]{32}$/);
        assert.equal(
            Object.keys(channel).sort().join(","),
            "expires,generation,id,legacyBroad,legacyCutoffAt,legacyQuarantined,legacyRetainUntil,migration,nextChange,ready,scopes,startedAt,status"
        );
        assert.equal(await getEventConnection("another-account", topic, socket), null);
        assert.equal(await getEventConnection(owner, "another-topic", socket), null);
        assert.equal((await subscribe()).result.id, id);
        assert.equal(generation.get(id).generation, oldGrant.generation);
        assert.equal((await subscribe("http://example.test/webhook")).error.code, -32602);
        assert.equal(verifications, 2);
        const replacement = await subscribe(target + "-second");
        assert.match(replacement.result.id, /^[a-f0-9]{64}$/);
        assert.notEqual(replacement.result.id, id);
        assert.equal(delivery.isActive(id, owner, topic, oldGrant.generation), true);
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 2);
        assert.ok((await subscribe(target + "-third")).result.id);
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 3);
        await mcp("events/unsubscribe", target + "-second");
        await mcp("events/unsubscribe", target + "-third");
        assert.equal((await subscribe()).result.id, id);
        oldGrant.generation = generation.get(id).generation;

        assert.equal(
            await deliverEvent(
                owner,
                oldGrant,
                { ...event("a", "active" + "x".repeat(5000)), eventId: "browser_permission_" + "a".repeat(64) },
                socket
            ),
            204
        );
        const sending = deliverEvent(owner, oldGrant, event("b", "in-flight"), socket);
        await Promise.race([held.promise, sending.then(() => assert.fail("Expected a pending delivery"))]);
        holdVerification = true;
        const renewal = subscribe();
        await Promise.race([
            startedVerification.promise,
            renewal.then(() => assert.fail("Expected a pending verification")),
        ]);
        assert.deepEqual((await mcp("events/unsubscribe", target)).result, {});
        finishVerification.resolve();
        assert.equal((await renewal).error.data.reason, "cancelled");
        assert.equal(await sending, 410);
        assert.equal(await deliverEvent(owner, oldGrant, event("c", "after unsubscribe"), socket), 410);
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 0);

        holdVerification = false;
        assert.equal((await subscribe()).result.id, id);
        const newGrant = { id, generation: generation.get(id).generation };
        assert.notEqual(oldGrant.generation, newGrant.generation);
        assert.equal(await deliverEvent(owner, oldGrant, event("c", "stale after reauthorization"), socket), 410);
        assert.equal(await deliverEvent(owner, newGrant, event("d", "new authorization"), socket), 204);
        assert.deepEqual(arrivals, ["active" + "x".repeat(5000), "in-flight", "new authorization"]);
    } finally {
        finishVerification.resolve();
        for (const server of servers.reverse()) {
            const closed = new Promise(resolve => server.close(resolve));
            server.closeAllConnections();
            await closed;
        }
        db.close();
        rmdirSync(work);
    }
});

test("callbacks support a generic MCP client while rejecting insecure URLs and private-network delivery", async () => {
    assert.ok(eventCallback("https://events.customer.example/callback"));
    assert.ok(eventCallback("https://connectors.api.openai.com/callback"));
    for (const value of [
        "http://events.customer.example/callback",
        "https://user:password@events.customer.example/callback",
        "https://events.customer.example/callback#secret",
        "not a URL",
    ])
        assert.equal(eventCallback(value), null);
    const secret = "whsec_" + randomBytes(32).toString("base64");
    await assert.rejects(
        postSigned(new URL("https://127.0.0.1/private"), { id: "fixture", secret }, "event-fixture", "{}"),
        /IP pública/
    );
});
