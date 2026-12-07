import type { DatabaseSync } from "node:sqlite";
import type { createPdfEvents } from "./dot-pdf-event.ts";
import express from "express";
import { z } from "zod";
import { eventName, initializeEventSubscriptions, postSigned } from "./mcp-events.ts";

const deliveryRequest = z.strictObject({
    owner: z.string().min(1).max(64),
    subscriptionId: z.string().regex(/^[a-f0-9]{64}$/),
    event: z.strictObject({
        eventId: z.string().regex(/^(wa_|wa_link_|pdf_)[a-f0-9]{64}$/),
        name: z.literal(eventName),
        timestamp: z.iso.datetime(),
        data: z.strictObject({ topic: z.string().min(1).max(64), text: z.string().min(1).max(1000) }),
        cursor: z.null(),
    }),
});

export function createEventDelivery(db: DatabaseSync, send: typeof postSigned = postSigned) {
    initializeEventSubscriptions(db);
    const active = db.prepare(`
        SELECT id, url, secret FROM demo_subscriptions
        WHERE id = ? AND owner = ? AND topic = ? AND expires_at > ?
    `);
    const remove = db.prepare("DELETE FROM demo_subscriptions WHERE id = ? AND owner = ?");
    const removeStart = db.prepare("DELETE FROM demo_subscription_starts WHERE id = ?");
    const inFlight = new Map<string, Set<AbortController>>();

    return {
        isActive(id: string, owner: string, topic: string) {
            return active.get(id, owner, topic, Date.now()) !== undefined;
        },

        revoke(id: string, owner: string) {
            if (!remove.run(id, owner).changes) return;
            removeStart.run(id);
            for (const attempt of inFlight.get(id) ?? []) attempt.abort();
        },

        async deliver({ owner, subscriptionId, event }: z.infer<typeof deliveryRequest>) {
            const subscription = active.get(subscriptionId, owner, event.data.topic, Date.now()) as
                | { id: string; url: string; secret: string }
                | undefined;
            if (!subscription) return undefined;

            const url = new URL(subscription.url);
            if (
                url.protocol !== "https:" ||
                url.hostname !== "connectors.api.openai.com" ||
                url.port ||
                url.username ||
                url.password ||
                url.hash
            ) {
                return undefined;
            }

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
