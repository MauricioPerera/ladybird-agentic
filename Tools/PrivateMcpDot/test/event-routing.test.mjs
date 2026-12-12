import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { createPdfEvents } from "../dot-pdf-event.ts";
import { ensureEventChannel } from "../event-routing.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createEventDelivery } from "../event-delivery.ts";
import { eventMatchesScope } from "../event-routing.ts";
import { createConnector } from "../server.ts";
import { eventName } from "../mcp-events.ts";

test("modern installation subscriptions discover conversations but never receive unselected message or file content", () => {
    for (const scope of [{ client_id: "shared-oauth" }, { client_id: "shared-oauth", container_id: "work" }]) {
        for (const tipo of [
            "subscribed_message",
            "whatsapp_attachment",
            "whatsapp_attachment_unavailable",
            "whatsapp_pdf_approved",
            "whatsapp_archive_approved",
        ])
            assert.equal(
                eventMatchesScope(
                    scope,
                    JSON.stringify({
                        source: "whatsapp",
                        tipo,
                        containerId: "work",
                        chat_id: "unselected",
                        texto: "private",
                    })
                ),
                false
            );
        assert.equal(
            eventMatchesScope(
                scope,
                JSON.stringify({ source: "whatsapp", tipo: "new_conversation", containerId: "work" })
            ),
            true
        );
    }
});

test("independent MCP clients and chat filters receive only their events, with durable retry deduplication", async () => {
    const db = new DatabaseSync(":memory:");
    const owner = "fixture-owner";
    const topic = "whatsapp";
    const origin = new URL("https://browser.customer.example");
    const arrivals = [];
    let failNext = false;
    let rejectSource = true;
    const delivery = createEventDelivery(db, async (url, subscription, id, body) => {
        const value = JSON.parse(body);
        if (value.type === "verification") return { status: 200, body: JSON.stringify({ challenge: value.challenge }) };
        if (failNext && url.hostname === "client-b.customer.example") {
            failNext = false;
            return { status: 503, body: "" };
        }
        arrivals.push({ target: url.hostname, id, value, subscriptionId: subscription.id });
        return { status: 204, body: "" };
    });
    const server = createServer(
        createConnector(db, origin, randomBytes(32).toString("base64url"), delivery, owner, undefined, async request =>
            request.action === "resolve_chat"
                ? {
                      subscription: {
                          id: request.chatId,
                          isSelf: request.containerId === "personal" && request.chatId === "chat_" + "1".repeat(36),
                      },
                  }
                : request.action === "refresh_delivery"
                  ? rejectSource
                      ? { error: "synthetic source unavailable" }
                      : { refreshed: true }
                  : { event: { name: eventName, arguments: { topic } } }
        )
    );
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        const tokens = ["a", "b"].map(() => randomBytes(32).toString("base64url"));
        for (const [index, token] of tokens.entries())
            db.prepare("INSERT INTO demo_oauth_tokens VALUES (?, ?, ?, ?, ?)").run(
                new URL("/mcp", origin).href,
                createHash("sha256").update(token).digest(),
                "access",
                "client-" + index,
                Math.floor(Date.now() / 1000) + 60
            );
        const secret = "whsec_" + randomBytes(32).toString("base64");
        const personal = { topic, containerId: "personal", chatId: "chat_" + "1".repeat(36), self: true };
        const work = { topic, containerId: "work", chatId: "chat_" + "2".repeat(36) };
        let sequence = 0;
        async function request(client, method, scope, host, expectedError) {
            const response = await fetch("http://127.0.0.1:" + server.address().port + "/mcp", {
                method: "POST",
                headers: {
                    Authorization: "Bearer " + tokens[client],
                    Accept: "application/json, text/event-stream",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: ++sequence,
                    method,
                    params: {
                        name: eventName,
                        arguments: scope,
                        delivery: {
                            mode: "webhook",
                            url: "https://" + host + "/events",
                            ...(method === "events/subscribe" ? { secret } : {}),
                        },
                    },
                }),
            });
            const value = await response.json();
            if (expectedError) {
                assert.equal(value.error?.code, expectedError);
                return value.error;
            }
            assert.equal(value.error, undefined, JSON.stringify(value.error));
            return value.result;
        }
        await request(
            0,
            "events/subscribe",
            { topic, containerId: "personal", self: true },
            "client-a.customer.example",
            -32602
        );
        await request(0, "events/subscribe", { ...work, self: true }, "client-a.customer.example", -32602);
        await request(0, "events/subscribe", personal, "client-a.customer.example", -32016);
        rejectSource = false;
        const a = await request(0, "events/subscribe", personal, "client-a.customer.example");
        await request(0, "events/subscribe", work, "client-a-work.customer.example");
        const b = await request(1, "events/subscribe", personal, "client-b.customer.example");
        assert.notEqual(a.id, b.id);
        let connection = delivery.connection(owner, topic);
        assert.equal(connection.scopes.length, 2);
        assert.equal(connection.legacyBroad, false);
        assert.deepEqual(
            connection.scopes.map(s => [s.containerId, s.chatId, s.self]),
            [
                ["personal", personal.chatId, true],
                ["work", work.chatId, false],
            ]
        );
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 3);
        const channel = db.prepare("SELECT * FROM mcp_event_channels WHERE owner=? AND topic=?").get(owner, topic);
        const event = (id, scope, payload = {}) => ({
            eventId: id,
            name: eventName,
            cursor: null,
            timestamp: new Date().toISOString(),
            data: {
                topic,
                text: JSON.stringify({
                    source: "whatsapp",
                    tipo: "subscribed_message",
                    containerId: scope.containerId,
                    chat_id: scope.chatId,
                    texto: "synthetic",
                    ...payload,
                }),
            },
        });
        const publish = value =>
            delivery.deliver({ owner, subscriptionId: channel.id, generation: channel.generation, event: value });
        const one = event("message-one", personal);
        failNext = true;
        assert.equal(await publish(one), 503);
        assert.equal(await publish(one), 204);
        assert.equal(await publish(one), 204);
        assert.deepEqual(arrivals.map(x => x.target).sort(), [
            "client-a.customer.example",
            "client-b.customer.example",
        ]);
        const concurrent = event("concurrent-one", personal);
        assert.deepEqual(await Promise.all([publish(concurrent), publish(concurrent)]), [204, 204]);
        assert.equal(arrivals.filter(x => x.id === "concurrent-one").length, 2);
        await publish(event("work-one", work));
        assert.equal(arrivals.at(-1).target, "client-a-work.customer.example");
        await publish(event("self-pdf", personal, { tipo: "whatsapp_attachment", chat_id: null }));
        assert.equal(arrivals.filter(x => x.id === "self-pdf").length, 2);
        await publish(event("wrong-chat", { ...personal, chatId: "chat_" + "3".repeat(36) }));
        assert.equal(
            arrivals.some(x => x.id === "wrong-chat"),
            false
        );
        await publish(
            event("pdf-approved", personal, {
                source: "ladybird",
                tipo: "whatsapp_pdf_approved",
                chat_id: undefined,
                chatId: personal.chatId,
            })
        );
        assert.equal(arrivals.filter(x => x.id === "pdf-approved").length, 2);
        await request(0, "events/unsubscribe", personal, "client-a.customer.example");
        connection = delivery.connection(owner, topic);
        assert.equal(
            connection.scopes.some(s => s.chatId === personal.chatId),
            true,
            "Another verified callback still owns this physical watch"
        );
        await publish(event("after-unsubscribe", personal));
        assert.deepEqual(
            arrivals.filter(x => x.id === "after-unsubscribe").map(x => x.target),
            ["client-b.customer.example"]
        );
        assert.equal(
            await delivery.deliver({
                owner: "another-owner",
                subscriptionId: channel.id,
                generation: channel.generation,
                event: one,
            }),
            undefined
        );
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 2);
        assert.equal(
            delivery.isActive(channel.id, owner, topic, channel.generation, {
                source: "whatsapp",
                tipo: "whatsapp_attachment",
                containerId: "personal",
                chat_id: null,
            }),
            true
        );
        await request(1, "events/unsubscribe", personal, "client-b.customer.example");
        assert.equal(
            delivery.connection(owner, topic).scopes.some(s => s.chatId === personal.chatId),
            false
        );
        assert.equal(
            delivery.isActive(channel.id, owner, topic, channel.generation, {
                source: "whatsapp",
                tipo: "whatsapp_attachment",
                containerId: "personal",
                chat_id: null,
            }),
            false
        );
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 1);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        db.close();
    }
});

test("PDF links recheck document permission and the matching subscription even while another profile remains active", async () => {
    const folder = mkdtempSync(join(tmpdir(), "lb-pdf-scope-"));
    const policyPath = join(folder, "permissions.json");
    const before = process.env.LADYBIRD_PERMISSIONS_FILE;
    const db = new DatabaseSync(":memory:");
    const owner = "fixture-owner",
        topic = "whatsapp",
        now = Date.now();
    let link;
    const delivery = createEventDelivery(db, async (_url, _sub, _id, body) => {
        link = JSON.parse(JSON.parse(body).data.text).enlace;
        return { status: 204, body: "" };
    });
    for (const [index, profile] of ["personal", "work"].entries()) {
        const id = String(index + 1).repeat(64),
            generation = String(index + 1).repeat(32);
        db.prepare("INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)").run(
            id,
            owner,
            topic,
            "https://client.customer.example/" + profile,
            "whsec_" + randomBytes(32).toString("base64"),
            now + 60000
        );
        db.prepare("INSERT INTO demo_subscription_grants VALUES (?,?)").run(id, generation);
        db.prepare("INSERT INTO mcp_subscription_scopes VALUES (?,?,?,?,?)").run(
            id,
            "fixture-client",
            profile,
            "chat_" + String(index + 1).repeat(36),
            1
        );
    }
    ensureEventChannel(db, owner, topic, now - 10000);
    const channel = db.prepare("SELECT * FROM mcp_event_channels").get();
    function permission(documents) {
        writeFileSync(
            policyPath,
            JSON.stringify({
                version: 1,
                revision: 0,
                administration: false,
                rules: [
                    {
                        container_id: "personal",
                        origin: "https://web.whatsapp.com",
                        path: "/",
                        mode: "read_only",
                        documents,
                        events: true,
                    },
                ],
            })
        );
    }
    permission(true);
    process.env.LADYBIRD_PERMISSIONS_FILE = policyPath;
    const pdfs = createPdfEvents(
        new URL("https://browser.customer.example"),
        join(folder, "spool"),
        "fixture-key",
        delivery,
        new Map([["personal", Math.floor(now / 1000) - 10]])
    );
    const app = express();
    pdfs.registerPrivate(app);
    pdfs.registerPublic(app);
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const local = "http://127.0.0.1:" + server.address().port;
    try {
        const metadata = {
            containerId: "personal",
            subscriptionId: channel.id,
            generation: channel.generation,
            owner,
            topic,
            id: "wa_" + "a".repeat(64),
            timestamp: Math.floor(now / 1000),
            name: "synthetic.pdf",
        };
        const created = await fetch(local + "/self-pdf", {
            method: "POST",
            headers: {
                "Content-Type": "application/pdf",
                "X-Ladybird-Pdf": Buffer.from(JSON.stringify(metadata)).toString("base64url"),
            },
            body: Buffer.from("%PDF-1.4\nsynthetic fixture\n"),
        });
        assert.equal(created.status, 200);
        assert.ok(link);
        const path = new URL(link).pathname;
        assert.equal((await fetch(local + path)).status, 200);
        permission(false);
        assert.equal((await fetch(local + path)).status, 404);
        permission(true);
        assert.equal((await fetch(local + path)).status, 200);
        delivery.revoke("1".repeat(64), owner);
        assert.equal((await fetch(local + path)).status, 404);
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 1);
    } finally {
        pdfs.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        db.close();
        if (before === undefined) delete process.env.LADYBIRD_PERMISSIONS_FILE;
        else process.env.LADYBIRD_PERMISSIONS_FILE = before;
        rmSync(folder, { recursive: true, force: true });
    }
});

test("revoking page events or documents during fanout prevents the next destination from receiving", async () => {
    const folder = mkdtempSync(join(tmpdir(), "lb-event-revoke-")),
        path = join(folder, "permissions.json");
    const previous = process.env.LADYBIRD_PERMISSIONS_FILE;
    try {
        for (const attachment of [false, true]) {
            const db = new DatabaseSync(":memory:"),
                started = Promise.withResolvers(),
                release = Promise.withResolvers();
            const owner = "fixture-owner",
                topic = "whatsapp",
                now = Date.now(),
                arrivals = [];
            const grant = {
                container_id: "personal",
                origin: "https://web.whatsapp.com",
                path: "/",
                mode: "read_only",
                documents: true,
                events: true,
            };
            const save = () =>
                writeFileSync(path, JSON.stringify({ version: 1, revision: 0, administration: false, rules: [grant] }));
            save();
            process.env.LADYBIRD_PERMISSIONS_FILE = path;
            const delivery = createEventDelivery(db, async (_url, subscription) => {
                arrivals.push(subscription.id);
                started.resolve();
                await release.promise;
                return { status: 204, body: "" };
            });
            for (const digit of ["1", "2"]) {
                db.prepare("INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)").run(
                    digit.repeat(64),
                    owner,
                    topic,
                    "https://client.customer.example/" + digit,
                    "whsec_" + randomBytes(32).toString("base64"),
                    now + 60000
                );
                db.prepare("INSERT INTO demo_subscription_grants VALUES (?,?)").run(digit.repeat(64), digit.repeat(32));
                db.prepare("INSERT INTO mcp_subscription_scopes VALUES (?,?,?,?,?)").run(
                    digit.repeat(64),
                    digit,
                    "personal",
                    "chat_" + "1".repeat(36),
                    1
                );
            }
            ensureEventChannel(db, owner, topic, now);
            const channel = db.prepare("SELECT * FROM mcp_event_channels").get();
            const event = {
                eventId: "revoke-fixture",
                name: eventName,
                timestamp: new Date(now).toISOString(),
                cursor: null,
                data: {
                    topic,
                    text: JSON.stringify({
                        source: "whatsapp",
                        tipo: attachment ? "whatsapp_attachment" : "subscribed_message",
                        containerId: "personal",
                        chat_id: attachment ? null : "chat_" + "1".repeat(36),
                    }),
                },
            };
            const sending = delivery.deliver({
                owner,
                subscriptionId: channel.id,
                generation: channel.generation,
                event,
            });
            await started.promise;
            if (attachment) grant.documents = false;
            else grant.events = false;
            save();
            release.resolve();
            assert.equal(await sending, 204);
            assert.equal(arrivals.length, 1);
            db.close();
        }
    } finally {
        if (previous === undefined) delete process.env.LADYBIRD_PERMISSIONS_FILE;
        else process.env.LADYBIRD_PERMISSIONS_FILE = previous;
        rmSync(folder, { recursive: true, force: true });
    }
});
