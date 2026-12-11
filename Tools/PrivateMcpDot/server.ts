import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { connectorInstructions } from "./connector-instructions.mjs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { registerBrowserPermissions } from "./browser-permissions-router.ts";
import { registerNativeTools, requestNative } from "./dot-native-tools.mjs";
import { mcpResourceHttp, resourceBackend } from "./mcp-resource-http.mjs";
import { registerTabReview } from "./dot-tab-review.ts";
import { createPdfEvents } from "./dot-pdf-event.ts";
import { whatsappProfiles } from "./dot-whatsapp-profiles.mjs";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createDemoAuth, demoAccount, demoScope } from "./dot-demo-auth.ts";
import { registerMcpEvents } from "./mcp-events.ts";
import { createEventDelivery, createEventDeliveryApp } from "./event-delivery.ts";
import { registerLadybirdChatTools, requestDirectory } from "./dot-whatsapp-tools.ts";
import { registerPublishedAttachmentAccess } from "./published-attachment-router.ts";
import { createResourceEventSource, resourceClientActive } from "./resource-event-source.mjs";

// Capture once when this process loads the module. An old process must not
// attest a newly copied manifest by reading it dynamically on every request.
let runtimeRelease: string | undefined;
try {
    runtimeRelease = createHash("sha256")
        .update(readFileSync(new URL("./reference-manifest.json", import.meta.url)))
        .digest("hex");
} catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

export function createConnector(
    db: DatabaseSync,
    origin: URL,
    password: string,
    delivery = createEventDelivery(db),
    accountId = demoAccount,
    pdfEvents?: ReturnType<typeof createPdfEvents>,
    directoryRequest = requestDirectory,
    nativeSocketPath = "/run/ladybird-whatsapp-tools.sock"
) {
    const app = express();
    app.disable("x-powered-by");
    app.set("trust proxy", "loopback");
    const resource = new URL("/mcp", origin);
    const { provider, consent, permissions } = createDemoAuth(db, resource, password, accountId);
    const owner = (auth: AuthInfo) => (auth.extra?.accountId === accountId ? accountId : undefined);
    const native = (account: string, method: string, params: Record<string, unknown> = {}, clientKey?: string) =>
        requestNative(account, method, params, clientKey, nativeSocketPath);
    const backend = resourceBackend(accountId, directoryRequest, native, permissions, nativeSocketPath);
    const resourceEvents = createResourceEventSource({
        db,
        owner: accountId,
        backend,
        delivery,
        permissions,
        profileExists: async (id: string) => {
            const reply = await native(accountId, "tools/call", { name: "list_containers", arguments: {} });
            if (reply?.isError) return false;
            const value = reply.structuredContent ?? JSON.parse(reply.content[0].text);
            return (
                value.containers?.some(
                    (profile: { id: string; mcp_allowed?: boolean }) =>
                        profile.id === id && profile.mcp_allowed !== false
                ) === true
            );
        },
        clientActive: (clientId: string) => resourceClientActive(db, resource.href, clientId),
    });
    void resourceEvents.reconcile().catch(() => console.info("resource-events.restore_unavailable"));
    pdfEvents?.registerPublic(app);
    registerPublishedAttachmentAccess(app, accountId, directoryRequest, delivery);

    app.get("/healthz", (_req, res) => {
        res.json({ ok: true, ...(runtimeRelease && { release: runtimeRelease }) });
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

    const createMcp = (resources?: {
        subscribe: (uri: string) => Promise<object>;
        unsubscribe: (uri: string) => Promise<object>;
    }) => {
        const mcp = new McpServer(
            { name: "ladybird-private-mcp", version: "0.1.0" },
            { instructions: connectorInstructions }
        );
        registerNativeTools(
            mcp,
            owner,
            () => {
                if (permissions) registerBrowserPermissions(mcp, owner, permissions);
                registerMcpEvents(
                    mcp,
                    db,
                    owner,
                    delivery,
                    async (account, scope, registration) => {
                        if (scope?.operationId) {
                            if (!registration) throw new Error("Verified operation callback required");
                            const bound = await directoryRequest({
                                owner: account,
                                action: "native_review_bind",
                                operationId: scope.operationId,
                                client_key: registration.clientKey,
                                // Bind only the exact server-validated operation scope.
                                registration: { ...registration, containerId: scope.containerId, topic: scope.topic },
                            });
                            if (bound.bound !== registration.active)
                                throw new Error("Native review callback was not bound");
                            return;
                        }
                        const applied = await directoryRequest({
                            owner: account,
                            action: "refresh_delivery",
                            ...scope,
                        });
                        if (applied.refreshed !== true)
                            throw new Error("The event source did not acknowledge listener reconciliation");
                    },
                    account => directoryRequest({ owner: account, action: "delivery_info" }),
                    async (account, scope) => {
                        if (!scope.chatId) return;
                        const found = await directoryRequest({
                            owner: account,
                            action: "resolve_chat",
                            containerId: scope.containerId,
                            chatId: scope.chatId,
                        });
                        const selected = found.subscription as { id?: string; isSelf?: boolean } | undefined;
                        if (selected?.id !== scope.chatId || (scope.self && !selected.isSelf))
                            throw new McpError(
                                ErrorCode.InvalidParams,
                                "El filtro no corresponde a una conversación disponible de ese perfil o no es su chat propio."
                            );
                    },
                    resourceEvents
                );
                registerLadybirdChatTools(mcp, owner, permissions, directoryRequest);
                if (process.env.LADYBIRD_TAB_REVIEW !== "0") registerTabReview(mcp, owner);
            },
            native,
            resources
        );
        return mcp;
    };
    app.all(
        "/mcp",
        express.json({ limit: "4mb" }),
        mcpResourceHttp({
            create: createMcp,
            owner,
            verify: (token: string) => provider.verifyAccessToken(token),
            backend,
        })
    );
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
        throw new Error(
            "Set LADYBIRD_DOT_OWNER to a local operator identifier (1–64 letters, digits, dots, dashes or underscores)"
        );
    }
    const db = new DatabaseSync("/var/lib/codex-webhook/events.sqlite");
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
    const delivery = createEventDelivery(db);
    const runtime = process.env.RUNTIME_DIRECTORY;
    const profiles = whatsappProfiles();
    const pdfEvents = runtime
        ? createPdfEvents(origin, join(runtime, "pdf-links"), password, delivery, profiles)
        : undefined;
    if (process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === "1") {
        createEventDeliveryApp(delivery, pdfEvents).listen({ fd: 3 });
    }
    createConnector(db, origin, password, delivery, accountId, pdfEvents).listen(8791, "127.0.0.1");
}
