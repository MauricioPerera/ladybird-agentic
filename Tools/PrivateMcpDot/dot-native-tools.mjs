import { createConnection } from "node:net";
import { workflowSkills } from "./native-workflow-skills.mjs";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";

export function requestNative(owner, method, params = {}) {
    return new Promise((resolve, reject) => {
        const socket = createConnection("/run/ladybird-whatsapp-tools.sock");
        let response = "";
        socket.setEncoding("utf8");
        socket.setTimeout(135_000);
        socket.on("timeout", () => socket.destroy(new Error("Ladybird agotó el tiempo de espera.")));
        socket.on("error", reject);
        socket.on("connect", () =>
            socket.write(JSON.stringify({ owner, action: "native_mcp", method, params }) + "\n")
        );
        socket.on("data", chunk => {
            response += chunk;
            if (Buffer.byteLength(response) > 32 * 1024 * 1024) {
                socket.destroy(new Error("Respuesta nativa demasiado grande."));
                return;
            }
            const end = response.indexOf("\n");
            if (end < 0) return;
            try {
                const reply = JSON.parse(response.slice(0, end));
                if (reply.error) {
                    reject(
                        new McpError(
                            reply.error.code ?? ErrorCode.InternalError,
                            typeof reply.error === "string" ? reply.error : reply.error.message,
                            reply.error.data
                        )
                    );
                } else {
                    resolve(reply.result);
                }
            } catch (error) {
                reject(error);
            }
            socket.destroy();
        });
        socket.on("end", () => reject(new Error("Respuesta nativa incompleta.")));
    });
}

// Capture the SDK's public handlers while the existing tools register, then compose
// native discovery and execution with those handlers. The native JSON Schemas and
// CallToolResult (including images and security envelopes) pass through unchanged.
export function registerNativeTools(mcp, accountFromAuth, registerExisting, request = requestNative) {
    const handlers = new Map();
    const server = mcp.server;
    const setHandler = server.setRequestHandler.bind(server);
    server.setRequestHandler = (schema, handler) => {
        const method = schema.shape?.method?.value;
        if (method === "tools/list" || method === "tools/call") handlers.set(method, handler);
        return setHandler(schema, handler);
    };
    try {
        registerExisting();
    } finally {
        server.setRequestHandler = setHandler;
    }
    const authorized = ctx => {
        const owner = ctx.authInfo && accountFromAuth(ctx.authInfo);
        if (!owner) throw new McpError(ErrorCode.InvalidRequest, "Se requiere la cuenta autorizada.");
        return owner;
    };
    server.setRequestHandler(ListToolsRequestSchema, async (input, ctx) => {
        const owner = authorized(ctx);
        let native;
        try {
            native = await request(owner, "tools/list", {});
        } catch {
            native = { tools: [] };
        }
        const existing = handlers.has("tools/list") ? await handlers.get("tools/list")(input, ctx) : { tools: [] };
        const names = new Set(native.tools.map(tool => tool.name));
        return {
            tools: [
                ...native.tools,
                ...existing.tools.filter(tool => !names.has(tool.name) && !workflowSkills.has(tool.name)),
            ],
        };
    });
    server.setRequestHandler(CallToolRequestSchema, async (input, ctx) => {
        const owner = authorized(ctx);
        if (workflowSkills.has(input.params.name)) {
            throw new McpError(
                ErrorCode.InvalidParams,
                "Esta operación se realiza con read_skill(name: '" +
                    workflowSkills.get(input.params.name) +
                    "') y las herramientas nativas."
            );
        }
        if (input.params.name === "manage_browser_permissions" && handlers.has("tools/call"))
            return handlers.get("tools/call")(input, ctx);
        const catalog = await request(owner, "tools/list", {});
        if (catalog.tools.some(tool => tool.name === input.params.name)) {
            return request(owner, "tools/call", input.params);
        }
        if (handlers.has("tools/call")) return handlers.get("tools/call")(input, ctx);
        throw new McpError(ErrorCode.InvalidParams, "Herramienta desconocida.");
    });
}
