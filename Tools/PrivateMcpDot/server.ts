import { join } from "node:path";
import { createPdfEvents } from "./dot-pdf-event.ts";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createDemoAuth, demoAccount, demoScope } from "./dot-demo-auth.ts";
import { registerMcpEvents } from "./mcp-events.ts";
import { createEventDelivery, createEventDeliveryApp } from "./event-delivery.ts";
import { registerLadybirdChatTools } from "./dot-whatsapp-tools.ts";

export function createConnector(
    db: DatabaseSync,
    origin: URL,
    password: string,
    delivery = createEventDelivery(db),
    accountId = demoAccount,
    pdfEvents?: ReturnType<typeof createPdfEvents>
) {
    const app = express();
    app.disable("x-powered-by");
    app.set("trust proxy", "loopback");
    const resource = new URL("/mcp", origin);
    const { provider, consent } = createDemoAuth(db, resource, password, accountId);
    const owner = (auth: AuthInfo) => (auth.extra?.accountId === accountId ? accountId : undefined);
    pdfEvents?.registerPublic(app);

    app.get("/healthz", (_req, res) => {
        res.json({ ok: true });
    });
    app.use(
        mcpAuthRouter({
            provider,
            issuerUrl: origin,
            resourceServerUrl: resource,
            scopesSupported: [demoScope],
            resourceName: "Ladybird Private MCP",
            clientRegistrationOptions: { clientIdGeneration: false },
        })
    );
    app.use(consent);
    app.use(
        "/mcp",
        requireBearerAuth({
            verifier: provider,
            requiredScopes: [demoScope],
            expectedResource: resource,
            resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
        })
    );

    app.post("/mcp", express.json({ limit: "64kb" }), async (req, res) => {
        const mcp = new McpServer({ name: "ladybird-private-mcp", version: "0.1.0" });
        registerMcpEvents(mcp, db, owner, delivery.revoke);
        registerLadybirdChatTools(mcp, owner);
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        res.once("close", () => {
            void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, req.body);
    });
    app.all("/mcp", (_req, res) => {
        res.set("Allow", "POST").sendStatus(405);
    });
    return app;
}

if (import.meta.main) {
    const publicUrl = process.env.LADYBIRD_PUBLIC_ORIGIN ?? "";
    const origin = new URL(publicUrl);
    if (origin.protocol !== "https:" || publicUrl !== `https://${origin.hostname}`) {
        throw new Error("Set LADYBIRD_PUBLIC_ORIGIN to an HTTPS hostname without a path or port");
    }
    const password = process.env.MCP_DEMO_PASSWORD;
    if (!password || !/^[A-Za-z0-9_-]{43}$/.test(password)) {
        throw new Error("Set MCP_DEMO_PASSWORD to 32 random bytes encoded as base64url");
    }
    const accountId = process.env.LADYBIRD_DOT_OWNER ?? demoAccount;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(accountId)) {
        throw new Error("Set LADYBIRD_DOT_OWNER to a local operator identifier (1–64 letters, digits, dots, dashes or underscores)");
    }
    const db = new DatabaseSync("/var/lib/codex-webhook/events.sqlite");
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
    const delivery = createEventDelivery(db);
    const runtime = process.env.RUNTIME_DIRECTORY;
    const pdfSince = Number(process.env.LADYBIRD_DOT_SELF_PDF_NOT_BEFORE ?? 0);
    if (!Number.isSafeInteger(pdfSince) || pdfSince < 0) {
        throw new Error("LADYBIRD_DOT_SELF_PDF_NOT_BEFORE must be a Unix timestamp in seconds, or 0 to disable");
    }
    const pdfEvents = runtime && pdfSince ? createPdfEvents(origin, join(runtime, "pdf-links"), password, delivery, pdfSince) : undefined;
    if (process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === "1") {
        createEventDeliveryApp(delivery, pdfEvents).listen({ fd: 3 });
    }
    createConnector(db, origin, password, delivery, accountId, pdfEvents).listen(8791, "127.0.0.1");
}
