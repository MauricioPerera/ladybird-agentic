import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerNativeTools } from "../dot-native-tools.mjs";
import { requestNative } from "../dot-native-tools.mjs";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("native control denials reach the actual SDK client as distinct safe protocol errors", async t => {
    let denial;
    const mcp = new McpServer({ name: "native-errors-test", version: "1" });
    registerNativeTools(
        mcp,
        auth => auth.owner,
        () => {},
        async (_owner, method) =>
            method === "tools/list"
                ? { tools: [{ name: "fixture", inputSchema: { type: "object" } }] }
                : denial === undefined
                  ? { content: [{ type: "text", text: "OK" }] }
                  : { isError: true, content: [{ type: "text", text: denial }] }
    );
    // In-memory transport is the real SDK framing/handler contract, not a browser.
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    const send = clientWire.send.bind(clientWire);
    clientWire.send = (message, options) => send(message, { ...options, authInfo: { owner: "operator" } });
    const client = new Client({ name: "actual-sdk", version: "1" });
    await Promise.all([mcp.connect(serverWire), client.connect(clientWire)]);
    t.after(async () => {
        await client.close();
        await mcp.close();
    });
    for (const [message, reason, code] of [
        ["Agent permission target tab is unavailable", "target_unavailable", -32021],
        [
            "File access requires an A2F-approved documents permission for this profile/page",
            "documents_permission_required",
            -32020,
        ],
        [
            "Browser administration requires an A2F-approved administration permission",
            "administration_permission_required",
            -32020,
        ],
        ["MCP agent is paused by user (resume via MCPBanner)", "agent_paused", -32022],
        ["secret: fixture-private-document-and-token", "native_operation_rejected", -32023],
    ]) {
        denial = message;
        await assert.rejects(client.callTool({ name: "fixture", arguments: {} }), error => {
            assert.equal(error.code, code);
            assert.equal(error.data.reason, reason);
            assert.equal(error.data.retryable, false);
            assert.equal(typeof error.data.next_action, "string");
            assert.doesNotMatch(JSON.stringify(error), /fixture-private-document-and-token/);
            return true;
        });
    }
    denial = undefined;
    assert.equal((await client.callTool({ name: "fixture" })).content[0].text, "OK");
});
test("actual native socket protocol errors cannot reflect upstream secrets into the client", async t => {
    const path =
        process.platform === "win32"
            ? `\\\\.\\pipe\\native-error-${randomUUID()}`
            : join(tmpdir(), `native-error-${randomUUID()}.sock`);
    const server = createServer(socket =>
        socket.once("data", () =>
            socket.end(
                JSON.stringify({
                    error: {
                        code: -32602,
                        message: "private-token-and-document",
                        data: { secret: "private-token-and-document" },
                    },
                }) + "\n"
            )
        )
    );
    await new Promise(resolve => server.listen(path, resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    await assert.rejects(requestNative("operator", "tools/call", {}, undefined, path), error => {
        assert.equal(error.code, -32602);
        assert.equal(error.data.reason, "native_invalid_arguments");
        assert.doesNotMatch(String(error) + JSON.stringify(error.data), /private-token-and-document/);
        return true;
    });
});
