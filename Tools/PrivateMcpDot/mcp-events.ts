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
import type { createEventDelivery } from "./event-delivery.ts";

export const eventName = "demo.message.created";
const filter = z.strictObject({ topic: z.string().min(1).max(64) });
const payload = filter.extend({ text: z.string().min(1).max(512000) });
const destination = z.object({ mode: z.literal("webhook"), url: z.url() });
const identity = z.object({
    name: z.literal(eventName),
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
    description: "Eventos de la instalación y cuenta autenticadas. data.text es JSON: subscribed_message entrega texto de conversaciones elegidas en texto, whatsapp_attachment incluye su URL temporal desde el primer evento y los avisos de conversaciones nuevas solo anuncian el cambio. El topic es un canal de transporte, no el nombre de un chat. Suscríbete desde el Dot actual con el filtro devuelto por set_whatsapp_chat_subscription y procesa los eventos sin intervención de otro agente.",
    delivery: ["webhook"],
    inputSchema: z.toJSONSchema(filter),
    payloadSchema: z.toJSONSchema(payload),
};

type Subscription = { id: string; url: string; secret: string };

export function initializeEventSubscriptions(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS demo_subscriptions (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL,
    url TEXT NOT NULL, secret TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS demo_subscription_starts (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS demo_subscription_grants (id TEXT PRIMARY KEY, generation TEXT NOT NULL);
  INSERT OR IGNORE INTO demo_subscription_grants
    SELECT id, lower(hex(randomblob(16))) FROM demo_subscriptions`);
}

export function registerMcpEvents(
    mcp: McpServer,
    db: DatabaseSync,
    accountIdFromAuth: (auth: AuthInfo) => string | undefined,
    delivery: ReturnType<typeof createEventDelivery>,
    onConnectionChanged?: (owner: string) => Promise<unknown>,
    eventContext?: (owner: string) => Promise<Record<string, unknown>>
) {
    const upsert = db.prepare(`INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET secret = excluded.secret, expires_at = excluded.expires_at`);

    const rememberStart = db.prepare(`INSERT INTO demo_subscription_starts VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at`);
    const rememberGrant = db.prepare(`INSERT INTO demo_subscription_grants VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET generation = excluded.generation`);
    const activeForTopic = db.prepare(`SELECT id FROM demo_subscriptions
      WHERE owner = ? AND topic = ? AND expires_at > ?`);

    function requireAccount(auth: AuthInfo | undefined) {
        const owner = auth && accountIdFromAuth(auth);
        if (!owner) throw new McpError(ErrorCode.InvalidRequest, "Cuenta autenticada requerida");
        return owner;
    }

    function subscriptionId(owner: string, params: z.infer<typeof identity>) {
        return createHash("sha256")
            .update(JSON.stringify([owner, params.delivery.url, params.name, params.arguments.topic]))
            .digest("hex");
    }

    mcp.server.registerCapabilities({ events: {} } as ServerCapabilities & { events: object });
    async function contextFor(owner: string) {
        const context = await eventContext?.(owner);
        const event = context?.event as { arguments?: { topic?: string } } | undefined;
        return event?.arguments?.topic;
    }
    mcp.server.setRequestHandler(z.object({ method: z.literal("events/list") }), async (_, ctx) => {
        const topic = await contextFor(requireAccount(ctx.authInfo));
        const definition = topic ? {
            ...eventDefinition,
            inputSchema: z.toJSONSchema(z.strictObject({ topic: z.literal(topic).default(topic) })),
        } : eventDefinition;
        return { events: [definition] };
    });

    mcp.server.setRequestHandler(
        z.object({
            method: z.literal("events/subscribe"),
            params: subscribe,
        }),
        async ({ params }, ctx) => {
            const owner = requireAccount(ctx.authInfo);
            const topic = await contextFor(owner);
            if (topic && params.arguments.topic !== topic)
                throw new McpError(ErrorCode.InvalidParams, "Usa el filtro anunciado por events/list para esta instalación.", { arguments: { topic } });
            const { url, secret } = params.delivery;
            const callback = dotCallback(url);
            if (!callback) throw new McpError(ErrorCode.InvalidParams, "El destino debe ser el webhook HTTPS de Dot.");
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

            const id = subscriptionId(owner, params);
            const challenge = randomUUID();
            const verification = delivery.beginVerification(id);
            try {
                const { status, body } = await delivery.verify(callback, { id, url, secret }, challenge, verification.signal);
                verification.signal.throwIfAborted();
                if (status < 200 || status >= 300) throw new Error("El callback rechazó la verificación.");
                const echo: unknown = JSON.parse(body)?.challenge;
                const expected = Buffer.from(challenge);
                const received = Buffer.from(typeof echo === "string" ? echo : "");
                if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
                    throw new Error("Desafío incorrecto");
                }
            } catch (error) {
                const reason = verification.signal.aborted ? "cancelled" :
                    error instanceof Error && error.name === "TimeoutError" ? "timeout" : "challenge_failed";
                console.info("callback.failed", { subscriptionId: id, reason });
                throw new McpError(-32015, "Falló la verificación del callback", { reason });
            } finally {
                verification.close();
            }

            const oneDayMs = 24 * 60 * 60 * 1000;
            const startedAt = Date.now();
            const expiresAt = startedAt + Math.min(params.ttlMs ?? oneDayMs, oneDayMs);
            // A verified subscription from the operator's current Dot replaces
            // the previous destination for this account/topic. No stale callback
            // can keep receiving after the handover.
            for (const slot of activeForTopic.all(owner, params.arguments.topic, startedAt)) {
                if (slot.id !== id) delivery.revoke(String(slot.id), owner);
            }
            db.exec("BEGIN IMMEDIATE");
            try {
                const slots = activeForTopic.all(owner, params.arguments.topic, startedAt);
                if (slots.length === 0) {
                    rememberStart.run(id, startedAt);
                    rememberGrant.run(id, randomUUID().replaceAll("-", ""));
                }
                upsert.run(id, owner, params.arguments.topic, url, secret, expiresAt);
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
            try { await onConnectionChanged?.(owner); } catch { /* The forwarder also refreshes periodically. */ }
            console.info("callback.verified", { subscriptionId: id, host: new URL(url).hostname });
            return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false };
        }
    );

    mcp.server.setRequestHandler(
        z.object({
            method: z.literal("events/unsubscribe"),
            params: identity,
        }),
        ({ params }, ctx) => {
            const owner = requireAccount(ctx.authInfo);
            const id = subscriptionId(owner, params);
            delivery.revoke(id, owner);
            console.info("subscription.stopped", { subscriptionId: id });
            return {};
        }
    );
}

export function dotCallback(value: string) {
    const url = URL.parse(value);
    return url && url.protocol === "https:" && url.hostname === "connectors.api.openai.com" &&
        !url.port && !url.username && !url.password && !url.hash ? url : null;
}

export async function postSigned(
    url: URL,
    subscription: Subscription,
    messageId: string,
    body: string,
    cancellation?: AbortSignal
) {
    cancellation?.throwIfAborted();
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
        throw new Error("Se requiere un callback HTTPS sin credenciales ni fragmento");
    }

    const addresses = await lookup(url.hostname, { all: true });
    cancellation?.throwIfAborted();
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
        throw new Error("El callback debe resolver a una IP pública");
    }

    const signedAt = new Date();
    const signature = new Webhook(subscription.secret).sign(messageId, signedAt, body);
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
