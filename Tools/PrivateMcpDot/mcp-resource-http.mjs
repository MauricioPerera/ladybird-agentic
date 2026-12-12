import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ResourceSession, resourceSnapshot, resourceWire } from "./native-resource-client.mjs";

export function resourceBackend(account, directoryRequest, nativeRequest, permissions, socketPath) {
    return {
        async available() {
            try {
                return (await directoryRequest({ owner: account, action: "native_resources_info" })).available === true;
            } catch {
                return false;
            }
        },
        open: resourceWire(account, directoryRequest, socketPath),
        snapshot: resourceSnapshot((method, params) => nativeRequest(account, method, params), permissions),
    };
}

// Lifecycle around the SDK transport, not a second SSE implementation. Clients
// without an owned-stream-capable backend retain the existing stateless path.
export function mcpResourceHttp({ create, owner, verify, backend, maxSessions = 64 }) {
    const sessions = new Map();
    const reservations = new Set();
    return async (req, res) => {
        let reservation;
        let entry;
        let created = false;
        try {
            const auth = req.auth;
            const account = auth && owner(auth);
            if (!account) return res.sendStatus(401);
            const id = req.headers["mcp-session-id"];
            entry = typeof id === "string" && sessions.get(id);
            if (id && (!entry || entry.account !== account || entry.client !== auth.clientId))
                return res.status(404).json({
                    jsonrpc: "2.0",
                    id: req.body?.id ?? null,
                    error: { code: -32001, message: "Unknown MCP session" },
                });
            if (req.method === "GET" && entry?.activeGet) return res.sendStatus(409);
            if (!entry && (req.method !== "POST" || req.body?.method !== "initialize")) {
                if (req.method !== "POST") return res.set("Allow", "POST").sendStatus(405);
                const mcp = create();
                const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
                res.once("close", () => {
                    void mcp.close();
                });
                await mcp.connect(transport);
                return transport.handleRequest(req, res, req.body);
            }
            if (!entry) {
                if (sessions.size + reservations.size >= maxSessions) return res.sendStatus(503);
                reservation = Symbol();
                reservations.add(reservation);
                const enabled = await backend.available();
                if (res.destroyed) return;
                let broker;
                const mcp = create(
                    enabled
                        ? {
                              subscribe: uri => broker.subscribe(uri),
                              unsubscribe: uri => broker.unsubscribe(uri),
                          }
                        : undefined
                );
                const transport = new StreamableHTTPServerTransport({
                    enableJsonResponse: true,
                    ...(enabled && { sessionIdGenerator: randomUUID }),
                    onsessioninitialized: sessionId => {
                        if (res.destroyed) {
                            void mcp.close();
                            return;
                        }
                        sessions.set(sessionId, entry);
                        reservations.delete(reservation);
                    },
                    onsessionclosed: async sessionId => {
                        sessions.delete(sessionId);
                        await cleanup();
                    },
                });
                entry = { account, client: auth.clientId, mcp, transport, broker: undefined, token: auth.token };
                created = true;
                async function cleanup() {
                    clearTimeout(entry.timer);
                    if (transport.sessionId) sessions.delete(transport.sessionId);
                    await broker?.close();
                }
                if (enabled) {
                    broker = new ResourceSession({
                        open: backend.open,
                        snapshot: backend.snapshot,
                        async authorized() {
                            try {
                                const current = await verify(entry.token);
                                return (
                                    owner(current) === account &&
                                    current.clientId === entry.client &&
                                    (!current.expiresAt || current.expiresAt * 1000 > Date.now())
                                );
                            } catch {
                                return false;
                            }
                        },
                        send: uri => {
                            if (
                                !entry.activeGet ||
                                ++entry.notifications > 128 ||
                                entry.response?.writableLength > 256 * 1024
                            ) {
                                broker.disconnect();
                                return false;
                            }
                            return mcp.server
                                .notification({
                                    method: "notifications/resources/updated",
                                    params: { uri },
                                })
                                .then(() => true);
                        },
                        disconnected: () => transport.closeStandaloneSSEStream(),
                        reset: () => {
                            void mcp.close();
                        },
                    });
                    entry.broker = broker;
                    transport.onclose = () => {
                        void cleanup();
                    };
                } else {
                    res.once("close", () => {
                        void mcp.close();
                    });
                }
                await mcp.connect(transport);
            }
            entry.token = auth.token;
            clearTimeout(entry.timer);
            entry.timer = setTimeout(
                () => {
                    void entry.mcp.close();
                },
                Math.max(0, (auth.expiresAt ?? Date.now() / 1000 + 1800) * 1000 - Date.now())
            );
            entry.timer.unref();
            if (req.method === "GET" && entry.broker) {
                // Start the native stream only after the SDK has installed its GET
                // stream and produced successful SSE headers. No readiness polling.
                const writeHead = res.writeHead;
                const lease = Symbol();
                res.writeHead = function (...args) {
                    const result = writeHead.apply(this, args);
                    if (this.statusCode === 200) {
                        entry.activeGet = lease;
                        entry.response = this;
                        entry.notifications = 0;
                        void entry.broker.start();
                    }
                    return result;
                };
                res.once("close", () => {
                    if (entry.activeGet !== lease) return;
                    entry.activeGet = undefined;
                    entry.response = undefined;
                    entry.broker.disconnect();
                });
            }
            return await entry.transport.handleRequest(req, res, req.body);
        } finally {
            if (reservation) reservations.delete(reservation);
            if (created && !entry.transport.sessionId) await entry.mcp.close();
        }
    };
}
