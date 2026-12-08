import { readPermissions, effectivePermission } from "./browser-permissions.mjs";
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import { z } from "zod";
import { eventName } from "./mcp-events.ts";
import type { createEventDelivery } from "./event-delivery.ts";
import { profileEventParts, profilePattern } from "./dot-whatsapp-profiles.mjs";

const publicPath = "/ladybird/auto-attachments/";
const ttl = 10 * 60_000;
const maxPdfBytes = 32 * 1024 * 1024;
const maxSpoolBytes = 128 * 1024 * 1024;
const capabilityPattern = /^[A-Za-z0-9_-]{43}$/;
const item = z.strictObject({
    containerId: z.string().regex(profilePattern).default("personal"),
    chatId: z
        .string()
        .regex(/^chat_[0-9a-f]{36}$/)
        .optional(),
    subscriptionId: z.string().regex(/^[a-f0-9]{64}$/),
    generation: z.string().regex(/^[a-f0-9]{32}$/),
    owner: z.string().min(1).max(64),
    topic: z.string().min(1).max(64),
    id: z.string().regex(/^wa_[a-f0-9]{64}$/),
    timestamp: z.number().int().min(0).max(9_999_999_999),
    name: z.string().max(120),
});
const receipt = item.extend({
    expiresAt: z.number().int(),
    bytes: z.number().int().positive().max(maxPdfBytes),
});
type Receipt = z.infer<typeof receipt>;

export function createPdfEvents(
    origin: URL,
    directory: string,
    key: string,
    delivery: ReturnType<typeof createEventDelivery>,
    profiles: ReadonlyMap<string, number>
) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    let writing = false;

    function read(folder: string) {
        try {
            return receipt.parse(JSON.parse(readFileSync(join(folder, "receipt.json"), "utf8")));
        } catch {
            return null;
        }
    }

    function active(entry: Receipt | z.infer<typeof item>) {
        if (process.env.LADYBIRD_PERMISSIONS_FILE) {
            try {
                const permission = effectivePermission(
                    readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE),
                    entry.containerId,
                    "https://web.whatsapp.com/"
                );
                if (
                    permission.mode === "blocked" ||
                    (permission.documents !== true && permission.mode !== "full") ||
                    permission.events !== true ||
                    entry.timestamp < (permission.events_since ?? 0)
                )
                    return false;
            } catch {
                return false;
            }
        }
        const notBefore = profiles.get(entry.containerId);
        return (
            (entry.chatId !== undefined ||
                (notBefore !== undefined && notBefore > 0 && entry.timestamp >= notBefore)) &&
            delivery.isActive(entry.subscriptionId, entry.owner, entry.topic, entry.generation, {
                source: "whatsapp",
                tipo: "whatsapp_attachment",
                containerId: entry.containerId,
                chat_id: entry.chatId ?? null,
            })
        );
    }

    function prune(now: number) {
        let bytes = 0;
        let count = 0;
        for (const name of readdirSync(directory)) {
            if (!capabilityPattern.test(name)) continue;
            const folder = join(directory, name);
            const saved = read(folder);
            if (!saved || saved.expiresAt <= now || !active(saved)) {
                rmSync(folder, { recursive: true, force: true });
            } else {
                bytes += saved.bytes;
                count++;
            }
        }
        return { bytes, count };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    function scheduleExpiry() {
        clearTimeout(timer);
        if (closed || writing) return;
        // Reconcile once on startup/write, then wake at a known artifact's
        // exact deadline. No periodic directory or browser scan.
        prune(Date.now());
        const deadlines = readdirSync(directory)
            .filter(name => capabilityPattern.test(name))
            .map(name => read(join(directory, name))?.expiresAt)
            .filter((time): time is number => time !== undefined);
        if (!deadlines.length) return;
        timer = setTimeout(
            () => {
                try {
                    scheduleExpiry();
                } catch {
                    console.warn("No se pudo limpiar el directorio temporal de PDFs.");
                }
            },
            Math.max(0, Math.min(...deadlines) - Date.now())
        );
        timer.unref();
    }
    scheduleExpiry();

    return {
        close() {
            closed = true;
            clearTimeout(timer);
        },

        registerPublic(app: express.Express) {
            app.get(publicPath + ":capability", (req, res) => {
                res.set({
                    "Cache-Control": "private, no-store",
                    "Referrer-Policy": "no-referrer",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "sandbox; default-src 'none'",
                });
                const token = req.params.capability;
                if (typeof token !== "string") {
                    res.sendStatus(404);
                    return;
                }
                const folder = capabilityPattern.test(token) ? join(directory, token) : null;
                const saved = folder && read(folder);
                if (!folder || !saved || saved.expiresAt <= Date.now() || !active(saved)) {
                    res.sendStatus(404);
                    return;
                }
                res.attachment("documento.pdf").sendFile(join(folder, "file.pdf"), { cacheControl: false }, error => {
                    if (error && !res.headersSent) res.sendStatus(404);
                });
            });
        },

        registerPrivate(app: express.Express) {
            app.post(
                "/self-pdf",
                express.raw({ type: "application/pdf", limit: maxPdfBytes, inflate: false }),
                async (req, res) => {
                    let metadata: unknown;
                    try {
                        const encoded = req.get("X-Ladybird-Pdf") ?? "";
                        if (!/^[A-Za-z0-9_-]{1,2048}$/.test(encoded)) throw new Error("Metadatos inválidos");
                        metadata = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
                    } catch {
                        res.sendStatus(400);
                        return;
                    }
                    const parsed = item.safeParse(metadata);
                    if (
                        !parsed.success ||
                        !Buffer.isBuffer(req.body) ||
                        !req.body.subarray(0, 5).equals(Buffer.from("%PDF-"))
                    ) {
                        res.sendStatus(422);
                        return;
                    }
                    const entry = parsed.data;
                    if (!active(entry)) {
                        res.sendStatus(410);
                        return;
                    }
                    const bytes = req.body.length;
                    const now = Date.now();
                    const token = createHmac("sha256", key)
                        .update(
                            JSON.stringify([
                                "ladybird-self-pdf",
                                ...profileEventParts(entry.containerId),
                                entry.subscriptionId,
                                entry.generation,
                                entry.id,
                            ])
                        )
                        .digest("base64url");
                    const folder = join(directory, token);
                    if (writing) {
                        res.sendStatus(503);
                        return;
                    }
                    writing = true;
                    const saved = { ...entry, expiresAt: now + ttl, bytes };
                    try {
                        const usage = prune(now);
                        const previous = read(folder);
                        if (
                            (!previous && usage.count >= 32) ||
                            usage.bytes - (previous?.bytes ?? 0) + bytes > maxSpoolBytes
                        ) {
                            res.sendStatus(503);
                            return;
                        }
                        mkdirSync(folder, { recursive: true, mode: 0o700 });
                        await writeFile(join(folder, "next.pdf"), req.body, { mode: 0o600 });
                        await writeFile(join(folder, "next.json"), JSON.stringify(saved), { mode: 0o600 });
                        await rename(join(folder, "next.pdf"), join(folder, "file.pdf"));
                        await rename(join(folder, "next.json"), join(folder, "receipt.json"));
                    } catch {
                        res.sendStatus(503);
                        return;
                    } finally {
                        writing = false;
                        scheduleExpiry();
                    }
                    const name = entry.name.replace(/[\p{Cc}\p{Cf}/\\]/gu, "").trim() || "documento.pdf";
                    try {
                        const status = await delivery.deliver({
                            owner: entry.owner,
                            subscriptionId: entry.subscriptionId,
                            generation: entry.generation,
                            event: {
                                eventId: entry.id,
                                name: eventName,
                                timestamp: new Date(entry.timestamp * 1000).toISOString(),
                                cursor: null,
                                data: {
                                    topic: entry.topic,
                                    text: JSON.stringify({
                                        source: "whatsapp",
                                        containerId: entry.containerId,
                                        tipo: "whatsapp_attachment",
                                        chat_id: entry.chatId ?? null,
                                        chat: "Chat conmigo mismo",
                                        wa_message_id: entry.id,
                                        status: "ready",
                                        nombre: name,
                                        mime: "application/pdf",
                                        bytes,
                                        enlace: new URL(publicPath + token, origin).href,
                                        expires_at: saved.expiresAt,
                                    }),
                                },
                            },
                        });
                        if (status === undefined) res.sendStatus(410);
                        else res.json({ status });
                    } catch {
                        res.sendStatus(502);
                    }
                }
            );
        },
    };
}
