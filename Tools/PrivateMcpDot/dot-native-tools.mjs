import { authenticatedReviewClient, sensitiveNativeTools } from "./native-review-dispatch.mjs";
import { createConnection } from "node:net";
import { workflowSkills } from "./native-workflow-skills.mjs";
import { nativeProtocolError, nativeToolResult } from "./native-tool-errors.mjs";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export function requestNative(
    owner,
    method,
    params = {},
    trustedClientKey,
    socketPath = "/run/ladybird-whatsapp-tools.sock"
) {
    return new Promise((resolve, reject) => {
        const socket = createConnection(socketPath);
        let response = "";
        socket.setEncoding("utf8");
        socket.setTimeout(135_000);
        socket.on("timeout", () => socket.destroy(new Error("Ladybird agotó el tiempo de espera.")));
        socket.on("error", () =>
            reject(
                new McpError(-32024, "El MCP nativo no está disponible o agotó su tiempo de espera.", {
                    reason: "native_transport_unavailable",
                    next_action: "check_native_connection",
                    retryable: false,
                })
            )
        );
        socket.on("connect", () =>
            socket.write(
                JSON.stringify({
                    owner,
                    action: "native_mcp",
                    method,
                    params,
                    ...(trustedClientKey && { clientKey: trustedClientKey }),
                }) + "\n"
            )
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
                    reject(nativeProtocolError(reply.error));
                } else {
                    resolve(reply.result);
                }
            } catch {
                reject(
                    new McpError(-32024, "La respuesta del MCP nativo no cumple el protocolo esperado.", {
                        reason: "native_response_invalid",
                        next_action: "check_native_connection",
                        retryable: false,
                    })
                );
            }
            socket.destroy();
        });
        socket.on("end", () =>
            reject(
                new McpError(-32024, "La conexión nativa terminó sin una respuesta completa.", {
                    reason: "native_response_incomplete",
                    next_action: "check_native_connection",
                    retryable: false,
                })
            )
        );
    });
}

// Capture the SDK's public handlers while the existing tools register, then compose
// native discovery and execution with those handlers. The native JSON Schemas and
// Successful CallToolResult (including images/security envelopes) passes unchanged.
// Native control denials use safe typed protocol errors understood by this host.
export function registerNativeTools(mcp, accountFromAuth, registerExisting, request = requestNative, resources) {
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
    server.registerCapabilities?.({
        tools: { listChanged: false },
        resources: { listChanged: false, ...(resources && { subscribe: true }) },
        extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
    });
    if (resources) {
        for (const [method, action] of [
            ["resources/subscribe", "subscribe"],
            ["resources/unsubscribe", "unsubscribe"],
        ]) {
            server.setRequestHandler(
                z.object({ method: z.literal(method), params: z.object({ uri: z.string().min(1).max(512) }) }),
                async (input, ctx) => {
                    authorized(ctx);
                    try {
                        return await resources[action](input.params.uri);
                    } catch {
                        throw new McpError(
                            ErrorCode.InvalidParams,
                            "La suscripción requiere un stream conectado y un recurso permitido en su ámbito actual."
                        );
                    }
                }
            );
        }
    }
    // Preserve Ladybird's Skills extension and Resources protocol, including
    // its manifests, digests, pagination, errors and native access checks.
    for (const method of [
        "skills/list",
        "skills/get",
        "resources/list",
        "resources/templates/list",
        "resources/read",
        "resources/directory/read",
    ]) {
        server.setRequestHandler(
            z.object({ method: z.literal(method), params: z.record(z.string(), z.unknown()).optional() }),
            (input, ctx) => request(authorized(ctx), method, input.params ?? {})
        );
    }
    server.setRequestHandler(z.object({ method: z.literal("server/discover") }), async (_input, ctx) => {
        const result = await request(authorized(ctx), "server/discover", {});
        const extensions = { ...result.capabilities?.extensions };
        delete extensions["io.ladybird/resource-streams"];
        return {
            ...result,
            capabilities: {
                ...result.capabilities,
                extensions,
                resources: { listChanged: false, ...(resources && { subscribe: true }) },
                events: {},
            },
        };
    });
    async function catalogue(owner) {
        const tools = [];
        const cursors = new Set();
        let cursor;
        do {
            const page = await request(owner, "tools/list", cursor ? { cursor } : {});
            if (!Array.isArray(page?.tools)) throw new McpError(ErrorCode.InternalError, "Catálogo nativo incompleto.");
            tools.push(...page.tools);
            cursor = page.nextCursor;
            if (cursor && cursors.has(cursor))
                throw new McpError(ErrorCode.InternalError, "Paginación nativa inválida.");
            cursors.add(cursor);
        } while (cursor);
        return { tools };
    }
    server.setRequestHandler(ListToolsRequestSchema, async (input, ctx) => {
        const owner = authorized(ctx);
        const native = await catalogue(owner);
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
        const catalog = await catalogue(owner);
        if (catalog.tools.some(tool => tool.name === input.params.name)) {
            return nativeToolResult(
                await request(
                    owner,
                    "tools/call",
                    input.params,
                    sensitiveNativeTools.has(input.params.name) && ctx.authInfo?.token && ctx.authInfo?.clientId
                        ? authenticatedReviewClient(owner, ctx.authInfo)
                        : undefined
                )
            );
        }
        if (workflowSkills.has(input.params.name)) {
            throw new McpError(
                ErrorCode.InvalidParams,
                "Esta operación se realiza con read_skill(name: '" +
                    workflowSkills.get(input.params.name) +
                    "') y las herramientas nativas."
            );
        }
        if (handlers.has("tools/call")) return handlers.get("tools/call")(input, ctx);
        throw new McpError(ErrorCode.InvalidParams, "Herramienta desconocida.");
    });
}
