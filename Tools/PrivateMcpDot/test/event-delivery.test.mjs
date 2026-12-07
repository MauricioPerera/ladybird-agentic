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
import { deliverEvent, deliverSelfPdf } from "../dot-event-delivery.mjs";
import { createSelfPdfForwarder } from "../dot-self-pdf-forwarder.mjs";
import { createPdfEvents } from "../dot-pdf-event.ts";
import { createEventDelivery, createEventDeliveryApp } from "../event-delivery.ts";
import { eventName } from "../mcp-events.ts";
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
    const read = messages =>
        runInNewContext("(" + source + ")(Chat, Msg, filename)", {
            Chat: { getActive: () => ({ id: { _serialized: "42@lid" }, msgs: { getModelsArray: () => [fixture] } }) },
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
    const target = "https://connectors.api.openai.com/test-self-pdf";
    const subscriptionId = sha(JSON.stringify([owner, target, eventName, topic])).toString("hex");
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
        assert.equal(attachment.chat_id, null);
        const response = await fetch(local + link.pathname);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("cache-control"), /no-store/);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
        arrivals.push(link.pathname);
        return { status: 204, body: "" };
    });
    const links = createPdfEvents(origin, join(work, "spool"), key, delivery);
    const self = "123456@lid";
    const makePdf = (name, remote = self, timestamp = now) => ({
        id: { _serialized: remote + "/" + name, remote, fromMe: true },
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
        get: id => messages.find(message => message.id._serialized === id),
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
    const config = { owner, topic, selfPdfNotBefore: now - 50, subscription: { startedAt } };
    const options = {
        db: jobs, config, subscriptionId,
        tool: (_tool, { script }) => runInNewContext("(async () => {" + script + "})()", browser),
        extract: value => value?.message,
        encrypt: value => value,
        decrypt: value => value,
        status: () => {},
        sendPdf: (value, metadata) => deliverSelfPdf(value, metadata, socket),
    };
    try {
        const connector = await listen(createServer(createConnector(db, origin, key, delivery, owner, links)), 0, "127.0.0.1");
        servers.push(connector);
        local = "http://127.0.0.1:" + connector.address().port;
        const broker = await listen(createServer(createEventDeliveryApp(delivery, links)), socket);
        servers.push(broker);
        db.prepare("INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)").run(
            subscriptionId, owner, topic, target, "whsec_" + randomBytes(32).toString("base64"), Date.now() + 60_000
        );
        const wrongOwnerBody = { id: "wa_" + "1".repeat(64), owner: "different", subscriptionId,
            topic, timestamp: now, name: "fixture.pdf" };
        assert.equal(await deliverSelfPdf(pdf, wrongOwnerBody, socket), 410);
        assert.equal(await deliverSelfPdf(Buffer.from("not a PDF"), { ...wrongOwnerBody, owner }, socket), 422);
        const forwarder = createSelfPdfForwarder(options);
        await forwarder.run(77);
        await forwarder.run(77);
        const newForwarder = createSelfPdfForwarder(options);
        await newForwarder.run(77);
        assert.equal(arrivals.length, 1);
        assert.equal(jobs.prepare("SELECT COUNT(*) AS count FROM self_pdf_jobs").get().count, 1);
        assert.equal(jobs.prepare("SELECT payload FROM self_pdf_jobs").get().payload, null);
        assert.equal((await fetch(local + arrivals[0], { method: "HEAD" })).status, 200);
        delivery.revoke(subscriptionId, owner);
        assert.equal((await fetch(local + arrivals[0])).status, 404);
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
    const target = "https://connectors.api.openai.com/test-fixture";
    const id = sha(JSON.stringify([owner, target, eventName, topic])).toString("hex");
    const token = randomBytes(32).toString("base64url");
    const event = (letter, text) => ({
        eventId: "wa_" + letter.repeat(64),
        name: eventName,
        timestamp: new Date().toISOString(),
        data: { topic, text },
        cursor: null,
    });
    const held = Promise.withResolvers();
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
            const response = await fetch(endpoint, { method: "POST", body, signal });
            return { status: response.status, body: await response.text() };
        });
        const broker = await listen(createServer(createEventDeliveryApp(delivery)), socket);
        servers.push(broker);
        const connector = await listen(createServer(createConnector(db, origin, token, delivery)), 0, "127.0.0.1");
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
        db.prepare("INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)").run(
            id,
            owner,
            topic,
            target,
            secret,
            Date.now() + 60_000
        );
        assert.equal(await deliverEvent(owner, id, event("a", "active"), socket), 204);
        const sending = deliverEvent(owner, id, event("b", "in-flight"), socket);
        await Promise.race([held.promise, sending.then(() => assert.fail("Expected a pending delivery"))]);
        const response = await fetch("http://127.0.0.1:" + connector.address().port + "/mcp", {
            method: "POST",
            signal: AbortSignal.timeout(5000),
            headers: {
                Authorization: "Bearer " + token,
                Accept: "application/json, text/event-stream",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "events/unsubscribe",
                params: { name: eventName, arguments: { topic }, delivery: { mode: "webhook", url: target } },
            }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).result, {});
        assert.equal(await sending, 410);
        assert.equal(await deliverEvent(owner, id, event("c", "after unsubscribe"), socket), 410);
        assert.deepEqual(arrivals, ["active", "in-flight"]);
    } finally {
        for (const server of servers.reverse()) {
            const closed = new Promise(resolve => server.close(resolve));
            server.closeAllConnections();
            await closed;
        }
        db.close();
        rmdirSync(work);
    }
});
