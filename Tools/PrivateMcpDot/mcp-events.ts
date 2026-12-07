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

export const eventName = "demo.message.created";
const filter = z.strictObject({ topic: z.string().min(1).max(64) });
const payload = filter.extend({ text: z.string().min(1).max(1000) });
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
    description: "Actividad de Ladybird en tu cuenta. data.text contiene un objeto JSON; whatsapp_attachment incluye el enlace temporal al PDF desde el primer evento.",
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
  CREATE TABLE IF NOT EXISTS demo_subscription_starts (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL)`);
}

export function registerMcpEvents(
    mcp: McpServer,
    db: DatabaseSync,
    accountIdFromAuth: (auth: AuthInfo) => string | undefined,
    revoke: (id: string, owner: string) => void
) {
    const upsert = db.prepare(`INSERT INTO demo_subscriptions VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET secret = excluded.secret, expires_at = excluded.expires_at`);

    const rememberStart = db.prepare("INSERT OR IGNORE INTO demo_subscription_starts VALUES (?, ?)");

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
    mcp.server.setRequestHandler(z.object({ method: z.literal("events/list") }), (_, ctx) => {
        requireAccount(ctx.authInfo);
        return { events: [eventDefinition] };
    });

    mcp.server.setRequestHandler(
        z.object({
            method: z.literal("events/subscribe"),
            params: subscribe,
        }),
        async ({ params }, ctx) => {
            const owner = requireAccount(ctx.authInfo);
            const { url, secret } = params.delivery;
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
            try {
                const { body } = await signedPost({ id, url, secret }, `verify_${randomUUID()}`, {
                    type: "verification",
                    challenge,
                });
                const echo: unknown = JSON.parse(body)?.challenge;
                const expected = Buffer.from(challenge);
                const received = Buffer.from(typeof echo === "string" ? echo : "");
                if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
                    throw new Error("Desafío incorrecto");
                }
            } catch (error) {
                const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "challenge_failed";
                console.info("callback.failed", { subscriptionId: id, reason });
                throw new McpError(-32015, "Falló la verificación del callback", { reason });
            }

            const oneDayMs = 24 * 60 * 60 * 1000;
            const startedAt = Date.now();
            const expiresAt = startedAt + Math.min(params.ttlMs ?? oneDayMs, oneDayMs);
            db.exec("BEGIN IMMEDIATE");
            try {
                upsert.run(id, owner, params.arguments.topic, url, secret, expiresAt);
                rememberStart.run(id, startedAt);
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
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
        ({ params }, ctx) => {
            const owner = requireAccount(ctx.authInfo);
            const id = subscriptionId(owner, params);
            revoke(id, owner);
            console.info("subscription.stopped", { subscriptionId: id });
            return {};
        }
    );
}

async function signedPost(subscription: Subscription, messageId: string, data: object) {
    const result = await postSigned(new URL(subscription.url), subscription, messageId, JSON.stringify(data));
    if (result.status < 200 || result.status >= 300) throw new Error(`Webhook HTTP ${result.status}`);
    return result;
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
