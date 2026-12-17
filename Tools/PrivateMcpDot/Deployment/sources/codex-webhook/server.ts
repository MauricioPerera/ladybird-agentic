import { createCodexWebhook, type CodexWebhookOptions } from "./codex-webhook.ts";
import { createCodexProxy } from "./codex-proxy.ts";
import { registerCodexTools, type CodexConversations } from "./codex-tools.ts";
import { registerLinkedInPublicationTools } from "./dot-linkedin-publication.ts";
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
import { createDemoAuth, demoAccount, demoScope } from "./demo-auth.ts";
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

export function createDemoApp(
    db: DatabaseSync, origin: URL, password: string,
    codexWebhook?: CodexWebhookOptions, codexProxy?: CodexConversations,
    delivery = createEventDelivery(db), accountId = demoAccount,
    pdfEvents?: ReturnType<typeof createPdfEvents>, directoryRequest = requestDirectory,
    nativeSocketPath = "/run/ladybird-whatsapp-tools.sock"
) {
    const app = express();
    app.disable("x-powered-by");
    app.set("trust proxy", "loopback");
    const resource = new URL("/mcp", origin);
    const { provider, consent, permissions } = createDemoAuth(db, resource, password, accountId);
    const codex = codexWebhook && createCodexWebhook(db, codexWebhook);
    const conversations = codexProxy ?? codex?.conversations;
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
    if (codex) app.use(codex.router);
    app.use(
        mcpAuthRouter({
            provider,
            issuerUrl: origin,
            resourceServerUrl: resource,
            scopesSupported: [demoScope],
            resourceName: "MCP Events Demo",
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
            { name: "mcp-events-demo", version: "1.0.0" },
            { instructions: connectorInstructions }
        );
        registerNativeTools(
            mcp,
            owner,
            () => {
                if (permissions) registerBrowserPermissions(mcp, owner, permissions);
                const renewSelf=registerMcpEvents(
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
                registerLadybirdChatTools(mcp, owner, permissions, directoryRequest, renewSelf);
                registerLinkedInPublicationTools(mcp, owner, permissions);
                if (conversations) registerCodexTools(mcp, owner, conversations);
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
        (req, res, next) => {
            res.once("close", () => {
                const requestId = req.body?.params?.arguments?.requestId;
                if (req.body?.method === "tools/call" && req.body.params?.name === "codex_dialogue" &&
                    typeof requestId === "string" && /^[a-f0-9-]{36}$/i.test(requestId)) {
                    console.info("codex_dialogue.response_closed", { requestId, acknowledged: res.writableFinished });
                }
            });
            next();
        },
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
  const port = Number(process.env.MCP_PORT ?? '8787');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('MCP_PORT debe ser un puerto vÃƒÂ¡lido.');
  }
  const localOrigin = `http://127.0.0.1:${port}`;
  const origin = new URL(process.env.MCP_PUBLIC_URL ?? localOrigin);
  if ((origin.protocol !== 'https:' && origin.origin !== localOrigin) || origin.href !== `${origin.origin}/`) {
    throw new Error('MCP_PUBLIC_URL debe ser un origen HTTPS sin ruta, credenciales ni parÃƒÂ¡metros.');
  }
  const password = process.env.MCP_DEMO_PASSWORD;
  if (!password || !/^[A-Za-z0-9_-]{43}$/.test(password)) {
    throw new Error('Define MCP_DEMO_PASSWORD con 32 bytes aleatorios codificados como base64url.');
  }
  const db = new DatabaseSync(process.env.MCP_DB_PATH ?? 'mcp-events.sqlite');
  db.exec('PRAGMA busy_timeout = 5000');
  const secret = process.env.MCP_CODEX_WEBHOOK_SECRET;
  const proxyEndpoint = process.env.MCP_CODEX_PROXY_URL;
  const codexProxy = proxyEndpoint && createCodexProxy(new URL(proxyEndpoint), process.env.MCP_CODEX_PROXY_PASSWORD ?? '');
  const account = process.env.LADYBIRD_DOT_OWNER ?? demoAccount;
  const profiles = whatsappProfiles();
  const autoPdfs = [...profiles.values()].some(since => since > 0);
  const runtime = process.env.RUNTIME_DIRECTORY;
  const socketEnabled = process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === '1';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(account) ||
      (autoPdfs && (!runtime || !socketEnabled || origin.protocol !== 'https:'))) {
    throw new Error('La configuraciÃƒÂ³n de entrega de PDFs de Ladybird es invÃƒÂ¡lida.');
  }
  const delivery = createEventDelivery(db);
  const pdfEvents = runtime && socketEnabled ? createPdfEvents(origin, join(runtime, 'pdf-links'), password, delivery, profiles) : undefined;
  if (socketEnabled) createEventDeliveryApp(delivery, pdfEvents).listen({ fd: 3 });
  const app = createDemoApp(db, origin, password, secret ? {
    secret, workdir: process.env.MCP_CODEX_WORKDIR ?? process.cwd(),
    jobMode: process.env.MCP_CODEX_EXTERNAL_WORKER === '1' ? 'producer' : 'embedded',
  } : undefined, codexProxy || undefined, delivery, account, pdfEvents);
  app.listen(port, '127.0.0.1', () => {
    console.info(`Escuchando en ${localOrigin}. Endpoint anunciado: ${new URL('/mcp', origin).href}`);
  });
}
