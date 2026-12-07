import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { createPdfEvents } from "./dot-pdf-event.ts";
import express from "express";
import { z } from "zod";
import { dotCallback, eventName, initializeEventSubscriptions, postSigned } from "./mcp-events.ts";

const deliveryRequest = z.strictObject({
    owner: z.string().min(1).max(64),
    subscriptionId: z.string().regex(/^[a-f0-9]{64}$/),
    generation: z.string().regex(/^[a-f0-9]{32}$/),
    event: z.strictObject({
        eventId: z.string().regex(/^(wa_|wa_link_|wa_file_|pdf_)[a-f0-9]{64}$/),
        name: z.literal(eventName),
        timestamp: z.iso.datetime(),
        data: z.strictObject({ topic: z.string().min(1).max(64), text: z.string().min(1).max(1000) }),
        cursor: z.null(),
    }),
});

export function createEventDelivery(db: DatabaseSync, send: typeof postSigned = postSigned) {
    initializeEventSubscriptions(db);
    const active = db.prepare(`
        SELECT sub.id, sub.url, sub.secret FROM demo_subscriptions sub
        JOIN demo_subscription_grants grant ON grant.id = sub.id
        WHERE sub.id = ? AND sub.owner = ? AND sub.topic = ? AND grant.generation = ? AND sub.expires_at > ?
    `);
    const remove = db.prepare("DELETE FROM demo_subscriptions WHERE id = ? AND owner = ?");
    const removeStart = db.prepare("DELETE FROM demo_subscription_starts WHERE id = ?");
    const removeGrant = db.prepare("DELETE FROM demo_subscription_grants WHERE id = ?");
    const inFlight = new Map<string, Set<AbortController>>();
    const verifications = new Map<string, AbortController>();

    return {
        isActive(id: string, owner: string, topic: string, generation: string) {
            const subscription = active.get(id, owner, topic, generation, Date.now());
            return typeof subscription?.url === "string" && dotCallback(subscription.url) !== null;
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
            return send(url, subscription, `verify_${randomUUID()}`, JSON.stringify({ type: "verification", challenge }), signal);
        },

        revoke(id: string, owner: string) {
            db.exec("BEGIN IMMEDIATE");
            try {
                if (remove.run(id, owner).changes) {
                    removeStart.run(id);
                    removeGrant.run(id);
                }
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
            verifications.get(id)?.abort();
            for (const attempt of inFlight.get(id) ?? []) attempt.abort();
        },

        async deliver({ owner, subscriptionId, generation, event }: z.infer<typeof deliveryRequest>) {
            const subscription = active.get(subscriptionId, owner, event.data.topic, generation, Date.now()) as
                | { id: string; url: string; secret: string }
                | undefined;
            if (!subscription) return undefined;

            const url = dotCallback(subscription.url);
            if (!url) return undefined;

            const controller = new AbortController();
            const attempts = inFlight.get(subscriptionId) ?? new Set<AbortController>();
            inFlight.set(subscriptionId, attempts);
            attempts.add(controller);
            try {
                const { status } = await send(
                    url,
                    subscription,
                    event.eventId,
                    JSON.stringify(event),
                    controller.signal
                );
                return controller.signal.aborted ? undefined : status;
            } catch (error) {
                if (controller.signal.aborted) return undefined;
                throw error;
            } finally {
                attempts.delete(controller);
                if (attempts.size === 0) inFlight.delete(subscriptionId);
            }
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
    app.post("/deliver", express.json({ limit: "8kb" }), async (req, res) => {
        const input = deliveryRequest.safeParse(req.body);
        if (!input.success) {
            res.sendStatus(400);
            return;
        }
        try {
            const status = await delivery.deliver(input.data);
            if (status === undefined) res.sendStatus(410);
            else res.json({ status });
        } catch {
            res.sendStatus(502);
        }
    });
    return app;
}
