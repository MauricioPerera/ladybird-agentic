import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { registerNativeTools } from "../dot-native-tools.mjs";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

test("native schemas, arguments and images pass unchanged; denials use safe protocol errors with OAuth", async () => {
    const handlers = new Map();
    const mcp = {
        server: {
            setRequestHandler(schema, handler) {
                handlers.set(schema.shape.method.value, handler);
            },
        },
    };
    const schema = {
        name: "click",
        inputSchema: { type: "object", properties: { tab_id: { type: "integer" } }, required: ["tab_id"] },
    };
    const image = {
        content: [
            { type: "image", mimeType: "image/png", data: "fixture" },
            { type: "text", text: "security envelope" },
        ],
    };
    const calls = [];
    const request = async (owner, method, params) => {
        assert.equal(owner, "owner");
        if (method === "tools/list") return { tools: [schema] };
        calls.push(params);
        return params.arguments.tab_id === 7
            ? image
            : { isError: true, content: [{ type: "text", text: "Blocked by profile policy" }] };
    };
    registerNativeTools(
        mcp,
        auth => auth.account,
        () => {
            mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
                tools: [{ name: "click" }, { name: "read_linkedin_feed" }, { name: "custom_pdf" }],
            }));
            mcp.server.setRequestHandler(CallToolRequestSchema, () => ({
                content: [{ type: "text", text: "custom" }],
            }));
        },
        request
    );
    const ctx = { authInfo: { account: "owner" } };
    const list = await handlers.get("tools/list")({}, ctx);
    assert.deepEqual(list.tools, [schema, { name: "custom_pdf" }]);
    await assert.rejects(
        () => handlers.get("tools/call")({ params: { name: "read_linkedin_feed" } }, ctx),
        /linkedin-feed-native/
    );
    const input = { params: { name: "click", arguments: { tab_id: 7, ref: "@e2" } } };
    assert.deepEqual(await handlers.get("tools/call")(input, ctx), image);
    assert.deepEqual(calls[0], input.params);
    await assert.rejects(
        handlers.get("tools/call")({ params: { name: "click", arguments: { tab_id: 8 } } }, ctx),
        error => error.data.reason === "native_operation_rejected" && error.data.retryable === false
    );
    assert.equal((await handlers.get("tools/call")({ params: { name: "custom_pdf" } }, ctx)).content[0].text, "custom");
    await assert.rejects(() => handlers.get("tools/list")({}, {}), /cuenta autorizada/);
    await assert.rejects(() => handlers.get("tools/call")(input, {}), /cuenta autorizada/);
});

test("every native declaration is discoverable and callable across catalogue pages; outages are explicit", async () => {
    const source = readFileSync(new URL("../../../Libraries/LibMCP/MCPServer.cpp", import.meta.url), "utf8");
    const names = [...source.matchAll(/make_tool_schema\(\s*"([a-z_]+)"sv/g)].map(match => match[1]);
    const schemas = names.map(name => ({
        name,
        description: name,
        inputSchema: { type: "object", additionalProperties: false },
    }));
    const handlers = new Map();
    const mcp = {
        server: { setRequestHandler: (schema, handler) => handlers.set(schema.shape.method.value, handler) },
    };
    let unavailable = false;
    const calls = [];
    registerNativeTools(
        mcp,
        () => "owner",
        () => {},
        async (_owner, method, params) => {
            if (unavailable) throw new Error("native unavailable");
            if (method === "tools/list") {
                const offset = Number(params.cursor ?? 0);
                return {
                    tools: schemas.slice(offset, offset + 20),
                    ...(offset + 20 < schemas.length ? { nextCursor: String(offset + 20) } : {}),
                };
            }
            calls.push(params);
            return { content: [{ type: "text", text: params.name }] };
        }
    );
    const ctx = { authInfo: {} };
    assert.deepEqual((await handlers.get("tools/list")({}, ctx)).tools, schemas);
    for (const name of names) {
        const params = { name, arguments: {} };
        assert.equal((await handlers.get("tools/call")({ params }, ctx)).content[0].text, name);
        assert.deepEqual(calls.at(-1), params);
    }
    unavailable = true;
    await assert.rejects(() => handlers.get("tools/list")({}, ctx), /native unavailable/);
});

test("native Skills and Resources protocols expose manifests without requiring any tool call", async () => {
    const handlers = new Map();
    const capabilities = [];
    const mcp = {
        server: {
            setRequestHandler: (schema, handler) => handlers.set(schema.shape.method.value, handler),
            registerCapabilities: value => capabilities.push(value),
        },
    };
    const results = {
        "skills/list": { skills: [{ uri: "skill://fixture/SKILL.md", name: "fixture" }], nextCursor: "next" },
        "skills/get": {
            uri: "skill://fixture/SKILL.md",
            resources: [{ uri: "skill://fixture/SKILL.md", digest: "sha256:fixture", size: 20 }],
        },
        "resources/list": { resources: [{ uri: "skill://fixture/SKILL.md" }] },
        "resources/read": {
            contents: [{ uri: "skill://fixture/SKILL.md", mimeType: "text/markdown", text: "---\nname: fixture\n---" }],
        },
        "resources/directory/read": { entries: [{ name: "SKILL.md" }] },
        "server/discover": {
            capabilities: {
                tools: {},
                resources: { subscribe: true },
                extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
            },
        },
    };
    registerNativeTools(
        mcp,
        auth => auth.account,
        () => {},
        async (owner, method, params) => {
            assert.equal(owner, "owner");
            assert.notEqual(method, "tools/call");
            assert.deepEqual(params, method === "server/discover" ? {} : { uri: "skill://fixture/SKILL.md" });
            return results[method];
        }
    );
    assert.equal(capabilities[0].extensions["io.modelcontextprotocol/skills"].directoryRead, true);
    for (const method of Object.keys(results)) {
        const input = { params: { uri: "skill://fixture/SKILL.md" } };
        const response = await handlers.get(method)(input, { authInfo: { account: "owner" } });
        if (method !== "server/discover") assert.deepEqual(response, results[method]);
        else {
            assert.equal(response.capabilities.extensions["io.modelcontextprotocol/skills"].directoryRead, true);
            assert.equal(response.capabilities.resources.subscribe, undefined);
        }
        await assert.rejects(async () => handlers.get(method)(input, {}), /cuenta autorizada/);
    }
});

test("the SDK negotiates native Skills capabilities and transports their resources without tools", async () => {
    const mcp = new McpServer({ name: "fixture", version: "1" });
    const client = new Client({ name: "new-user-agent", version: "1" });
    registerNativeTools(
        mcp,
        () => "owner",
        () => {},
        async (_owner, method) => {
            assert.notEqual(method, "tools/call");
            return method === "skills/list"
                ? { skills: [{ name: "fixture", uri: "skill://fixture/SKILL.md" }] }
                : { contents: [{ uri: "skill://fixture/SKILL.md", text: "generic instructions" }] };
        }
    );
    const [host, server] = InMemoryTransport.createLinkedPair();
    const send = host.send.bind(host);
    host.send = (message, options) =>
        send(message, { ...options, authInfo: { token: "fixture", clientId: "fixture", scopes: [] } });
    try {
        await mcp.connect(server);
        await client.connect(host);
        const capabilities = client.getServerCapabilities();
        assert.ok(capabilities.resources);
        assert.equal(capabilities.extensions["io.modelcontextprotocol/skills"].directoryRead, true);
        const result = await client.request(
            { method: "skills/list", params: {} },
            z.object({ skills: z.array(z.object({ uri: z.string() })) })
        );
        assert.equal(result.skills[0].uri, "skill://fixture/SKILL.md");
        assert.equal(
            (await client.readResource({ uri: result.skills[0].uri })).contents[0].text,
            "generic instructions"
        );
    } finally {
        await client.close();
        await mcp.close();
    }
});
