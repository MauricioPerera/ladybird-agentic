import { authorizeEventDelivery } from "./event-authorization.ts";
import { eventMatchesScope } from "./event-routing.ts";
import { randomUUID } from "node:crypto";
import { resourceEventName } from "./resource-event-contract.mjs";
import {
    isLegacyScopeSuspended,
    isUnprovenLegacyScope,
    legacyScopeSuspended,
    legacyRetryWindowMs,
    recordLegacyCutovers,
} from "./legacy-event-scopes.ts";
import type { DatabaseSync } from "node:sqlite";
import type { createPdfEvents } from "./dot-pdf-event.ts";
import express from "express";
import { z } from "zod";
import { eventCallback, eventName, initializeEventSubscriptions, maxEventBytes, postSigned } from "./mcp-events.ts";

export const maxDeliveryAttempts = 5;

const deliveryRequest = z.strictObject({
    owner: z.string().min(1).max(64),
    subscriptionId: z.string().regex(/^[a-f0-9]{64}$/),
    generation: z.string().regex(/^[a-f0-9]{32}$/),
    queuedAt: z.number().int().nonnegative().optional(),
    event: z.strictObject({
        eventId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/),
        name: z.enum([eventName, resourceEventName]),
        timestamp: z.iso.datetime(),
        data: z.strictObject({ topic: z.string().min(1).max(64), text: z.string().min(1).max(512000) }),
        cursor: z.null(),
    }),
});

export function createEventDelivery(db: DatabaseSync, send: typeof postSigned = postSigned) {
    initializeEventSubscriptions(db);
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_event_delivery_attempts (
        subscription_id TEXT NOT NULL, generation TEXT NOT NULL, event_id TEXT NOT NULL,
        attempts INTEGER NOT NULL, terminal_status INTEGER, terminal_reason TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY(subscription_id, generation, event_id)
    )`);
    const active = db.prepare(`
        SELECT sub.id, sub.url, sub.secret, rotation.previous_secret, rotation.valid_until,
        grant.generation, started.started_at, scope.client_id, scope.container_id, scope.chat_id, scope.include_self, operation.operation_id, resource.uri AS resource_uri,
        CASE WHEN proof.id IS NOT NULL THEN 1 ELSE 0 END AS registration_verified,
        migration.quarantined_at,migration.original_expires_at FROM demo_subscriptions sub
        JOIN demo_subscription_grants grant ON grant.id = sub.id
        LEFT JOIN demo_subscription_starts started ON started.id=sub.id
        LEFT JOIN mcp_subscription_scopes scope ON scope.id=sub.id
        LEFT JOIN mcp_subscription_operations operation ON operation.id=sub.id
        LEFT JOIN mcp_subscription_resources resource ON resource.id=sub.id
        LEFT JOIN mcp_subscription_secret_rotation rotation ON rotation.id=sub.id
        LEFT JOIN mcp_legacy_scope_migrations migration ON migration.subscription_id=sub.id
        LEFT JOIN mcp_verified_event_registrations proof ON proof.id=sub.id
            AND proof.owner=sub.owner AND proof.topic=sub.topic AND proof.client_id=scope.client_id
        WHERE sub.id = ? AND sub.owner = ? AND sub.topic = ? AND grant.generation = ? AND sub.expires_at > ?
    `);
    const channel = db.prepare(`SELECT id FROM mcp_event_channels WHERE id=? AND owner=? AND topic=? AND generation=?
        AND EXISTS(SELECT 1 FROM demo_subscriptions WHERE owner=? AND topic=? AND expires_at>?)`);
    const targets = db.prepare(`SELECT sub.id, sub.url, sub.secret, grant.generation, started.started_at,
        scope.client_id, scope.container_id, scope.chat_id, scope.include_self, operation.operation_id, resource.uri AS resource_uri,
        CASE WHEN proof.id IS NOT NULL THEN 1 ELSE 0 END AS registration_verified,
        migration.quarantined_at,migration.original_expires_at FROM demo_subscriptions sub
        JOIN demo_subscription_grants grant ON grant.id=sub.id
        LEFT JOIN demo_subscription_starts started ON started.id=sub.id
        LEFT JOIN mcp_subscription_scopes scope ON scope.id=sub.id
        LEFT JOIN mcp_subscription_operations operation ON operation.id=sub.id
        LEFT JOIN mcp_subscription_resources resource ON resource.id=sub.id
        LEFT JOIN mcp_legacy_scope_migrations migration ON migration.subscription_id=sub.id
        LEFT JOIN mcp_verified_event_registrations proof ON proof.id=sub.id
            AND proof.owner=sub.owner AND proof.topic=sub.topic AND proof.client_id=scope.client_id
        WHERE sub.owner=? AND sub.topic=? AND sub.expires_at>?`);
    const received = db.prepare(
        "SELECT 1 FROM mcp_event_delivery_receipts WHERE subscription_id=? AND generation=? AND event_id=?"
    );
    const remember = db.prepare("INSERT OR IGNORE INTO mcp_event_delivery_receipts VALUES (?, ?, ?, ?)");
    const attemptState = db.prepare(
        "SELECT attempts, terminal_reason FROM mcp_event_delivery_attempts WHERE subscription_id=? AND generation=? AND event_id=?"
    );
    // Reserve durably before starting an outbound request. A crash can consume
    // one attempt, but cannot reset a destination's retry budget on restart.
    const reserveAttempt = db.prepare(`INSERT INTO mcp_event_delivery_attempts VALUES (?,?,?,1,NULL,NULL,?)
        ON CONFLICT(subscription_id,generation,event_id) DO UPDATE SET attempts=attempts+1,updated_at=excluded.updated_at
        WHERE terminal_reason IS NULL AND attempts<${maxDeliveryAttempts} RETURNING attempts`);
    const terminal = db.prepare(`INSERT INTO mcp_event_delivery_attempts VALUES (?,?,?,0,?,?,?)
        ON CONFLICT(subscription_id,generation,event_id) DO UPDATE SET
        terminal_status=excluded.terminal_status,terminal_reason=excluded.terminal_reason,updated_at=excluded.updated_at`);
    const removeScope = db.prepare("DELETE FROM mcp_subscription_scopes WHERE id=?");
    const removeReceipts = db.prepare("DELETE FROM mcp_event_delivery_receipts WHERE subscription_id=?");
    const removeAttempts = db.prepare("DELETE FROM mcp_event_delivery_attempts WHERE subscription_id=?");
    const removeRotation = db.prepare("DELETE FROM mcp_subscription_secret_rotation WHERE id=?");
    const removeRegistrationProof = db.prepare("DELETE FROM mcp_verified_event_registrations WHERE id=?");
    const remove = db.prepare("DELETE FROM demo_subscriptions WHERE id = ? AND owner = ?");
    const removeStart = db.prepare("DELETE FROM demo_subscription_starts WHERE id = ?");
    const removeGrant = db.prepare("DELETE FROM demo_subscription_grants WHERE id = ?");
    const inFlight = new Map<string, Set<AbortController>>();
    const verifications = new Map<string, AbortController>();
    const pendingSends = new Map<string, Promise<number | undefined | typeof legacyScopeSuspended>>();
    let authorizeResources: (event: z.infer<typeof deliveryRequest>["event"]) => boolean | Promise<boolean> = () =>
        false;
    const revocations = new Set<(id: string) => void>();
    function authorized(event: z.infer<typeof deliveryRequest>["event"], scope: { resource_uri?: unknown }) {
        if (event.name !== (scope.resource_uri ? resourceEventName : eventName)) return false;
        return authorizeEventDelivery(event) && (event.name !== resourceEventName || authorizeResources(event));
    }
    type Destination = { id: string; url: string; secret: string; generation: string };
    async function sendOnce(
        subscription: Destination,
        owner: string,
        event: z.infer<typeof deliveryRequest>["event"],
        body: string
    ): Promise<number | undefined | typeof legacyScopeSuspended> {
        const key = JSON.stringify([subscription.id, subscription.generation, event.eventId]);
        const existing = pendingSends.get(key);
        if (existing) return existing;
        const job = (async () => {
            const fresh = active.get(subscription.id, owner, event.data.topic, subscription.generation, Date.now());
            if (!fresh) return undefined;
            if (isUnprovenLegacyScope(fresh)) return legacyScopeSuspended;
            if (!eventMatchesScope(fresh, event.data.text) || !(await authorized(event, fresh))) return 204;
            if (!active.get(subscription.id, owner, event.data.topic, subscription.generation, Date.now()))
                return undefined;
            if (received.get(subscription.id, subscription.generation, event.eventId)) return 204;
            if (attemptState.get(subscription.id, subscription.generation, event.eventId)?.terminal_reason) return 204;
            const markTerminal = (status: number, reason: string) =>
                terminal.run(subscription.id, subscription.generation, event.eventId, status, reason, Date.now());
            if (Buffer.byteLength(body, "utf8") > maxEventBytes) {
                markTerminal(413, "payload_too_large");
                return 204;
            }
            const url = eventCallback(String(fresh.url));
            if (!url) return undefined;
            const reserved = reserveAttempt.get(subscription.id, subscription.generation, event.eventId, Date.now());
            if (!reserved) {
                markTerminal(0, "retry_exhausted");
                return 204;
            }
            const controller = new AbortController();
            const attempts = inFlight.get(subscription.id) ?? new Set<AbortController>();
            inFlight.set(subscription.id, attempts);
            attempts.add(controller);
            try {
                const { status } = await send(
                    url,
                    {
                        ...subscription,
                        secret: String(fresh.secret),
                        signingState: () => {
                            const read = () => {
                                const current = active.get(
                                    subscription.id,
                                    owner,
                                    event.data.topic,
                                    subscription.generation,
                                    Date.now()
                                );
                                if (
                                    !current ||
                                    !eventMatchesScope(current, event.data.text) ||
                                    !authorizeEventDelivery(event)
                                )
                                    return undefined;
                                return current as { secret: string; previous_secret?: string; valid_until?: number };
                            };
                            if (event.name === resourceEventName)
                                return Promise.resolve(authorizeResources(event)).then(ok => (ok ? read() : undefined));
                            return read();
                        },
                    },
                    event.eventId,
                    body,
                    controller.signal
                );
                if (controller.signal.aborted) return undefined;
                if (status >= 200 && status < 300)
                    remember.run(subscription.id, subscription.generation, event.eventId, Date.now());
                else if (status === 413) {
                    markTerminal(status, "callback_rejected");
                    return 204;
                } else if (Number(reserved.attempts) >= maxDeliveryAttempts && ![401, 403, 404, 410].includes(status)) {
                    markTerminal(status, "retry_exhausted");
                    return 204;
                }
                return status;
            } catch (error) {
                if (controller.signal.aborted) return undefined;
                if (Number(reserved.attempts) >= maxDeliveryAttempts) {
                    markTerminal(0, "retry_exhausted");
                    return 204;
                }
                throw error;
            } finally {
                attempts.delete(controller);
                if (attempts.size === 0) inFlight.delete(subscription.id);
            }
        })();
        pendingSends.set(key, job);
        try {
            return await job;
        } finally {
            if (pendingSends.get(key) === job) pendingSends.delete(key);
        }
    }

    return {
        authorizeResources(check: typeof authorizeResources) {
            authorizeResources = check;
        },
        onRevoke(listener: (id: string) => void) {
            revocations.add(listener);
        },
        cancelPending(id: string) {
            for (const attempt of inFlight.get(id) ?? []) attempt.abort();
        },
        connection(owner: string, topic: string) {
            recordLegacyCutovers(db);
            const row = db
                .prepare(
                    `SELECT channel.id, channel.generation, channel.started_at, MAX(sub.expires_at) AS expires, MIN(sub.expires_at) AS next_change
                FROM mcp_event_channels channel JOIN demo_subscriptions sub ON sub.owner=channel.owner AND sub.topic=channel.topic
                WHERE channel.owner=? AND channel.topic=? AND sub.expires_at>? GROUP BY channel.id`
                )
                .get(owner, topic, Date.now());
            if (!row) return null;
            const rows = targets.all(owner, topic, Date.now());
            const cutoff = db
                .prepare("SELECT quarantined_at,retention_until FROM mcp_legacy_cutovers WHERE owner=? AND topic=?")
                .get(owner, topic);
            const selected = new Map<
                string,
                { containerId: string; chatId: string; self: boolean; startedAt: number }
            >();
            for (const entry of rows) {
                if (isUnprovenLegacyScope(entry)) continue;
                if (typeof entry.container_id !== "string" || typeof entry.chat_id !== "string") continue;
                const key = JSON.stringify([entry.container_id, entry.chat_id]);
                const prior = selected.get(key);
                const startedAt = Number(entry.started_at ?? row.started_at);
                selected.set(key, {
                    containerId: entry.container_id,
                    chatId: entry.chat_id,
                    self: entry.include_self === 1 || prior?.self === true,
                    startedAt: Math.min(startedAt, prior?.startedAt ?? startedAt),
                });
            }
            return {
                id: row.id,
                generation: row.generation,
                startedAt: row.started_at,
                expires: row.expires,
                nextChange: row.next_change,
                // A callback record proves neither historical conversation
                // scope nor producer readiness. No legacy retention override.
                legacyBroad: false,
                legacyQuarantined: rows.filter(isUnprovenLegacyScope).length,
                legacyCutoffAt: cutoff?.quarantined_at ?? null,
                legacyRetainUntil: cutoff?.retention_until ?? null,
                ready: rows.some(entry => !isUnprovenLegacyScope(entry)),
                status: rows.some(entry => !isUnprovenLegacyScope(entry)) ? "ready" : "legacy_scope_unproven",
                migration: "historical_evidence_verifier_pending",
                scopes: [...selected.values()].sort(
                    (a, b) => a.containerId.localeCompare(b.containerId) || a.chatId.localeCompare(b.chatId)
                ),
            };
        },
        isActive(id: string, owner: string, topic: string, generation: string, envelope?: Record<string, unknown>) {
            const subscription = active.get(id, owner, topic, generation, Date.now());
            if (subscription)
                return (
                    typeof subscription.url === "string" &&
                    !isUnprovenLegacyScope(subscription) &&
                    eventCallback(subscription.url) !== null &&
                    (!envelope || eventMatchesScope(subscription, JSON.stringify(envelope)))
                );
            if (!channel.get(id, owner, topic, generation, owner, topic, Date.now())) return false;
            return targets
                .all(owner, topic, Date.now())
                .some(
                    target =>
                        !isUnprovenLegacyScope(target) &&
                        (!envelope || eventMatchesScope(target, JSON.stringify(envelope)))
                );
        },

        beginVerification(id: string) {
            verifications.get(id)?.abort();
            const controller = new AbortController();
            verifications.set(id, controller);
            return {
                signal: controller.signal,
                close() {
                    if (verifications.get(id) === controller) verifications.delete(id);
                },
            };
        },

        verify(url: URL, subscription: Parameters<typeof postSigned>[1], challenge: string, signal: AbortSignal) {
            return send(
                url,
                subscription,
                `verify_${randomUUID()}`,
                JSON.stringify({ type: "verification", challenge }),
                signal
            );
        },

        revoke(id: string, owner: string) {
            db.exec("BEGIN IMMEDIATE");
            try {
                if (remove.run(id, owner).changes) {
                    removeStart.run(id);
                    removeGrant.run(id);
                    removeScope.run(id);
                    removeReceipts.run(id);
                    removeAttempts.run(id);
                    removeRotation.run(id);
                    removeRegistrationProof.run(id);
                    db.prepare("DELETE FROM mcp_subscription_resources WHERE id=?").run(id);
                    db.prepare("DELETE FROM mcp_resource_event_state WHERE id=?").run(id);
                    db.prepare(
                        "UPDATE mcp_legacy_scope_migrations SET state='retired',reason='explicitly_revoked' WHERE subscription_id=? AND owner=?"
                    ).run(id, owner);
                }
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
            verifications.get(id)?.abort();
            for (const attempt of inFlight.get(id) ?? []) attempt.abort();
            for (const listener of revocations) listener(id);
        },

        async deliver({ owner, subscriptionId, generation, event, queuedAt }: z.infer<typeof deliveryRequest>) {
            recordLegacyCutovers(db);
            const cutoffRecord = db
                .prepare("SELECT retention_until FROM mcp_legacy_cutovers WHERE owner=? AND topic=?")
                .get(owner, event.data.topic);
            // Serialize once: byte limit and signature cover the same bytes.
            // 204 here acknowledges draining internal queued work, not webhook
            // acceptance; only callback 2xx creates a delivery receipt.
            const body = JSON.stringify(event);
            const single = active.get(subscriptionId, owner, event.data.topic, generation, Date.now());
            const shared =
                !single &&
                channel.get(subscriptionId, owner, event.data.topic, generation, owner, event.data.topic, Date.now());
            if (!single && !shared) return undefined;
            const destinations = single ? [single] : targets.all(owner, event.data.topic, Date.now());
            let pending = false;
            let suspended = false;
            for (const entry of destinations) {
                const subscription = entry as {
                    id: string;
                    url: string;
                    secret: string;
                    generation: string;
                    started_at?: number;
                };
                if (!active.get(subscription.id, owner, event.data.topic, subscription.generation, Date.now()))
                    continue;
                if (Date.parse(event.timestamp) + 999 < Number(subscription.started_at ?? 0)) continue;
                if (isUnprovenLegacyScope(entry)) {
                    // Unknown legacy is not a recipient of new work. Missing
                    // private insertion timing (e.g. native PDF/file producers)
                    // is not proof that it belongs to the pre-cutover queue.
                    const cutoff = Number(entry.quarantined_at);
                    const deadline = Math.min(
                        Number(entry.original_expires_at),
                        cutoff + legacyRetryWindowMs,
                        Number(cutoffRecord?.retention_until ?? 0)
                    );
                    if (
                        single ||
                        (Number.isSafeInteger(queuedAt) &&
                            Number.isSafeInteger(cutoff) &&
                            queuedAt! < cutoff &&
                            Date.now() < deadline)
                    )
                        suspended = true;
                    continue;
                }
                if (Number.isSafeInteger(queuedAt) && queuedAt! < Number(subscription.started_at ?? 0)) continue;
                if (!eventMatchesScope(entry, event.data.text)) continue;
                try {
                    const status = await sendOnce(subscription, owner, event, body);
                    if (isLegacyScopeSuspended(status)) {
                        suspended = true;
                        continue;
                    }
                    if (status === undefined) {
                        if (single) return undefined;
                        continue;
                    }
                    if (status >= 200 && status < 300) continue;
                    if ([401, 403, 404, 410].includes(status)) {
                        this.revoke(subscription.id, owner);
                        if (single) return status;
                    } else if (single) return status;
                    else pending = true;
                } catch (error) {
                    if (single) throw error;
                    pending = true;
                }
            }
            return pending ? 503 : suspended ? legacyScopeSuspended : 204;
        },
    };
}

export function createEventDeliveryApp(
    delivery: ReturnType<typeof createEventDelivery>,
    pdfEvents?: ReturnType<typeof createPdfEvents>
) {
    const app = express();
    app.disable("x-powered-by");
    pdfEvents?.registerPrivate(app);
    app.post("/connection", express.json({ limit: "1kb" }), (req, res) => {
        const input = z
            .strictObject({ owner: z.string().min(1).max(64), topic: z.string().min(1).max(64) })
            .safeParse(req.body);
        if (!input.success) {
            res.sendStatus(400);
            return;
        }
        res.json({ connection: delivery.connection(input.data.owner, input.data.topic) });
    });
    app.post("/deliver", express.json({ limit: "1mb" }), async (req, res) => {
        const input = deliveryRequest.safeParse(req.body);
        if (!input.success) {
            res.sendStatus(400);
            return;
        }
        try {
            const status = await delivery.deliver(input.data);
            if (status === undefined) res.sendStatus(410);
            else if (isLegacyScopeSuspended(status)) res.json(status);
            else res.json({ status });
        } catch {
            res.sendStatus(502);
        }
    });
    return app;
}
