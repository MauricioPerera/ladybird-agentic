import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Webhook } from "standardwebhooks";
import { consumeResourceEvents } from "../native-resource-events.mjs";
import { createResourceEventSource } from "../resource-event-source.mjs";
import { createEventDelivery } from "../event-delivery.ts";
import { registerMcpEvents } from "../mcp-events.ts";
import { mcpResourceHttp } from "../mcp-resource-http.mjs";
import { resourceEventName, resourceEventTopic } from "../resource-event-contract.mjs";

// Actual HTTP/SSE, SDK server and signed HTTP receiver. The native renderer and
// OAuth are explicit fixtures here; the real candidate/Dot proof is separate.
test(
    "native HTTP SSE drives verified MCP Events callbacks without host resource subscriptions",
    { timeout: 15000 },
    async t => {
        const db = new DatabaseSync(":memory:");
        const streams = new Set(),
            interested = new Set();
        let tabs = [],
            reads = 0;
        const native = createServer(async (req, res) => {
            if (req.method === "GET") {
                streams.add(res);
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(": original-native-fixture\n\n");
                res.once("close", () => {
                    streams.delete(res);
                    interested.delete(res);
                });
                return;
            }
            let raw = "";
            for await (const part of req) raw += part;
            const input = JSON.parse(raw);
            if (input.method === "resources/read") {
                assert.ok(interested.size, "native subscribe must precede the initial snapshot");
                reads++;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ contents: [{ text: JSON.stringify({ tabs }) }] }));
            } else {
                res.end("{}");
            }
        });
        await new Promise(resolve => native.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${native.address().port}`;
        const received = [],
            verifications = [];
        let arrival = Promise.withResolvers();
        const key = "whsec_" + randomBytes(32).toString("base64");
        const callback = createServer(async (req, res) => {
            let raw = "";
            for await (const part of req) raw += part;
            const value = new Webhook(key).verify(raw, req.headers);
            if (value.type === "verification") {
                verifications.push(value);
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ challenge: value.challenge }));
            } else {
                received.push({ path: req.url, value });
                res.writeHead(204).end();
                arrival.resolve();
            }
        });
        await new Promise(resolve => callback.listen(0, "127.0.0.1", resolve));
        const delivery = createEventDelivery(db, async (url, subscription, id, body, signal) => {
            const state = subscription.signingState ? await subscription.signingState() : subscription;
            if (!state) throw new Error("cancelled");
            const at = new Date();
            const response = await fetch(`http://127.0.0.1:${callback.address().port}${url.pathname}`, {
                method: "POST",
                body,
                signal,
                headers: {
                    "webhook-id": id,
                    "webhook-timestamp": String(Math.floor(+at / 1000)),
                    "webhook-signature": new Webhook(state.secret).sign(id, at, body),
                },
            });
            return { status: response.status, body: await response.text() };
        });
        let delivered = Promise.withResolvers();
        const deliver = delivery.deliver.bind(delivery);
        delivery.deliver = async input => {
            const status = await deliver(input);
            delivered.resolve();
            return status;
        };
        const backend = {
            available: async () => true,
            open: async (updated, ended, signal) => {
                const response = await fetch(base, { signal });
                const stream = [...streams].at(-1);
                void consumeResourceEvents(response, updated, { signal }).catch(ended);
                return {
                    generation: "native-fixture-generation",
                    async change(method) {
                        if (method === "resources/subscribe") interested.add(stream);
                        else interested.delete(stream);
                        const ack = await fetch(base, { method: "POST", body: JSON.stringify({ method }) });
                        await ack.body.cancel();
                    },
                    close() {
                        stream.destroy();
                    },
                };
            },
            snapshot: async () => {
                const response = await fetch(base, {
                    method: "POST",
                    body: JSON.stringify({ method: "resources/read" }),
                });
                return { value: await response.json(), scope: "ladybird://tabs", recheck: () => true };
            },
        };
        const source = createResourceEventSource({
            db,
            owner: "fixture-owner",
            backend,
            delivery,
            profileExists: async id => ["qa", "agent"].includes(id),
            clientActive: () => true,
        });
        const app = express();
        app.use((req, _res, next) => {
            req.auth = { clientId: req.headers["x-fixture-client"] ?? "a", token: "synthetic" };
            next();
        });
        app.all(
            "/mcp",
            express.json(),
            mcpResourceHttp({
                owner: () => "fixture-owner",
                verify: async () => ({}),
                backend: { available: async () => false },
                create() {
                    const mcp = new McpServer({ name: "event-http-fixture", version: "1" });
                    registerMcpEvents(
                        mcp,
                        db,
                        () => "fixture-owner",
                        delivery,
                        undefined,
                        undefined,
                        undefined,
                        source
                    );
                    return mcp;
                },
            })
        );
        const server = await new Promise(resolve => {
            const value = app.listen(0, "127.0.0.1", () => resolve(value));
        });
        t.after(async () => {
            await source.close();
            for (const value of streams) value.destroy();
            for (const s of [native, callback, server]) {
                s.closeAllConnections();
                await new Promise(resolve => s.close(resolve));
            }
            db.close();
        });
        async function rpc(method, params, client = "a") {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    "x-fixture-client": client,
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            });
            return response.json();
        }
        const definition = (await rpc("events/list")).result.events.find(row => row.name === resourceEventName);
        assert.ok(definition);
        const args = profile => ({ topic: resourceEventTopic, containerId: profile, resourceUri: "ladybird://tabs" });
        const identity = (profile, client) => ({
            name: resourceEventName,
            arguments: args(profile),
            delivery: { mode: "webhook", url: `https://verified-client.example/${client}` },
        });
        const unavailable = await rpc("events/subscribe", {
            ...identity("missing", "a"),
            delivery: { ...identity("missing", "a").delivery, secret: key },
        });
        assert.equal(unavailable.error.code, -32025);
        assert.equal(unavailable.error.data.reason, "resource_source_unavailable");
        assert.equal(verifications.length, 0, "invalid profile cannot even verify or activate a destination");
        for (const [profile, client] of [
            ["qa", "a"],
            ["agent", "b"],
        ]) {
            const reply = await rpc(
                "events/subscribe",
                { ...identity(profile, client), delivery: { ...identity(profile, client).delivery, secret: key } },
                client
            );
            assert.ok(reply.result?.id, JSON.stringify(reply));
        }
        assert.equal(verifications.length, 2);
        const initialReads = reads;
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(reads, initialReads, "idle native streams cannot acquire on a timer");
        tabs = [{ id: 2, container_id: "qa", url: "https://fixture.example/private-query" }];
        const push = () => {
            for (const stream of interested)
                stream.write(
                    'data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"ladybird://tabs"}}\n\n'
                );
        };
        push();
        await arrival.promise;
        await delivered.promise;
        assert.equal(received.length, 1);
        assert.equal(received[0].path, "/a");
        assert.equal(received[0].value.name, resourceEventName);
        assert.doesNotMatch(JSON.stringify(received[0].value), /fixture\.example|private-query/);
        assert.equal(db.prepare("SELECT count(*) AS n FROM mcp_event_delivery_receipts").get().n, 1);
        await rpc("events/unsubscribe", identity("qa", "a"));
        arrival = Promise.withResolvers();
        delivered = Promise.withResolvers();
        tabs.push({ id: 3, container_id: "agent", url: "https://other-fixture.example/" });
        push();
        await arrival.promise;
        await delivered.promise;
        assert.equal(received.length, 2);
        assert.equal(received[1].path, "/b");
        await rpc("events/unsubscribe", identity("agent", "b"), "b");
        assert.equal(db.prepare("SELECT count(*) AS n FROM mcp_subscription_resources").get().n, 0);
    }
);
