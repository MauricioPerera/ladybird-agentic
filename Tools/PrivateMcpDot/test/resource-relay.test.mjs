import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import { createServer as socketServer } from "node:net";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNativeResourceRelay } from "../native-resource-relay.mjs";
import { resourceWire } from "../native-resource-client.mjs";

test("real HTTP/Unix resource transport survives idle headers timeout, isolates consumers and cleans up", async () => {
    const streams = new Map(),
        interests = new Map(),
        closed = new Map();
    let calls = 0;
    const native = httpServer(async (req, res) => {
        assert.equal(req.url, "/mcp");
        assert.equal(req.headers.authorization, "Bearer synthetic-native-agent");
        const consumer = req.headers["x-ladybird-resource-consumer"];
        if (req.method === "GET") {
            streams.set(consumer, res);
            interests.set(consumer, new Set());
            const done = Promise.withResolvers();
            closed.set(consumer, done);
            res.writeHead(200, {
                "content-type": "text/event-stream",
                "Mcp-Session-Id": "11111111-1111-4111-8111-111111111111",
            });
            res.write(": connected\n\n");
            res.once("close", () => {
                streams.delete(consumer);
                interests.delete(consumer);
                done.resolve();
            });
            return;
        }
        calls++;
        let body = "";
        for await (const bytes of req) body += bytes;
        const request = JSON.parse(body);
        let result = {};
        if (request.method === "server/discover")
            result = { capabilities: { extensions: { "io.ladybird/resource-streams": { version: 1 } } } };
        else {
            assert.ok(streams.has(consumer));
            assert.ok(["resources/subscribe", "resources/unsubscribe"].includes(request.method));
            if (request.method === "resources/subscribe") interests.get(consumer).add(request.params.uri);
            else interests.get(consumer).delete(request.params.uri);
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result })
        );
    });
    await new Promise(resolve => native.listen(0, "127.0.0.1", resolve));
    const relay = createNativeResourceRelay({
        origin: `http://127.0.0.1:${native.address().port}/mcp`,
        credential: () => "synthetic-native-agent",
    });
    const path =
        process.platform === "win32"
            ? `\\\\.\\pipe\\ladybird-resource-${randomUUID()}`
            : join(tmpdir(), `lb-resource-${randomUUID()}.sock`);
    const peer = socketServer(socket => {
        socket.once("data", body => {
            const request = JSON.parse(body);
            assert.equal(request.owner, "synthetic-owner");
            assert.equal(request.action, "native_resources_open");
            void relay.open(socket).catch(() => socket.destroy());
        });
    });
    await new Promise(resolve => peer.listen(path, resolve));
    const request = input => relay.change(input.channel, input.method, input.uri);
    const open = resourceWire("synthetic-owner", request, path);
    const aRows = [],
        bRows = [],
        event = Promise.withResolvers();
    let a, b;
    try {
        a = await open(
            uri => aRows.push(uri),
            () => {}
        );
        b = await open(
            uri => {
                bRows.push(uri);
                event.resolve();
            },
            () => {}
        );
        const uri = "ladybird://console/tab/7";
        await a.change("resources/subscribe", uri);
        await b.change("resources/subscribe", uri);
        await a.change("resources/unsubscribe", uri);
        const before = calls;
        // One event generated after a deliberately idle period. No repeated
        // fetch/read timer is permitted while waiting for it.
        const produce = setTimeout(() => {
            for (const [consumer, stream] of streams)
                if (interests.get(consumer).has(uri))
                    stream.write(
                        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } })}\n\n`
                    );
        }, 10_100);
        try {
            await event.promise;
        } finally {
            clearTimeout(produce);
        }
        assert.equal(calls, before);
        assert.deepEqual(aRows, []);
        assert.deepEqual(bRows, [uri]);
        const aConsumer = [...streams.keys()][0];
        a.close();
        await closed.get(aConsumer).promise;
        assert.equal(streams.size, 1);
        await b.change("resources/unsubscribe", uri);
    } finally {
        a?.close();
        b?.close();
        relay.close();
        for (const stream of streams.values()) stream.destroy();
        await Promise.all([new Promise(resolve => peer.close(resolve)), new Promise(resolve => native.close(resolve))]);
    }
});
