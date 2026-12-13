import type { Express } from "express";
import { authorizeEventDelivery } from "./event-authorization.ts";
import { publishedAttachmentEnvelope } from "./published-attachment-access.mjs";
import type { createEventDelivery } from "./event-delivery.ts";

export function registerPublishedAttachmentAccess(
    app: Express,
    owner: string,
    lookup: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
    delivery: ReturnType<typeof createEventDelivery>
) {
    app.get("/internal/ladybird-auto-attachment-access", async (req, res) => {
        res.set("Cache-Control", "no-store");
        const artifactId = req.get("X-Ladybird-Artifact") ?? "";
        const filename = req.get("X-Ladybird-Artifact-File") ?? "";
        const generation = req.get("X-Ladybird-Attachment-Grant") ?? "";
        if (
            !/^[a-f0-9]{48}$/.test(artifactId) ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(filename) ||
            !/^[a-f0-9]{32}$/.test(generation)
        ) {
            res.sendStatus(403);
            return;
        }
        try {
            const result = await lookup({ owner, action: "attachment_manifest", artifactId, filename });
            const manifest = result.manifest as Record<string, any> | undefined;
            if (
                !manifest ||
                manifest.version !== 1 ||
                manifest.owner !== owner ||
                manifest.artifactId !== artifactId ||
                manifest.generation !== generation ||
                manifest.expiresAt <= Date.now() ||
                !Array.isArray(manifest.files) ||
                !manifest.files.some(file => file.name === filename)
            ) {
                res.sendStatus(403);
                return;
            }
            const envelope = publishedAttachmentEnvelope(manifest);
            const event = {
                timestamp: new Date(manifest.timestamp * 1000).toISOString(),
                data: { text: JSON.stringify(envelope) },
            };
            const allowed =
                authorizeEventDelivery(event) &&
                delivery.isActive(manifest.channelId, owner, manifest.topic, generation, envelope);
            res.sendStatus(allowed ? 204 : 403);
        } catch {
            res.sendStatus(403);
        }
    });
}
