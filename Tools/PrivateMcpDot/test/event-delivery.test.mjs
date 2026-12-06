import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { deliverEvent } from "../dot-event-delivery.mjs";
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
