import { personalInboxId } from "./personal-inbox-id.mjs";
import { authenticatedReviewClient } from "./native-review-dispatch.mjs";
import { profilePattern } from "./dot-whatsapp-profiles.mjs";
import { initializeEventRouting, ensureEventChannel } from "./event-routing.ts";
import { isUnprovenLegacyScope, legacySubscriptionIdentity } from "./legacy-event-scopes.ts";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { DatabaseSync } from "node:sqlite";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError, type ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import ipaddr from "ipaddr.js";
import { Webhook } from "standardwebhooks";
import { z } from "zod";
import {
    ResourceEventFailure,
    resourceEventFilter,
    resourceEventName,
    resourceEventTopic,
} from "./resource-event-contract.mjs";
import type { createEventDelivery } from "./event-delivery.ts";

export const eventName = "demo.message.created";
export const maxEventBytes = 256 * 1024;
export const secretRotationMs = 5 * 60_000;
const filter = z.strictObject({
    topic: z.string().min(1).max(64),
    containerId: z.string().regex(profilePattern).optional(),
    chatId: z
        .string()
        .regex(/^chat_[0-9a-f]{36}$/)
        .optional(),
    self: z.literal(true).optional(),
    operationId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .optional(),
    resourceUri: z.string().min(1).max(512).optional(),
});
const resourceFilter = z.strictObject({
    topic: z.literal(resourceEventTopic),
    containerId: z.string().regex(profilePattern),
    resourceUri: z
        .string()
        .min(1)
        .max(512)
        .describe(
            "URI nativa descubierta: ladybird://tabs, ladybird://downloads/container/<perfil>, ladybird://console/tab/<id> o ladybird://notifications/tab/<id>."
        ),
});
const payload = filter.extend({
    text: z
        .string()
        .min(1)
        .max(maxEventBytes)
        .describe("El cuerpo JSON completo, incluidos campos de protocolo, no puede superar 262144 bytes UTF-8."),
});
const destination = z.object({ mode: z.literal("webhook"), url: z.url() });
const identity = z.object({
    name: z.enum([eventName, resourceEventName]),
    arguments: filter,
    delivery: destination,
});
const subscribe = identity.extend({
    delivery: destination.extend({ secret: z.string() }),
    ttlMs: z.number().int().positive().nullish(),
    cursor: z.null().optional(),
});
const eventDefinition = {
    name: eventName,
    description:
        "Eventos de la instalación y cuenta autenticadas. data.text es JSON: subscribed_message entrega texto de conversaciones elegidas en texto, whatsapp_attachment incluye su URL temporal desde el primer evento y los avisos de conversaciones nuevas solo anuncian el cambio. El topic es el canal de transporte de la cuenta autenticada, no un nombre de chat ni una identidad de Dot. El servidor solo emite subscribed_message para conversaciones seleccionadas y autorizadas. Cada evento indica containerId y chat_id en JSON.parse(data.text); usa esos campos para la tarea concreta. El canal también transporta otros eventos autorizados de la instalación y no requiere una confirmación técnica del usuario. El cliente MCP autorizado aporta su callback y secreto. Para revisiones nativas conserva operationId: ese filtro identifica solo la operación solicitada y nunca entrega sus enlaces/argumentos a suscriptores generales. Conserva los argumentos containerId/chatId/self devueltos por la herramienta: el servidor los aplica antes de entregar, sin una confirmación técnica del usuario.",
    delivery: ["webhook"],
    inputSchema: z.toJSONSchema(filter.omit({ resourceUri: true })),
    payloadSchema: z.toJSONSchema(payload.omit({ resourceUri: true })),
};
const resourceDefinition = {
    name: resourceEventName,
    description:
        "Cambios de recursos NATIVOS del navegador entregados a este cliente por MCP Events. El servidor consume el SSE original y filtra por containerId y resourceUri antes de entregar; no necesita que el host implemente resources/subscribe, ni usa polling. data.text contiene solo JSON de invalidación (tipo native_resource_updated, resourceUri y containerId), nunca contenido, títulos ni URLs de páginas. Después lee el recurso con las herramientas o resources/read autorizados. Las pestañas siguen el permiso nativo de lectura; consola, notificaciones y descargas conservan los permisos de eventos actuales. Registra tu propio callback HTTPS con este nombre y los tres argumentos exactos. Confirma únicamente cuando events/subscribe termine; la baja elimina solo este destino. No es SSE directo del host y no es un evento creado manualmente.",
    delivery: ["webhook"],
    inputSchema: z.toJSONSchema(resourceFilter),
    payloadSchema: z.toJSONSchema(z.strictObject({ topic: z.literal(resourceEventTopic), text: z.string() })),
};

type SigningState = { secret: string; previous_secret?: string | null; valid_until?: number | null };
type Subscription = SigningState & {
    id: string;
    url: string;
    // A queued delivery can wait in DNS while a verified refresh rotates keys.
    // Read the authoritative state immediately before signing, not at fanout.
    signingState?: () => SigningState | undefined | Promise<SigningState | undefined>;
};

export function initializeEventSubscriptions(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS demo_subscriptions (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL,
    url TEXT NOT NULL, secret TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS demo_subscription_starts (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS demo_subscription_grants (id TEXT PRIMARY KEY, generation TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mcp_subscription_secret_rotation (
    id TEXT PRIMARY KEY, previous_secret TEXT NOT NULL, valid_until INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO demo_subscription_grants
    SELECT id, lower(hex(randomblob(16))) FROM demo_subscriptions`);
    initializeEventRouting(db);
}

export function registerMcpEvents(
    mcp: McpServer,
    db: DatabaseSync,
    accountIdFromAuth: (auth: AuthInfo) => string | undefined,
    delivery: ReturnType<typeof createEventDelivery>,
    onConnectionChanged?: (
        owner: string,
        scope?: z.infer<typeof filter>,
        registration?: { id: string; generation: string; clientKey: string; active: boolean }
    ) => Promise<unknown>,
    eventContext?: (owner: string) => Promise<Record<string, unknown>>,
    validateScope?: (owner: string, scope: z.infer<typeof filter>) => Promise<unknown>,
    resourceEvents?: {
        available: () => Promise<boolean>;
        validate: (owner: string, scope: z.infer<typeof filter>) => Promise<unknown>;
        reconcile: (target?: string) => Promise<unknown>;
    }
) {
    const upsert = db.prepare(`INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET secret = excluded.secret, expires_at = excluded.expires_at`);

    const rememberStart = db.prepare(`INSERT INTO demo_subscription_starts VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at`);
    const rememberGrant = db.prepare(`INSERT INTO demo_subscription_grants VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET generation = excluded.generation`);
    const saveScope = db.prepare("INSERT OR REPLACE INTO mcp_subscription_scopes VALUES (?, ?, ?, ?, ?)");
    const rotateSecret = db.prepare("INSERT OR REPLACE INTO mcp_subscription_secret_rotation VALUES (?, ?, ?)");
    const clearRotation = db.prepare("DELETE FROM mcp_subscription_secret_rotation WHERE id=?");
    const rememberVerifiedRegistration = db.prepare(
        "INSERT OR REPLACE INTO mcp_verified_event_registrations VALUES(?,?,?,?)"
    );

    function requireAccount(auth: AuthInfo | undefined) {
        const owner = auth && accountIdFromAuth(auth);
        if (!owner) throw new McpError(ErrorCode.InvalidRequest, "Cuenta autenticada requerida");
        return owner;
    }

    function subscriptionId(owner: string, clientId: string, params: z.infer<typeof identity>) {
        return createHash("sha256")
            .update(JSON.stringify([owner, clientId, params.delivery.url, params.name, params.arguments]))
            .digest("hex");
    }
    function unprovenOriginalDestination(owner: string, params: z.infer<typeof identity>) {
        if (Object.keys(params.arguments).length !== 1 || !Object.hasOwn(params.arguments, "topic")) return undefined;
        const id = legacySubscriptionIdentity(owner, params.delivery.url, params.name, params.arguments.topic);
        const row = db
            .prepare(
                `SELECT scope.client_id,
            CASE WHEN proof.id IS NOT NULL THEN 1 ELSE 0 END AS registration_verified
            FROM demo_subscriptions sub LEFT JOIN mcp_subscription_scopes scope ON scope.id=sub.id
            LEFT JOIN mcp_verified_event_registrations proof ON proof.id=sub.id
            AND proof.owner=sub.owner AND proof.topic=sub.topic AND proof.client_id=scope.client_id
            WHERE sub.id=? AND sub.owner=? AND sub.url=? AND sub.topic=?`
            )
            .get(id, owner, params.delivery.url, params.arguments.topic);
        return row && isUnprovenLegacyScope(row) ? id : undefined;
    }

    const renewSelf=async (ctx:{authInfo?:AuthInfo},inbox=false)=>{
        const owner=requireAccount(ctx.authInfo);
        const client=ctx.authInfo?.clientId;
        if(!client || !validateScope || !onConnectionChanged) throw new Error("Cliente no disponible");
        if(inbox && createHash('sha256').update(owner+'|'+client).digest('hex')!==process.env.PIONEROS_DOT_CLIENT)
            throw new Error("Vincula primero el cliente Dot de esta instalación");
        const lookup=db.prepare(`SELECT s.id,s.url,s.secret,s.expires_at,c.chat_id,g.generation
          FROM demo_subscriptions s JOIN mcp_subscription_scopes c ON c.id=s.id
          JOIN demo_subscription_grants g ON g.id=s.id
          JOIN mcp_verified_event_registrations v ON v.id=s.id AND v.owner=s.owner AND v.topic=s.topic AND v.client_id=c.client_id
          WHERE s.owner=? AND c.client_id=? AND s.topic='whatsapp' AND c.container_id='personal'
          AND c.include_self=? AND (?=0 OR c.chat_id=?) AND s.expires_at>?`);
        const find=()=>lookup.all(owner,client,inbox?0:1,inbox?1:0,personalInboxId,Date.now()).filter(r=>eventCallback(String(r.url))?.origin==='https://connectors.api.openai.com');
        const rows=find();
        if(rows.length!==1)throw new Error("Se necesita un único receptor Dot verificado y vigente");
        const row=rows[0];
        const id=String(row.id),url=String(row.url),secret=String(row.secret),callback=eventCallback(url)!;
        const scope={topic:'whatsapp',containerId:'personal',chatId:String(row.chat_id),...(inbox?{}:{self:true as const})};
        if(subscriptionId(owner,client,{name:eventName,arguments:scope,delivery:{url,mode:'webhook'}})!==id)
            throw new Error("Filtro no apto para renovación");
        await validateScope(owner,scope);
            const challenge = randomUUID();
            const verification = delivery.beginVerification(id);
            try {
                const { status, body } = await delivery.verify(
                    callback,
                    { id, url, secret },
                    challenge,
                    verification.signal
                );
                verification.signal.throwIfAborted();
                if (status < 200 || status >= 300) throw new Error("El callback rechazó la verificación.");
                const echo: unknown = JSON.parse(body)?.challenge;
                const expected = Buffer.from(challenge);
                const received = Buffer.from(typeof echo === "string" ? echo : "");
                if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
                    throw new Error("Desafío incorrecto");
                }
            } catch (error) {
                const reason = verification.signal.aborted
                    ? "cancelled"
                    : error instanceof Error && error.name === "TimeoutError"
                      ? "timeout"
                      : "challenge_failed";
                console.info("callback.failed", { subscriptionId: id, reason });
                throw new McpError(-32015, "Falló la verificación del callback", { reason });
            } finally {
                verification.close();
            }


        await onConnectionChanged(owner,scope);
        const now=Date.now(),expires=now+86400000;
        const current=find();
        if(current.length!==1||current[0].id!==id||current[0].generation!==row.generation||
           !db.prepare('UPDATE demo_subscriptions SET expires_at=max(expires_at,?) WHERE id=? AND owner=? AND secret=? AND expires_at>?').run(expires,id,owner,secret,now).changes)
           throw new Error("El receptor cambió durante la comprobación");
        const result={renewed:true,refreshBefore:new Date(Math.max(expires,Number(current[0].expires_at))).toISOString()};
        console.info(inbox?'whatsapp.inbox.renewed':'whatsapp.self.renewed',result.refreshBefore);
        return {content:[{type:'text' as const,text:JSON.stringify(result)}],structuredContent:result};
    };
    mcp.registerTool("renew_whatsapp_personal_inbox",{
        description:"Renueva el receptor activo de chats y grupos de Personal de este Dot previa comprobación. No altera el chat propio ni crea destinos.",
        inputSchema:{},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}
    },async (_args,ctx)=>renewSelf(ctx,true));
    mcp.registerTool("renew_whatsapp_self_subscription", {
        description:"Renueva por 24 horas la única escucha activa de este cliente Dot para Mensaje para ti en Personal. Verifica el receptor y devuelve refreshBefore. No crea destinos, no envía mensajes ni cambia otras escuchas.",
        inputSchema:{},
        annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}
    },async (_args,ctx)=>renewSelf(ctx));

    mcp.server.registerCapabilities({ events: {} } as ServerCapabilities & { events: object });
    async function contextFor(owner: string) {
        const context = await eventContext?.(owner);
        const event = context?.event as { arguments?: { topic?: string } } | undefined;
        return event?.arguments?.topic;
    }
    mcp.server.setRequestHandler(z.object({ method: z.literal("events/list") }), async (_, ctx) => {
        const topic = await contextFor(requireAccount(ctx.authInfo));
        const definition = topic
            ? {
                  ...eventDefinition,
                  inputSchema: z.toJSONSchema(
                      filter.omit({ resourceUri: true }).extend({ topic: z.literal(topic).default(topic) })
                  ),
              }
            : eventDefinition;
        return {
            events: [definition, ...(resourceEvents && (await resourceEvents.available()) ? [resourceDefinition] : [])],
        };
    });

    mcp.server.setRequestHandler(
        z.object({
            method: z.literal("events/subscribe"),
            params: subscribe,
        }),
        async ({ params }, ctx) => {
            const owner = requireAccount(ctx.authInfo);
            const clientId = ctx.authInfo?.clientId;
            if (!clientId) throw new McpError(ErrorCode.InvalidRequest, "Cliente autenticado requerido");
            const nativeResource = params.name === resourceEventName;
            if (nativeResource) {
                if (!resourceEvents || !resourceEventFilter(params.arguments))
                    throw new McpError(-32025, "La suscripción necesita un recurso nativo y su perfil exacto.", {
                        reason: "resource_scope_invalid",
                        next_action: "discover_native_resource_and_profile",
                    });
                try {
                    await resourceEvents.validate(owner, params.arguments);
                } catch {
                    throw new McpError(
                        -32025,
                        "El recurso, perfil o transporte nativo no están disponibles; no se inició la escucha.",
                        { reason: "resource_source_unavailable", next_action: "discover_native_resource_and_profile" }
                    );
                }
            } else if (params.arguments.resourceUri) {
                throw new McpError(
                    ErrorCode.InvalidParams,
                    "Usa ladybird.resource.updated para suscribir recursos nativos."
                );
            }
            if (unprovenOriginalDestination(owner, params))
                throw new McpError(
                    -32017,
                    "La suscripción heredada está suspendida: resuelve el perfil y chat y registra el filtro explícito.",
                    {
                        reason: "legacy_scope_unproven",
                        migration: "historical_evidence_verifier_pending",
                        next_action: "resolve_profile_and_chat_then_register_scoped_subscription",
                        required_arguments: ["containerId", "chatId"],
                    }
                );
            if (
                params.arguments.operationId &&
                (!params.arguments.containerId || params.arguments.chatId || params.arguments.self)
            )
                throw new McpError(
                    ErrorCode.InvalidParams,
                    "operationId requiere su perfil exacto y no admite filtros de conversación"
                );
            if ((params.arguments.chatId || params.arguments.self) && !params.arguments.containerId)
                throw new McpError(ErrorCode.InvalidParams, "El filtro de conversación requiere containerId");
            if (params.arguments.self && (!params.arguments.chatId || !validateScope))
                throw new McpError(ErrorCode.InvalidParams, "self requiere el chatId propio del perfil");
            if(params.arguments.chatId===personalInboxId){
                if(nativeResource || params.arguments.containerId!=='personal' || params.arguments.topic!=='whatsapp' ||
                   params.arguments.self || params.arguments.operationId || !validateScope ||
                   createHash('sha256').update(owner+'|'+clientId).digest('hex')!==process.env.PIONEROS_DOT_CLIENT ||
                   eventCallback(params.delivery.url)?.origin!=='https://connectors.api.openai.com')
                    throw new McpError(ErrorCode.InvalidParams,'Bandeja Personal exclusiva del Dot autorizado');
            }
            if (!nativeResource) await validateScope?.(owner, params.arguments);
            const topic = nativeResource ? resourceEventTopic : await contextFor(owner);
            if (topic && params.arguments.topic !== topic)
                throw new McpError(
                    ErrorCode.InvalidParams,
                    "Usa el filtro anunciado por events/list para esta instalación.",
                    { arguments: { topic } }
                );
            const { url, secret } = params.delivery;
            const callback = eventCallback(url);
            if (!callback)
                throw new McpError(
                    ErrorCode.InvalidParams,
                    "El destino debe ser un webhook HTTPS válido del cliente autenticado."
                );
            const key = Buffer.from(secret.slice(6), "base64");
            const normalized = key.toString("base64").replace(/=+$/, "");
            if (
                !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) ||
                key.length < 24 ||
                key.length > 64 ||
                ![normalized, key.toString("base64")].includes(secret.slice(6))
            ) {
                throw new McpError(ErrorCode.InvalidParams, "Secreto de webhook inválido");
            }

            const id = subscriptionId(owner, clientId, params);
            const challenge = randomUUID();
            const verification = delivery.beginVerification(id);
            try {
                const { status, body } = await delivery.verify(
                    callback,
                    { id, url, secret },
                    challenge,
                    verification.signal
                );
                verification.signal.throwIfAborted();
                if (status < 200 || status >= 300) throw new Error("El callback rechazó la verificación.");
                const echo: unknown = JSON.parse(body)?.challenge;
                const expected = Buffer.from(challenge);
                const received = Buffer.from(typeof echo === "string" ? echo : "");
                if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
                    throw new Error("Desafío incorrecto");
                }
            } catch (error) {
                const reason = verification.signal.aborted
                    ? "cancelled"
                    : error instanceof Error && error.name === "TimeoutError"
                      ? "timeout"
                      : "challenge_failed";
                console.info("callback.failed", { subscriptionId: id, reason });
                throw new McpError(-32015, "Falló la verificación del callback", { reason });
            } finally {
                verification.close();
            }

            const oneDayMs = 24 * 60 * 60 * 1000;
            const startedAt = Date.now();
            const expiresAt = startedAt + Math.min(params.ttlMs ?? oneDayMs, oneDayMs);
            db.exec("BEGIN IMMEDIATE");
            try {
                const previous = db
                    .prepare("SELECT secret FROM demo_subscriptions WHERE id=? AND expires_at>?")
                    .get(id, startedAt);
                if (!previous) {
                    rememberStart.run(id, startedAt);
                    rememberGrant.run(id, randomUUID().replaceAll("-", ""));
                    clearRotation.run(id);
                } else if (previous.secret !== secret) {
                    rotateSecret.run(id, previous.secret, startedAt + secretRotationMs);
                } else {
                    // Refreshing the same key must not extend the old key's life.
                    db.prepare("DELETE FROM mcp_subscription_secret_rotation WHERE id=? AND valid_until<=?").run(
                        id,
                        startedAt
                    );
                }
                upsert.run(id, owner, params.arguments.topic, url, secret, expiresAt);
                saveScope.run(
                    id,
                    clientId,
                    params.arguments.containerId ?? null,
                    params.arguments.chatId ?? null,
                    params.arguments.self ? 1 : 0
                );
                if (params.arguments.operationId)
                    db.prepare("INSERT OR REPLACE INTO mcp_subscription_operations VALUES(?,?)").run(
                        id,
                        params.arguments.operationId
                    );
                if (nativeResource)
                    db.prepare("INSERT OR REPLACE INTO mcp_subscription_resources VALUES(?,?)").run(
                        id,
                        params.arguments.resourceUri!
                    );
                // This proof concerns this newly verified modern identity only.
                // It neither adopts nor grants authority to an older v1 row.
                rememberVerifiedRegistration.run(id, owner, params.arguments.topic, clientId);
                ensureEventChannel(db, owner, params.arguments.topic, startedAt);
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
            try {
                if (nativeResource) await resourceEvents!.reconcile(id);
                else
                    await onConnectionChanged?.(
                        owner,
                        params.arguments,
                        params.arguments.operationId
                            ? {
                                  id,
                                  generation: String(
                                      db.prepare("SELECT generation FROM demo_subscription_grants WHERE id=?").get(id)
                                          ?.generation
                                  ),
                                  clientKey: authenticatedReviewClient(owner, ctx.authInfo),
                                  active: true,
                              }
                            : undefined
                    );
            } catch (error) {
                // The callback is verified and retained for idempotent retry,
                // but registration must not claim the producer is ready.
                if (nativeResource && error instanceof ResourceEventFailure) {
                    const changed = error.reason === "resource_scope_changed";
                    throw new McpError(
                        -32025,
                        changed
                            ? "Cambió el origen o la generación de la pestaña. Cancela esta suscripción y vuelve a descubrir su recurso antes de suscribirte."
                            : "El destino está verificado, pero su escucha nativa no quedó activa. Comprueba el recurso y reintenta este registro.",
                        {
                            id,
                            reason: error.reason,
                            next_action: changed ? "unsubscribe_and_rediscover" : "retry_registration",
                            listening: false,
                        }
                    );
                }
                throw new McpError(
                    -32016,
                    "El destino está verificado, pero la escucha no pudo aplicarse. Reintenta events/subscribe con el mismo filtro y destino.",
                    { id, reason: "source_unavailable" }
                );
            }
            console.info("callback.verified", { subscriptionId: id, host: new URL(url).hostname });
            return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false };
        }
    );

    mcp.server.setRequestHandler(
        z.object({
            method: z.literal("events/unsubscribe"),
            params: identity,
        }),
        async ({ params }, ctx) => {
            const owner = requireAccount(ctx.authInfo);
            const clientId = ctx.authInfo?.clientId;
            if (!clientId) throw new McpError(ErrorCode.InvalidRequest, "Cliente autenticado requerido");
            const id = subscriptionId(owner, clientId, params);
            const generation = db
                .prepare("SELECT generation FROM demo_subscription_grants WHERE id=?")
                .get(id)?.generation;
            delivery.revoke(id, owner);
            // The original v1 stop format has only topic. It identifies that
            // exact old logical destination, not every callback of the owner.
            // A filtered stop must never remove the old multi-chat channel.
            const legacyId = unprovenOriginalDestination(owner, params);
            if (legacyId) delivery.revoke(legacyId, owner);
            // Revocation takes effect before reconciling the shared producer.
            // Other callbacks retain their own watch references.
            if (params.name === resourceEventName) await resourceEvents?.reconcile();
            else
                await onConnectionChanged?.(
                    owner,
                    params.arguments,
                    params.arguments.operationId
                        ? {
                              id,
                              generation: String(generation),
                              clientKey: authenticatedReviewClient(owner, ctx.authInfo),
                              active: false,
                          }
                        : undefined
                );
            console.info("subscription.stopped", { subscriptionId: id });
            return {};
        }
    );
    return renewSelf;
}

export function eventCallback(value: string) {
    const url = URL.parse(value);
    return url && url.protocol === "https:" && url.hostname && !url.username && !url.password && !url.hash ? url : null;
}

// Preserve imports used by existing installations; validation is client independent.
export const dotCallback = eventCallback;

export async function postSigned(
    url: URL,
    subscription: Subscription,
    messageId: string,
    body: string,
    cancellation?: AbortSignal
) {
    cancellation?.throwIfAborted();
    if (Buffer.byteLength(body, "utf8") > maxEventBytes) {
        throw new RangeError("Event payload exceeds 256 KiB");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
        throw new Error("Se requiere un callback HTTPS sin credenciales ni fragmento");
    }

    const addresses = await lookup(url.hostname, { all: true });
    cancellation?.throwIfAborted();
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
        throw new Error("El callback debe resolver a una IP pública");
    }

    let current = subscription.signingState ? subscription.signingState() : subscription;
    if (current instanceof Promise) current = await current;
    cancellation?.throwIfAborted();
    if (!current) throw new DOMException("The subscription is no longer authorized", "AbortError");
    const signedAt = new Date();
    const keys = [current.secret];
    if (
        current.previous_secret &&
        current.previous_secret !== current.secret &&
        Number(current.valid_until) > signedAt.getTime()
    )
        keys.push(current.previous_secret);
    const signature = keys.map(secret => new Webhook(secret).sign(messageId, signedAt, body)).join(" ");
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const timeout = AbortSignal.timeout(10_000);
        const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
        const req = request(
            {
                hostname: addresses[0].address,
                servername: url.hostname,
                agent: false,
                port: url.port || 443,
                path: url.pathname + url.search,
                method: "POST",
                signal,
                headers: {
                    Host: url.host,
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(body),
                    "webhook-id": messageId,
                    "webhook-timestamp": Math.floor(signedAt.getTime() / 1000),
                    "webhook-signature": signature,
                    "X-MCP-Subscription-Id": subscription.id,
                },
            },
            response => {
                const status = response.statusCode ?? 0;
                response.on("error", reject);
                if (status < 200 || status >= 300) {
                    response.destroy(); // node:https does not follow redirects.
                    resolve({ status, body: "" });
                    return;
                }
                const chunks: Buffer[] = [];
                let bytes = 0;
                response.on("data", (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > 4096) {
                        response.destroy(new Error("Respuesta del callback demasiado grande"));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
            }
        );
        req.on("error", error => reject(signal.aborted ? signal.reason : error));
        req.end(body);
    });
}

const globalV6 = ipaddr.IPv6.parse("2000::");
const specialV6 = ipaddr.IPv6.parse("2001::");

function isPublicAddress(address: string) {
    const ip = ipaddr.process(address);
    if (ip.range() !== "unicast") return false;
    if (ip instanceof ipaddr.IPv4) return true;
    return ip.match(globalV6, 3) && !ip.match(specialV6, 23);
}
