import assert from "node:assert/strict";
import { test } from "node:test";
import { registerNativeTools } from "../dot-native-tools.mjs";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

test("native schemas, arguments, image outputs and native denials pass unchanged with OAuth", async () => {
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
    assert.equal(
        (await handlers.get("tools/call")({ params: { name: "click", arguments: { tab_id: 8 } } }, ctx)).isError,
        true
    );
    assert.equal((await handlers.get("tools/call")({ params: { name: "custom_pdf" } }, ctx)).content[0].text, "custom");
    await assert.rejects(() => handlers.get("tools/list")({}, {}), /cuenta autorizada/);
    await assert.rejects(() => handlers.get("tools/call")(input, {}), /cuenta autorizada/);
});
