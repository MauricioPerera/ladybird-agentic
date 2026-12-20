import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { writePublishedAttachmentManifest } from "./published-attachment-access.mjs";
import { profilePattern } from "./dot-whatsapp-profiles.mjs";
import { folioContext } from "./audio-document.mjs";

const observerKey = "Symbol.for('ladybird.whatsapp.attachment-links.v3')";
const linkTtlSeconds = 600;
const maxBytes = 32 * 1024 * 1024;
const partBytes = 196608;
const kinds = new Set(["document", "image", "video", "audio", "ptt", "sticker"]);
const suffixes = new Map([
    ["application/pdf", ".pdf"],
    ["image/jpeg", ".jpg"],
    ["image/png", ".png"],
    ["image/webp", ".webp"],
    ["image/gif", ".gif"],
    ["video/mp4", ".mp4"],
    ["audio/mpeg", ".mp3"],
    ["audio/ogg", ".ogg"],
    ["audio/mp4", ".m4a"],
]);

export function signedAttachmentUrl(origin, id, filename, expires, generation, secret) {
    const path = "/ladybird/auto-attachments/" + id + "/" + filename;
    const signature = createHash("md5")
        .update(String(expires) + path + " " + generation + " " + secret)
        .digest("base64url");
    return origin + path + "?sig=" + signature + "&expires=" + expires + "&grant=" + generation;
}

function filenames(raw, mime) {
    const clean = (typeof raw === "string" ? raw : "")
        .normalize("NFC")
        .replace(/[\p{Cc}\p{Cf}/\\]/gu, "")
        .trim()
        .slice(0, 120);
    const name = clean || "adjunto" + (suffixes.get(mime.split(";", 1)[0]) ?? ".bin");
    let path = name
        .normalize("NFKD")
        .replace(/[^A-Za-z0-9._-]/g, "_")
        .replace(/^[._-]+/, "");
    path = path.slice(0, 159); // Match the existing Nginx filename capture.
    if (!path) path = "adjunto.bin";
    return { name, path };
}

async function previewPdf(path, expectedBytes, previewSocket) {
    if (expectedBytes > 8 * 1024 * 1024) return null;
    const pdf = await readFile(path);
    const header = Buffer.alloc(8);
    header.write("VPIC");
    header.writeUInt32BE(pdf.length, 4);
    const response = await new Promise((resolve, reject) => {
        const socket = createConnection(previewSocket);
        const blocks = [];
        let received = 0;
        socket.setTimeout(35_000, () => socket.destroy(new Error("La vista previa expiró.")));
        socket.on("connect", () => {
            socket.write(header);
            socket.write(pdf);
        });
        socket.on("error", reject);
        socket.on("data", block => {
            received += block.length;
            if (received > 2 * 1024 * 1024) {
                socket.destroy(new Error("La vista previa supera el tamaño esperado."));
                return;
            }
            blocks.push(block);
        });
        socket.on("end", () => resolve(Buffer.concat(blocks, received)));
    });
    if (response.length < 5 || response.readUInt32BE() !== response.length - 4) return null;
    const { result } = JSON.parse(response.subarray(4).toString("utf8"));
    if (
        !result ||
        result.mode !== "preview" ||
        typeof result.preview !== "string" ||
        result.sha256 !== createHash("sha256").update(pdf).digest("hex")
    )
        return null;
    const jpeg = Buffer.from(result.preview, "base64");
    if (jpeg.length < 4 || jpeg[0] !== 255 || jpeg[1] !== 216) return null;
    return { jpeg, pages: result.preview_pages };
}

export function createAttachmentForwarding({
    db,
    encrypt,
    decrypt,
    tool,
    extract,
    directory,
    enqueue,
    wasScheduled,
    source,
    subscriptionStart,
    origin,
    generation,
    selfPdfNotBefore = 0,
    secret,
    report,
    containerId,
    owner,
    topic,
    channelId,
    root,
    currentPermission,
    previewSocket = "/run/ladybird-unkernel-pdf.sock",
    head = fetch,
    legacyWasScheduled,
}) {
    const originUrl = new URL(origin);
    if (
        originUrl.protocol !== "https:" ||
        originUrl.origin !== origin ||
        !profilePattern.test(containerId ?? "") ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(owner ?? "") ||
        typeof topic !== "string" ||
        !topic ||
        topic.length > 64 ||
        !/^[a-f0-9]{64}$/.test(channelId ?? "") ||
        !/^[a-f0-9]{32}$/.test(generation ?? "") ||
        !isAbsolute(root ?? "") ||
        typeof secret !== "string" ||
        !secret ||
        typeof currentPermission !== "function" ||
        !Number.isSafeInteger(subscriptionStart) ||
        subscriptionStart < 0 ||
        !Number.isSafeInteger(selfPdfNotBefore) ||
        selfPdfNotBefore < 0 ||
        typeof directory.selfChat !== "function"
    )
        throw new Error("Invalid attachment producer scope/configuration");
    db.exec(
        "CREATE TABLE IF NOT EXISTS attachment_jobs (id TEXT PRIMARY KEY, payload BLOB NOT NULL, " +
            "due INTEGER NOT NULL, received INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)"
    );
    const columns = new Set(
        db
            .prepare("PRAGMA table_info(attachment_jobs)")
            .all()
            .map(column => column.name)
    );
    for (const name of ["generation", "container_id", "owner", "channel_id"]) {
        if (!columns.has(name)) db.exec("ALTER TABLE attachment_jobs ADD COLUMN " + name + " TEXT");
    }
    // Legacy rows have no authoritative profile/owner binding. Do not adopt or
    // delete them implicitly, and never purge jobs belonging to another profile.
    db.exec(`CREATE TABLE IF NOT EXISTS attachment_publications (
        artifact_id TEXT PRIMARY KEY, owner TEXT NOT NULL, container_id TEXT NOT NULL,
        generation TEXT NOT NULL, event_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        cleanup_due INTEGER NOT NULL, files TEXT NOT NULL)`);
    const put = db.prepare(
        "INSERT OR IGNORE INTO attachment_jobs(id,payload,due,received,generation,container_id,owner,channel_id) VALUES(?,?,?,?,?,?,?,?)"
    );
    const next = db.prepare(
        "SELECT * FROM attachment_jobs WHERE generation=? AND container_id=? AND owner=? AND channel_id=? ORDER BY due,received,rowid LIMIT 1"
    );
    const remove = db.prepare(
        "DELETE FROM attachment_jobs WHERE id=? AND generation=? AND container_id=? AND owner=? AND channel_id=?"
    );
    const retry = db.prepare(
        "UPDATE attachment_jobs SET due=?, attempts=attempts+1 WHERE id=? AND generation=? AND container_id=? AND owner=? AND channel_id=?"
    );
    const scope = [generation, containerId, owner, channelId];
    const rememberPublication = db.prepare("INSERT INTO attachment_publications VALUES(?,?,?,?,?,?,?,?)");
    const publicationsDue = db.prepare(
        "SELECT * FROM attachment_publications WHERE owner=? AND container_id=? AND cleanup_due<=? ORDER BY cleanup_due"
    );
    let cleanupTimer,
        cleaning,
        delivering,
        closed = false;
    const evalTab = async (tab, script) => extract(await tool("eval_js", { tab_id: tab, script }));
    const expression = text => "return {ladybirdToDot:true,message:" + text + "};";

    function permitted(timestamp) {
        try {
            const grant = currentPermission(containerId, "https://web.whatsapp.com/");
            return (
                grant &&
                grant.mode !== "blocked" &&
                grant.events === true &&
                (grant.documents === true || grant.mode === "full") &&
                (timestamp === undefined || timestamp >= (grant.events_since ?? 0))
            );
        } catch {
            return false;
        }
    }
    function selected(event) {
        if (!event || typeof event.watchId !== "string") return undefined;
        const watch = directory.active(event.watchId);
        if (
            !watch ||
            watch.id !== event.watchId ||
            !Number.isSafeInteger(watch.since) ||
            event.timestamp * 1000 < Math.max(subscriptionStart, watch.since) ||
            (event.self === true && directory.selfChat()?.id !== event.watchId)
        )
            return undefined;
        return watch;
    }
    const authorized = event => selected(event) && permitted(event.timestamp);
    function offer(event) {
        if (
            !authorized(event) ||
            !kinds.has(event.kind) ||
            typeof event.messageId !== "string" ||
            !event.messageId ||
            event.messageId.length > 256 ||
            !Number.isSafeInteger(event.timestamp) ||
            event.timestamp * 1000 < subscriptionStart ||
            !/^chat_[a-f0-9]{36}$/.test(event.watchId)
        )
            return;
        const id =
            "wa_file_" +
            createHash("sha256")
                .update(JSON.stringify(["ladybird-attachment", owner, containerId, event.watchId, event.messageId]))
                .digest("hex");
        if (!wasScheduled(id) && legacyWasScheduled?.(event) !== true)
            put.run(id, encrypt(JSON.stringify(event)), Date.now(), Date.now(), ...scope);
        return event.messageId;
    }
    async function acquire(tab, { event = false, control = false } = {}) {
        if (closed || (!event && !control) || !permitted()) return;
        const result = await evalTab(
            tab,
            `
            if(location.origin!=='https://web.whatsapp.com') return null;
            const {Msg}=window.require('WAWebCollections');
            const p=window.require('WAWebUserPrefsMeUser');
            const jid=x=>typeof x==='string'?x:x?._serialized??x?.$1;
            const own=new Set([p.getMaybeMePnUser?.(),p.getMaybeMeLidUser?.(),p.getMaybeMeUser?.()].map(jid).filter(Boolean));
            const watcher=(${source})(Msg,own,()=>console.debug('ladybird-page-event-ready'));
            if(!watcher) return null;
            watcher.update(${JSON.stringify([...directory.watches(),directory.inbox?.()].filter(Boolean))},${subscriptionStart},${selfPdfNotBefore});
            return {ladybirdToDot:true,message:{events:watcher.read()}};
        `
        );
        if (!Array.isArray(result?.events)) return;
        const ids = result.events.map(offer).filter(Boolean);
        if (ids.length)
            await evalTab(
                tab,
                `globalThis[${observerKey}]?.acknowledge(${JSON.stringify(ids)}); ` + expression("true")
            );
    }
    async function deletePublication(id, files) {
        if (!/^[a-f0-9]{48}$/.test(id)) throw new Error("Invalid publication identity");
        const folder = join(await realpath(root), id);
        const info = await lstat(folder).catch(error => (error.code === "ENOENT" ? null : Promise.reject(error)));
        if (!info) return;
        if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(folder)) !== folder)
            throw new Error("Unsafe publication path");
        for (const name of [...files, ".manifest.json"]) {
            if (name !== ".manifest.json" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(name))
                throw new Error("Invalid publication file");
            await unlink(join(folder, name)).catch(error => {
                if (error.code !== "ENOENT") throw error;
            });
        }
        await rmdir(folder);
    }
    function scheduleCleanup() {
        clearTimeout(cleanupTimer);
        if (closed) return;
        const due = db
            .prepare("SELECT MIN(cleanup_due) due FROM attachment_publications WHERE owner=? AND container_id=?")
            .get(owner, containerId)?.due;
        if (typeof due === "number") {
            cleanupTimer = setTimeout(
                () => {
                    void cleanupDue().catch(() => report("No se pudo limpiar un adjunto vencido."));
                },
                Math.max(0, due - Date.now())
            );
            cleanupTimer.unref?.();
        }
    }
    async function cleanupDue() {
        if (cleaning) return cleaning;
        cleaning = (async () => {
            for (const publication of publicationsDue.all(owner, containerId, Date.now())) {
                try {
                    await deletePublication(publication.artifact_id, JSON.parse(publication.files));
                    db.prepare(
                        "DELETE FROM attachment_publications WHERE artifact_id=? AND owner=? AND container_id=?"
                    ).run(publication.artifact_id, owner, containerId);
                } catch {
                    // Retry this known artifact only; never enumerate the spool.
                    db.prepare(
                        "UPDATE attachment_publications SET cleanup_due=? WHERE artifact_id=? AND owner=? AND container_id=?"
                    ).run(Date.now() + 60_000, publication.artifact_id, owner, containerId);
                }
            }
        })();
        try {
            await cleaning;
        } finally {
            cleaning = undefined;
            scheduleCleanup();
        }
    }
    async function retire(file) {
        if (!file?._artifact) return;
        try {
            await deletePublication(file._artifact, file._files);
            db.prepare("DELETE FROM attachment_publications WHERE artifact_id=? AND owner=? AND container_id=?").run(
                file._artifact,
                owner,
                containerId
            );
        } catch {
            db.prepare(
                "UPDATE attachment_publications SET cleanup_due=? WHERE artifact_id=? AND owner=? AND container_id=?"
            ).run(Date.now() + 60_000, file._artifact, owner, containerId);
        }
        scheduleCleanup();
    }
    async function createLink(tab, event, eventId) {
        if (!authorized(event)) return null;
        const message = JSON.stringify(event.messageId);
        const expected = JSON.stringify({ ...event, limit: maxBytes });
        let artifact,
            files = [],
            complete = false;
        try {
            const metadata = await evalTab(
                tab,
                expression(`await globalThis[${observerKey}]?.begin(${message},${expected})`)
            );
            if (!authorized(event)) return null;
            if (metadata?.status === "too_large") return { status: "too_large" };
            if (
                metadata?.status !== "ready" ||
                !Number.isSafeInteger(metadata.size) ||
                metadata.size < 1 ||
                metadata.size > maxBytes
            )
                return null;
            const sourceHashPresent = metadata.filehash !== undefined;
            if (
                sourceHashPresent &&
                (typeof metadata.filehash !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(metadata.filehash))
            )
                return null;
            const mime =
                typeof metadata.mime === "string" && /^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;.{0,45})?$/i.test(metadata.mime)
                    ? metadata.mime
                    : "application/octet-stream";
            const filename = filenames(metadata.filename, mime);
            if (filename.path === "vista-previa.jpg") filename.path = "original-" + filename.path;
            artifact = randomBytes(24).toString("hex");
            const folder = join(root, artifact),
                path = join(folder, filename.path);
            files.push(filename.path);
            await mkdir(folder, { mode: 0o700 });
            const output = await open(path, "wx", 0o600),
                digest = createHash("sha256");
            let sha;
            try {
                for (let offset = 0; offset < metadata.size; offset += partBytes) {
                    if (!authorized(event)) return null;
                    const part = await evalTab(
                        tab,
                        expression(`await globalThis[${observerKey}]?.part(${message},${offset})`)
                    );
                    if (typeof part !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(part))
                        throw new Error("Parte del adjunto no disponible.");
                    const binary = Buffer.from(part, "base64");
                    if (
                        binary.length !== Math.min(partBytes, metadata.size - offset) ||
                        binary.toString("base64") !== part
                    )
                        throw new Error("Longitud inesperada del adjunto.");
                    digest.update(binary);
                    await output.writeFile(binary);
                }
                sha = digest.digest();
                if (sourceHashPresent && metadata.filehash !== sha.toString("base64"))
                    throw new Error("No coincide la integridad del adjunto.");
                await output.sync();
            } finally {
                await output.close();
            }
            if (!authorized(event)) return null;
            let preview;
            if (mime === "application/pdf") {
                preview = await previewPdf(path, metadata.size, previewSocket).catch(() => null);
                if (preview) {
                    await writeFile(join(folder, "vista-previa.jpg"), preview.jpeg, { flag: "wx", mode: 0o600 });
                    files.push("vista-previa.jpg");
                }
            }
            if (!authorized(event)) return null;
            const expiry = Math.floor(Date.now() / 1000) + linkTtlSeconds;
            const manifest = {
                version: 1,
                artifactId: artifact,
                owner,
                topic,
                containerId,
                chatId: event.watchId,
                channelId,
                generation,
                eventId,
                timestamp: event.timestamp,
                expiresAt: expiry * 1000,
                files: [
                    { name: filename.path, bytes: metadata.size, sha256: sha.toString("hex") },
                    ...(preview
                        ? [{ name: "vista-previa.jpg", bytes: preview.jpeg.length, sha256: hashBytes(preview.jpeg) }]
                        : []),
                ],
            };
            await writePublishedAttachmentManifest(root, manifest);
            rememberPublication.run(
                artifact,
                owner,
                containerId,
                generation,
                eventId,
                expiry * 1000,
                expiry * 1000,
                JSON.stringify(files)
            );
            // Publication becomes group-readable only after its private manifest
            // and expiry ledger exist. The public auth_request rechecks access.
            for (const name of files) await chmod(join(folder, name), 0o640);
            await chmod(folder, 0o2750);
            if (!authorized(event)) return null;
            const enlace = signedAttachmentUrl(origin, artifact, filename.path, expiry, generation, secret);
            for (const [index, name] of files.entries()) {
                if (!authorized(event)) return null;
                const url = signedAttachmentUrl(origin, artifact, name, expiry, generation, secret);
                const published = await head(url, {
                    method: "HEAD",
                    redirect: "error",
                    signal: AbortSignal.timeout(5000),
                });
                if (!published.ok || Number(published.headers.get("content-length")) !== manifest.files[index].bytes)
                    throw new Error("El enlace del adjunto todavía no está disponible.");
            }
            if (!authorized(event)) return null;
            complete = true;
            scheduleCleanup();
            return {
                status: "ready",
                nombre: filename.name,
                mime,
                bytes: metadata.size,
                sha256: sha.toString("hex"),
                source_hash_verified: sourceHashPresent,
                enlace,
                expires_at: expiry * 1000,
                _artifact: artifact,
                _files: files,
                ...(preview
                    ? {
                          vista_previa: signedAttachmentUrl(
                              origin,
                              artifact,
                              "vista-previa.jpg",
                              expiry,
                              generation,
                              secret
                          ),
                          paginas_en_vista: preview.pages,
                      }
                    : {}),
            };
        } finally {
            await evalTab(tab, `globalThis[${observerKey}]?.release(${message}); ` + expression("true")).catch(
                () => {}
            );
            if (!complete && artifact) {
                try {
                    await deletePublication(artifact, files);
                    db.prepare(
                        "DELETE FROM attachment_publications WHERE artifact_id=? AND owner=? AND container_id=?"
                    ).run(artifact, owner, containerId);
                } catch {
                    db.prepare("INSERT OR IGNORE INTO attachment_publications VALUES(?,?,?,?,?,?,?,?)").run(
                        artifact,
                        owner,
                        containerId,
                        generation,
                        eventId,
                        Date.now(),
                        Date.now() + 60_000,
                        JSON.stringify(files)
                    );
                    db.prepare(
                        "UPDATE attachment_publications SET cleanup_due=? WHERE artifact_id=? AND owner=? AND container_id=?"
                    ).run(Date.now() + 60_000, artifact, owner, containerId);
                    scheduleCleanup();
                }
            }
        }
    }
    async function deliverJob(tab) {
        if (closed) return;
        await cleanupDue();
        const row = next.get(...scope);
        if (!row) return;
        const event = JSON.parse(decrypt(row.payload));
        if (wasScheduled(row.id) || !authorized(event)) {
            remove.run(row.id, ...scope);
            return;
        }
        if (row.due > Date.now()) return;
        let file;
        try {
            file = await createLink(tab, event, row.id);
        } catch {
            report("La preparación del enlace de un adjunto se reintentará.");
        }
        if (!authorized(event)) {
            await retire(file);
            remove.run(row.id, ...scope);
            return;
        }
        const watch = selected(event);
        if (file?.status === "ready") {
            const { _artifact, _files, ...payload } = file;
            const accepted = enqueue(
                row.id,
                event.timestamp,
                {
                    source: "whatsapp",
                    tipo: "whatsapp_attachment",
                    containerId,
                    chat_id: watch.id,
                    chat: event.title || watch.name,
                    wa_message_id: row.id,
                    ...(containerId === "personal" ? folioContext(event, payload) : {}),
                    ...(watch.kind==='inbox'?{conversation_id:directory.personalChatId(event.remote),scope:event.scope,
                        from_me:event.sent,sender:event.sent?'Yo':event.sender,texto:event.caption,message_type:event.kind}:{}),
                    ...payload,
                },
                watch.id
            );
            if (accepted === true || wasScheduled(row.id)) remove.run(row.id, ...scope);
            else {
                await retire(file);
                retry.run(Date.now() + 4000, row.id, ...scope);
            }
        } else if (file?.status === "too_large" || Date.now() - row.received >= 30 * 60_000) {
            const accepted = enqueue(
                row.id,
                event.timestamp,
                {
                    source: "whatsapp",
                    tipo: "whatsapp_attachment_unavailable",
                    containerId,
                    chat_id: watch.id,
                    chat: watch.name,
                    nombre: filenames(event.filename, "").name,
                    motivo: file?.status === "too_large" ? "too_large" : "unavailable",
                    wa_message_id: row.id,
                },
                watch.id
            );
            if (accepted === true || wasScheduled(row.id)) remove.run(row.id, ...scope);
            else retry.run(Date.now() + 4000, row.id, ...scope);
        } else {
            const waits = [4_000, 12_000, 30_000, 60_000];
            retry.run(Date.now() + waits[Math.min(row.attempts, waits.length - 1)], row.id, ...scope);
        }
    }
    function hashBytes(bytes) {
        return createHash("sha256").update(bytes).digest("hex");
    }
    scheduleCleanup();
    return {
        acquire,
        async deliverNext(tab) {
            if (delivering) return delivering;
            delivering = deliverJob(tab);
            try {
                await delivering;
            } finally {
                delivering = undefined;
            }
        },
        nextDue() {
            return (
                db
                    .prepare(
                        "SELECT MIN(due) due FROM attachment_jobs WHERE generation=? AND container_id=? AND owner=? AND channel_id=?"
                    )
                    .get(...scope)?.due ?? undefined
            );
        },
        cleanupDue,
        close() {
            closed = true;
            clearTimeout(cleanupTimer);
        },
    };
}
