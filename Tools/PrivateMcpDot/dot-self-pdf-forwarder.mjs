import { readPermissions, effectivePermission } from "./browser-permissions.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deliverSelfPdf } from "./dot-event-delivery.mjs";
import { profileEventParts } from "./dot-whatsapp-profiles.mjs";

const key = "Symbol.for('ladybird.whatsapp.self-pdfs.v2')";
const source = readFileSync(new URL("./whatsapp-self-pdfs.js", import.meta.url), "utf8");
const maxBytes = 32 * 1024 * 1024;
const blockSize = 128 * 1024;
const retryWindowMs = 30 * 60_000;

export function createSelfPdfForwarder({
    db,
    config,
    containerId = "personal",
    subscriptionId,
    tool,
    extract,
    encrypt,
    decrypt,
    status,
    sendPdf = deliverSelfPdf,
}) {
    const generation = config.subscription?.generation;
    if (!subscriptionId || !generation || !Number.isSafeInteger(config.selfPdfNotBefore) || config.selfPdfNotBefore < 1)
        return null;

    db.exec(`CREATE TABLE IF NOT EXISTS self_pdf_jobs (
        id TEXT PRIMARY KEY, subscription TEXT NOT NULL, payload BLOB, created INTEGER NOT NULL,
        due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    )`);
    if (
        !db
            .prepare("PRAGMA table_info(self_pdf_jobs)")
            .all()
            .some(column => column.name === "generation")
    ) {
        db.exec("ALTER TABLE self_pdf_jobs ADD COLUMN generation TEXT");
    }
    if (
        !db
            .prepare("PRAGMA table_info(self_pdf_jobs)")
            .all()
            .some(column => column.name === "profile")
    ) {
        db.exec("ALTER TABLE self_pdf_jobs ADD COLUMN profile TEXT NOT NULL DEFAULT 'personal'");
    }
    const since = Math.max(config.selfPdfNotBefore, Math.floor((config.subscription?.startedAt ?? 0) / 1000));
    const insert =
        db.prepare(`INSERT OR IGNORE INTO self_pdf_jobs (id, subscription, generation, payload, created, due, profile)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const next = db.prepare(`SELECT * FROM self_pdf_jobs
        WHERE subscription = ? AND generation = ? AND profile = ? AND payload IS NOT NULL AND due <= ? ORDER BY created, rowid LIMIT 1`);
    const finish = db.prepare("UPDATE self_pdf_jobs SET payload = NULL WHERE id = ?");
    const retry = db.prepare("UPDATE self_pdf_jobs SET due = ?, attempts = attempts + 1 WHERE id = ?");
    // Keep only deduplication IDs after delivery. Never persist the PDF in the queue.
    db.prepare(
        `UPDATE self_pdf_jobs SET payload = NULL WHERE profile = ? AND payload IS NOT NULL AND (
        created < ? OR subscription <> ? OR generation IS NULL OR generation <> ?
    )`
    ).run(containerId, Date.now() - retryWindowMs, subscriptionId, generation);

    async function evaluate(tabId, script) {
        return extract(await tool("eval_js", { tab_id: tabId, script }));
    }

    const result = expression => "return {ladybirdToDot:true,message:" + expression + "};";
    async function readPdf(tabId, job) {
        const id = JSON.stringify(job.id);
        const model = "globalThis[" + key + "]";
        try {
            const metadata = await evaluate(
                tabId,
                result(`await ${model}?.begin(${id}, ${job.timestamp}, ${maxBytes})`)
            );
            if (metadata?.tooLarge) return false;
            if (!Number.isSafeInteger(metadata?.size) || metadata.size < 5 || metadata.size > maxBytes) return null;
            const content = Buffer.alloc(metadata.size);
            for (let offset = 0; offset < metadata.size; offset += blockSize) {
                const part = await evaluate(tabId, result(`await ${model}?.part(${id}, ${offset})`));
                const byteCount = Math.min(blockSize, metadata.size - offset);
                if (
                    typeof part !== "string" ||
                    part.length !== Math.ceil(byteCount / 3) * 4 ||
                    !/^[A-Za-z0-9+/]+={0,2}$/.test(part) ||
                    content.write(part, offset, byteCount, "base64") !== byteCount
                ) {
                    return null;
                }
            }
            if (!content.subarray(0, 5).equals(Buffer.from("%PDF-"))) return false;
            if (
                typeof metadata.hash === "string" &&
                /^[A-Za-z0-9+/]{43}=$/.test(metadata.hash) &&
                createHash("sha256").update(content).digest("base64") !== metadata.hash
            )
                return null;
            return content;
        } finally {
            await evaluate(tabId, `${model}?.release(${id}); ` + result("true")).catch(() => {});
        }
    }

    return {
        async run(tabId, { acquire = true } = {}) {
            let effectiveSince = since;
            if (process.env.LADYBIRD_PERMISSIONS_FILE) {
                const permission = effectivePermission(
                    readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE),
                    containerId,
                    "https://web.whatsapp.com/"
                );
                if (
                    permission.mode === "blocked" ||
                    permission.events !== true ||
                    (permission.mode !== "full" && permission.documents !== true)
                )
                    return;
                effectiveSince = Math.max(since, permission.events_since ?? 0);
            }
            const events = acquire
                ? await evaluate(
                      tabId,
                      `
                if (location.origin !== "https://web.whatsapp.com") return null;
                const { Msg } = window.require("WAWebCollections");
                const me = window.require("WAWebUserPrefsMeUser");
                const serialize = id => typeof id === "string" ? id :
                    (id?._serialized ?? (typeof id?.$1 === "string" ? id.$1 : null));
                const own = new Set([me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.(), me.getMaybeMeUser?.()]
                    .map(serialize).filter(Boolean));
                const observer = (${source})(Msg, own, ${since}, () => console.debug('ladybird-page-event-ready'));
                return {ladybirdToDot:true, message:observer?.read() ?? []};
            `
                  )
                : [];
            if (!Array.isArray(events)) return;
            const now = Date.now();
            const acknowledged = [];
            for (const item of events) {
                if (
                    typeof item?.id !== "string" ||
                    item.id.length > 256 ||
                    !Number.isSafeInteger(item.timestamp) ||
                    item.timestamp < effectiveSince ||
                    item.timestamp * 1000 < now - retryWindowMs
                )
                    continue;
                const id =
                    "wa_" +
                    createHash("sha256")
                        .update(JSON.stringify(["ladybird-self-pdf", ...profileEventParts(containerId), item.id]))
                        .digest("hex");
                insert.run(id, subscriptionId, generation, encrypt(JSON.stringify(item)), now, now, containerId);
                acknowledged.push(item.id);
            }
            if (acknowledged.length) {
                await evaluate(
                    tabId,
                    `globalThis[${key}]?.acknowledge(${JSON.stringify(acknowledged)}); ` + result("true")
                );
            }
            const row = next.get(subscriptionId, generation, containerId, Date.now());
            if (!row) return;
            const job = JSON.parse(decrypt(row.payload));
            if (job.timestamp < effectiveSince || now - row.created >= retryWindowMs) {
                finish.run(row.id);
                return;
            }
            let code;
            try {
                const pdf = await readPdf(tabId, job);
                if (pdf === false) {
                    finish.run(row.id);
                    status("Se omitió un adjunto inválido o que supera el límite de PDF.");
                    return;
                }
                if (pdf) {
                    code = await sendPdf(pdf, {
                        id: row.id,
                        containerId,
                        ...(config.selfChatId ? { chatId: config.selfChatId } : {}),
                        owner: config.owner,
                        subscriptionId,
                        generation,
                        topic: config.topic,
                        timestamp: job.timestamp,
                        name: typeof job.filename === "string" ? job.filename.slice(0, 120) : "",
                    });
                }
            } catch {
                // Keep the encrypted descriptor for another attempt.
            }
            if ((code >= 200 && code < 300) || code === 413 || code === 422) {
                finish.run(row.id);
                if (code < 300)
                    status("El broker procesó el evento PDF automático; esto no confirma un turno del cliente.");
                return;
            }
            const delays = [5_000, 15_000, 60_000, 180_000];
            retry.run(now + delays[Math.min(row.attempts, delays.length - 1)], row.id);
            if ([401, 403, 404, 410].includes(code)) return "refresh";
        },
        nextDue() {
            if (process.env.LADYBIRD_PERMISSIONS_FILE) {
                const permission = effectivePermission(
                    readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE),
                    containerId,
                    "https://web.whatsapp.com/"
                );
                if (
                    permission.mode === "blocked" ||
                    permission.events !== true ||
                    (permission.mode !== "full" && permission.documents !== true)
                )
                    return undefined;
            }
            return db
                .prepare(
                    `SELECT MIN(due) AS due FROM self_pdf_jobs
                WHERE subscription = ? AND generation = ? AND profile = ? AND payload IS NOT NULL`
                )
                .get(subscriptionId, generation, containerId)?.due;
        },
    };
}
