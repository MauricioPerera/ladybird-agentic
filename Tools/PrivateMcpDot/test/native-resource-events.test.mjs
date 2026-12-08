import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { consumeResourceEvents, createResourceWorkQueue } from "../native-resource-events.mjs";

test("the actual forwarder captures a page event and delivers its text once without idle scans or opening a chat", async () => {
    const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--experimental-vm-modules", fileURLToPath(new URL("./fixtures/push-forwarder.mjs", import.meta.url))],
        { timeout: 15_000, env: { ...process.env, LADYBIRD_PERMISSIONS_FILE: "" } }
    );
    assert.match(stdout, /push-forwarder-contract: delivered once/);
});

function streamResponse(chunks) {
    return new Response(
        new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
                controller.close();
            },
        }),
        { headers: { "content-type": "text/event-stream" } }
    );
}

test("native SSE wakes work only on a complete resource notification, including split UTF-8 and CRLF", async () => {
    const uri = "ladybird://console/tab/42";
    const rpc = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri, note: "señal" },
    });
    const bytes = Buffer.from(": connected\r\n\r\ndata: " + rpc + "\r\n\r\n");
    const found = [];
    await assert.rejects(
        consumeResourceEvents(streamResponse([...bytes].map(byte => Buffer.from([byte]))), value => found.push(value)),
        /stream closed/
    );
    assert.deepEqual(found, [uri]);
    await assert.rejects(
        consumeResourceEvents(streamResponse([": heartbeat\n\n"]), () => assert.fail("No resource was updated")),
        /stream closed/
    );
});

test("malformed, oversized or non-SSE native responses fail without dispatching page data", async () => {
    const unexpected = () => assert.fail("Invalid input must not trigger a read");
    await assert.rejects(consumeResourceEvents(streamResponse(["data: not-json\n\n"]), unexpected), SyntaxError);
    await assert.rejects(
        consumeResourceEvents(streamResponse(["data: " + "a".repeat(80)]), unexpected, { maxFrameBytes: 32 }),
        /exceeds/
    );
    await assert.rejects(consumeResourceEvents(new Response("{}"), unexpected), /did not open/);
});

test("event-triggered reads coalesce bursts and cannot create their own scan loop", async () => {
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    const batches = [];
    const queue = createResourceWorkQueue(async resources => {
        batches.push(resources);
        if (batches.length === 1) await gate;
    });
    const first = queue.signal("tab/1");
    await Promise.resolve();
    queue.signal("tab/2");
    queue.signal("tab/2");
    queue.signal("tab/3");
    release();
    await first;
    assert.deepEqual(batches, [["tab/1"], ["tab/2", "tab/3"]]);
    await Promise.resolve();
    assert.equal(batches.length, 2);
    await queue.close();
    await assert.rejects(queue.signal("tab/4"), { name: "AbortError" });
    assert.equal(batches.length, 2);
});
