import assert from "node:assert/strict";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import test from "node:test";
import { mcpResourceHttp } from "../mcp-resource-http.mjs";
import { registerNativeTools } from "../dot-native-tools.mjs";
import { consumeResourceEvents } from "../native-resource-events.mjs";

test("concurrent initialize reserves capacity before backend awaits and releases an aborted probe", async () => {
    const gate = Promise.withResolvers(),
        two = Promise.withResolvers(),
        overbooked = Promise.withResolvers(),
        closed = Promise.withResolvers();
    let probes = 0,
        created = 0;
    const app = express();
    app.use((req, res, next) => {
        req.auth = { token: "synthetic", clientId: "fixture", expiresAt: Date.now() / 1000 + 600 };
        if (req.headers["x-fixture-abort"]) res.once("close", () => closed.resolve());
        next();
    });
    app.all(
        "/mcp",
        express.json(),
        mcpResourceHttp({
            owner: () => "own-user",
            verify: async () => ({}),
            maxSessions: 2,
            backend: {
                available: async () => {
                    probes++;
                    if (probes === 2) two.resolve();
                    if (probes > 2) overbooked.resolve("overbooked");
                    await gate.promise;
                    return true;
                },
                open: async () => {},
                snapshot: async () => ({}),
            },
            create() {
                created++;
                return new McpServer({ name: "fixture", version: "1" });
            },
        })
    );
    const server = await new Promise(resolve => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}/mcp`;
    const stop = new AbortController();
    const initialize = (extra = {}) =>
        fetch(base, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...extra },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "fixture", version: "1" },
                },
            }),
            ...(extra["x-fixture-abort"] && { signal: stop.signal }),
        });
    const first = initialize({ "x-fixture-abort": "yes" }).catch(() => undefined);
    const second = initialize();
    let third;
    const sessions = [];
    try {
        await two.promise;
        third = initialize();
        const outcome = await Promise.race([third.then(response => response.status), overbooked.promise]);
        assert.equal(outcome, 503);
        stop.abort();
        await closed.promise;
        gate.resolve();
        await first;
        const response = await second;
        sessions.push(response.headers.get("mcp-session-id"));
        await response.body.cancel();
        assert.equal(created, 1, "an aborted initialization must not instantiate an MCP server");
    } finally {
        stop.abort();
        gate.resolve();
        for (const response of await Promise.all([first, second, third])) {
            if (response) {
                const id = response.headers.get("mcp-session-id");
                if (id) sessions.push(id);
                await response.body?.cancel();
            }
        }
        for (const id of new Set(sessions))
            if (id) {
                const response = await fetch(base, { method: "DELETE", headers: { "mcp-session-id": id } });
                await response.body?.cancel();
            }
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test("SDK HTTP sessions isolate SSE subscriptions, duplicate GET, revocation and deletion", async () => {
    const sources = new Set();
    let value = 0,
        revoked = false;
    const backend = {
        available: async () => true,
        snapshot: async () => ({ value }),
        async open(updated) {
            const source = { updated, uris: new Set() };
            sources.add(source);
            return {
                async change(method, uri) {
                    if (method === "resources/subscribe") source.uris.add(uri);
                    else source.uris.delete(uri);
                },
                close() {
                    sources.delete(source);
                },
            };
        },
    };
    const owner = auth => auth.extra?.owner;
    const identity = token => ({
        token,
        clientId: token,
        scopes: [],
        extra: { owner: "own-user" },
        expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const app = express();
    app.use((req, _res, next) => {
        req.auth = identity(req.headers.authorization?.slice(7));
        next();
    });
    app.all(
        "/mcp",
        express.json(),
        mcpResourceHttp({
            owner,
            verify: async token => {
                if (revoked && token === "A") throw new Error();
                return identity(token);
            },
            backend,
            create(resources) {
                const mcp = new McpServer({ name: "fixture", version: "1" });
                registerNativeTools(
                    mcp,
                    owner,
                    () => {},
                    async () => ({ tools: [] }),
                    resources
                );
                return mcp;
            },
        })
    );
    const server = await new Promise(resolve => {
        const running = app.listen(0, "127.0.0.1", () => resolve(running));
    });
    const base = `http://127.0.0.1:${server.address().port}/mcp`;
    const sessions = [],
        streams = [];
    async function rpc(token, session, method, params = {}) {
        const response = await fetch(base, {
            method: "POST",
            headers: {
                Authorization: "Bearer " + token,
                Accept: "application/json, text/event-stream",
                "Content-Type": "application/json",
                ...(session && { "mcp-session-id": session }),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(5000),
        });
        return { response, body: await response.json() };
    }
    async function initialize(token) {
        const result = await rpc(token, undefined, "initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
        });
        assert.equal(result.body.result.capabilities.resources.subscribe, true);
        const session = result.response.headers.get("mcp-session-id");
        assert.ok(session);
        sessions.push({ token, session });
        return session;
    }
    async function stream(token, session) {
        const stop = new AbortController();
        const response = await fetch(base, {
            headers: { Authorization: "Bearer " + token, Accept: "text/event-stream", "mcp-session-id": session },
            signal: stop.signal,
        });
        assert.equal(response.status, 200);
        const rows = [],
            arrived = Promise.withResolvers();
        const waiters = [];
        const reading = consumeResourceEvents(
            response,
            uri => {
                rows.push(uri);
                arrived.resolve(uri);
                for (const waiter of waiters.splice(0)) waiter.resolve(uri);
            },
            { signal: stop.signal }
        ).catch(() => {});
        const result = {
            stop,
            rows,
            arrived,
            reading,
            next: () => {
                const waiter = Promise.withResolvers();
                waiters.push(waiter);
                return waiter.promise;
            },
        };
        streams.push(result);
        return result;
    }
    function emit(uri) {
        for (const source of sources) if (source.uris.has(uri)) source.updated(uri);
    }
    try {
        const a = await initialize("A"),
            b = await initialize("B");
        const sa = await stream("A", a),
            sb = await stream("B", b);
        const personal = "ladybird://console/tab/1",
            work = "ladybird://console/tab/2";
        assert.deepEqual((await rpc("A", a, "resources/subscribe", { uri: personal })).body.result, {});
        assert.deepEqual((await rpc("B", b, "resources/subscribe", { uri: work })).body.result, {});
        const denied = await rpc("B", a, "resources/subscribe", { uri: personal });
        assert.equal(denied.response.status, 404);
        const duplicate = await fetch(base, {
            headers: { Authorization: "Bearer A", Accept: "text/event-stream", "mcp-session-id": a },
            signal: AbortSignal.timeout(3000),
        });
        assert.equal(duplicate.status, 409);
        await duplicate.body.cancel();
        value++;
        emit(personal);
        emit(work);
        assert.equal(
            await Promise.race([
                sa.arrived.promise,
                new Promise((_, reject) => setTimeout(() => reject(new Error("SSE A missing")), 2000)),
            ]),
            personal
        );
        assert.equal(await sb.arrived.promise, work);
        assert.deepEqual(sa.rows, [personal]);
        assert.deepEqual(sb.rows, [work]);
        await rpc("A", a, "resources/unsubscribe", { uri: personal });
        revoked = true;
        assert.ok((await rpc("A", a, "resources/subscribe", { uri: personal })).body.error);
        const deletion = await fetch(base, {
            method: "DELETE",
            headers: { Authorization: "Bearer A", "mcp-session-id": a },
        });
        assert.equal(deletion.status, 200);
        await deletion.body?.cancel();
        assert.deepEqual((await rpc("B", b, "resources/subscribe", { uri: work })).body.result, {});
        // The SDK queue is bounded per GET. Renewal must invalidate the current
        // state even if its last delivery before EOF could not be confirmed.
        for (let index = 1; index < 128; index++) {
            const next = sb.next();
            value++;
            emit(work);
            await next;
        }
        assert.equal(sb.rows.length, 128);
        value++;
        emit(work);
        await sb.reading;
        const renewed = await stream("B", b);
        assert.equal(await renewed.arrived.promise, work);
        assert.deepEqual(renewed.rows, [work]);
    } finally {
        for (const stream of streams) stream.stop.abort();
        for (const { token, session } of sessions) {
            const response = await fetch(base, {
                method: "DELETE",
                headers: { Authorization: "Bearer " + token, "mcp-session-id": session },
            });
            await response.body?.cancel();
        }
        await Promise.all(streams.map(s => s.reading));
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
