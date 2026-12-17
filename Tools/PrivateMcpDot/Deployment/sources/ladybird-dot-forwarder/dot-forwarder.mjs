import {collectPersonal} from "./personal.mjs";
import {
    dispatchWithNativeReview,
    nativeReviewEventKinds,
    safeNativeReviewClosure,
} from "./native-review-dispatch.mjs";
import { createQueueSuspension, queueRetryWindowMs, queueDeliveryAttemptLimit } from "./event-queue-suspension.mjs";
import { isLegacyScopeSuspended } from "./legacy-event-scopes.ts";
import { selectedChatEvent } from "./selected-chat-event.mjs";
import { fitEventEnvelope } from "./event-envelope.mjs";
import { createAttachmentForwarding } from "./dot-attachment-forwarding.mjs";
import { pdfToolResult } from "./pdf-tool-result.mjs";
import { consumeResourceEvents, createResourceWorkQueue } from "./native-resource-events.mjs";
import { createNativeResourceRelay } from "./native-resource-relay.mjs";
import { readPermissions, effectivePermission, permissionChangeEvent } from "./browser-permissions.mjs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, watch } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventName } from "./mcp-events.ts";
import { deliverEvent, getEventConnection } from "./dot-event-delivery.mjs";
import { createChatDirectory, createChatDirectoryServer } from "./dot-whatsapp-directory.mjs";
import { createSelfPdfForwarder } from "./dot-self-pdf-forwarder.mjs";
import { profileEventParts, profilePattern, whatsappProfiles } from "./dot-whatsapp-profiles.mjs";

const state = process.env.STATE_DIRECTORY;
const config = JSON.parse(readFileSync(join(process.env.RUNTIME_DIRECTORY, "subscription.json"), "utf8"));
const sha256 = value => createHash("sha256").update(value).digest("hex");
const stopEvents = new AbortController();
let wakeup = () => {};
let work;
let target;
let expiryTimer;
let retentionTimer;
const chatEventsKey = "Symbol.for('ladybird.whatsapp.chat-events.observer.v1')";
const chatEventsObserver = readFileSync(new URL("./whatsapp-chat-events.js", import.meta.url), "utf8");
const selectedChatsKey = "Symbol.for('ladybird.whatsapp.selected-chats.observer.v3')";
const selectedChatsSource = readFileSync(new URL("./whatsapp-selected-chats.js", import.meta.url), "utf8");
const selfSignalKey = "Symbol.for('ladybird.whatsapp.self-signal-observer.v2')";
const selfSignalSource = readFileSync(new URL("./whatsapp-self-signal.js", import.meta.url), "utf8");
const attachmentSource = readFileSync(new URL("./whatsapp-attachment-events.js", import.meta.url), "utf8");
const attachmentKinds = new Set(["document", "image", "video", "audio", "ptt", "sticker"]);
const installChatEvents = `const { Chat, Msg } = window.require('WAWebCollections');
const me = window.require('WAWebUserPrefsMeUser');
const own = new Set([me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.(), me.getMaybeMeUser?.()]
    .map(id => typeof id === 'string' ? id : (id?._serialized ?? id?.$1)).filter(Boolean));
return (${chatEventsObserver})(Chat, Msg, own, Math.floor(Date.now() / 1000), () => console.debug('ladybird-page-event-ready'));`;
let lastStatus;

function status(message) {
    if (lastStatus !== message) console.info(message);
    lastStatus = message;
}

// Older installations may not yet have a publication key. Keep their text
// listener alive, but do not create unsigned or unprotected media URLs.
function attachmentLinkKey() {
    if (!process.env.CREDENTIALS_DIRECTORY) return undefined;
    try {
        const value = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, "attachment-link-key"), "ascii").trim();
        if (!value || value.length > 256 || !/^[\x20-\x7e]+$/.test(value))
            throw new Error("Invalid attachment publication credential");
        return value;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        status("Attachment publication unavailable: install its private credential and Nginx authorizer");
        return undefined;
    }
}
const attachmentSecret = attachmentLinkKey();

function readOrCreateKey() {
    const keyFile = join(state, "queue-key");
    try {
        const result = readFileSync(keyFile);
        if (result.length !== 32) throw new Error("Clave local inválida");
        return result;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const result = randomBytes(32);
        writeFileSync(keyFile, result, { flag: "wx", mode: 0o600 });
        return result;
    }
}

const key = readOrCreateKey();
function encrypt(text) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    return Buffer.concat([nonce, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
}
function decrypt(blob) {
    const bytes = Buffer.from(blob);
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8");
}

const db = new DatabaseSync(join(state, "delivery.sqlite"));
db.exec("PRAGMA secure_delete=ON");
db.exec(
    "CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, received INTEGER NOT NULL, payload BLOB, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)"
);
if (
    !db
        .prepare("PRAGMA table_info(events)")
        .all()
        .some(column => column.name === "watch_id")
) {
    db.exec("ALTER TABLE events ADD COLUMN watch_id TEXT");
}
if (
    !db
        .prepare("PRAGMA table_info(events)")
        .all()
        .some(column => column.name === "generation")
) {
    db.exec("ALTER TABLE events ADD COLUMN generation TEXT");
}
const queueSuspension = createQueueSuspension(db, () => Date.now(), config.subscription?.expires);
const settings = whatsappProfiles();
function profileEntry(containerId, selfPdfNotBefore = 0) {
    return {
        containerId,
        selfPdfNotBefore,
        legacySelfPdfNotBefore: selfPdfNotBefore,
        directory: createChatDirectory(
            db,
            key,
            config.owner,
            findSharedFiles,
            readSharedPdf,
            archiveRequest,
            readMessages,
            containerId,
            () => wakeup("control")
        ),
        tabId: undefined,
        watchedVersion: -1,
    };
}
const profiles = new Map([...settings].map(([id, since]) => [id, profileEntry(id, since)]));
const schedule = db.prepare(
    "INSERT OR IGNORE INTO events(id, received, payload, due, watch_id, generation, scope_hold, enqueued_at, retention_deadline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
);
const next = db.prepare(
    `SELECT id, payload, attempts, watch_id, scope_hold, enqueued_at FROM events
     WHERE generation = ? AND payload IS NOT NULL AND suspended_reason IS NULL AND due <= ? ORDER BY received, rowid LIMIT 1`
);
const finish = db.prepare("UPDATE events SET payload=NULL WHERE id=? AND suspended_reason IS NULL");
const retry = db.prepare("UPDATE events SET due=? WHERE id=?");
db.exec(
    "CREATE TABLE IF NOT EXISTS pending_pdf_approvals (id TEXT PRIMARY KEY, target BLOB NOT NULL, deadline INTEGER NOT NULL)"
);
const rememberPdf = db.prepare("INSERT OR IGNORE INTO pending_pdf_approvals VALUES (?, ?, ?)");
const pendingPdfs = db.prepare("SELECT id, target FROM pending_pdf_approvals ORDER BY rowid");
const removePdf = db.prepare("DELETE FROM pending_pdf_approvals WHERE id=?");
const prunePdfs = db.prepare("DELETE FROM pending_pdf_approvals WHERE deadline <= ?");
const bufferedIds = new Set();
let eventSubscription = callback();
// Existing queue rows are inventoried once by createQueueSuspension. Their
// missing historical insertion times remain unknown until cutoff metadata is
// loaded; no startup bulk purge or unbounded hold is performed.

function callback() {
    const subscription = config.subscription;
    if (!subscription || subscription.expires <= Date.now()) return null;
    if (
        !/^[a-f0-9]{64}$/.test(subscription.id) ||
        !/^[a-f0-9]{32}$/.test(subscription.generation) ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(config.topic)
    ) {
        throw new Error("Suscripción de Dot inválida");
    }
    return subscription;
}

function eventPermission(containerId, timestamp) {
    if (!process.env.LADYBIRD_PERMISSIONS_FILE) return true;
    try {
        const permission = effectivePermission(
            readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE),
            containerId,
            "https://web.whatsapp.com/"
        );
        return (
            permission.mode !== "blocked" &&
            permission.events === true &&
            (timestamp === undefined || timestamp >= (permission.events_since ?? 0))
        );
    } catch {
        return false;
    }
}

function enqueue(id, timestamp, envelope, watchId = null) {
    if (
        envelope.source === "whatsapp" &&
        envelope.tipo !== "whatsapp_linked" &&
        !eventPermission(envelope.containerId ?? "personal", timestamp)
    )
        return false;
    if (!eventSubscription || timestamp < Math.floor((eventSubscription.startedAt ?? 0) / 1000)) return false;
    if (bufferedIds.has(id)) return true;
    const event = fitEventEnvelope({
        eventId: id,
        name: eventName,
        timestamp: new Date(timestamp * 1000).toISOString(),
        data: { topic: config.topic, text: JSON.stringify(envelope) },
        cursor: null,
    });
    if (!event) {
        status("No se pudo preparar el evento dentro del límite de entrega; no se confirma entrega.");
        return false;
    }
    const queuedAt = Date.now();
    schedule.run(
        id,
        timestamp,
        encrypt(JSON.stringify(event)),
        queuedAt,
        watchId,
        eventSubscription.generation,
        0,
        queuedAt,
        Math.min(queuedAt + queueRetryWindowMs, eventSubscription.expires)
    );
    scheduleQueueRetention();
    bufferedIds.add(id);
    if (bufferedIds.size > 512) bufferedIds.delete(bufferedIds.values().next().value);
    wakeup("delivery");
    return true;
}

db.exec(
    "CREATE TABLE IF NOT EXISTS browser_permission_cursor (slot INTEGER PRIMARY KEY CHECK(slot=1), revision INTEGER NOT NULL)"
);
const permissionCursor = db.prepare("SELECT revision FROM browser_permission_cursor WHERE slot=1");
const advancePermissionCursor = db.prepare("INSERT OR REPLACE INTO browser_permission_cursor VALUES (1,?)");
function queuePermissionChanges() {
    if (!process.env.LADYBIRD_PERMISSIONS_FILE || !eventSubscription) return;
    const policy = readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE);
    const previous = permissionCursor.get();
    if (previous && policy.revision > previous.revision && policy.change) {
        const id = "browser_permission_" + sha256(JSON.stringify([config.owner, policy.revision]));
        enqueue(id, Math.floor(policy.change.changedAt / 1000), permissionChangeEvent(policy));
    }
    advancePermissionCursor.run(policy.revision);
}

function queueWatched(profile, message) {
    // Authorized media gets one ready/unavailable event from its existing
    // publisher, rather than a content-less event followed by a second event.
    if (profile.attachments && documentPermission(profile.containerId) && attachmentKinds.has(message.messageType))
        return;
    const event = selectedChatEvent(profile.directory, profile.containerId, message);
    if (event) enqueue(event.id, event.timestamp, event.envelope, event.watchId);
}

function queueVerifiedSelf(profile, message) {
    if (
        message?.verified !== "signal_v3" ||
        typeof message.id !== "string" ||
        !Number.isSafeInteger(message.timestamp) ||
        typeof message.text !== "string" ||
        !message.text.trim()
    )
        return false;
    const own = profile.directory.selfChat();
    if (!own || !profile.directory.active(own.id)) return true;
    // Preserve the previous route's receipt identity during migration. No
    // session keys or Signal state leave the page.
    if (
        profile.containerId === "personal" &&
        typeof message.legacyId === "string" &&
        db
            .prepare("SELECT 1 FROM events WHERE id=?")
            .get("wa_" + sha256(JSON.stringify(["ladybird-personal-self-chat", message.legacyId])))
    )
        return true;
    const event = selectedChatEvent(profile.directory, profile.containerId, {
        watchId: own.id,
        messageId: message.id,
        stanzaId: message.id,
        self: true,
        timestamp: message.timestamp,
        observed: Date.now(),
        text: message.text.slice(0, 65536),
        truncated: message.truncated === true || message.text.length > 65536,
        messageType: "chat",
        fromMe: true,
    });
    return event ? enqueue(event.id, event.timestamp, event.envelope, event.watchId) : true;
}

function queueChatEvent({ directory, containerId }, event) {
    if (
        !["group_joined", "new_conversation"].includes(event?.type) ||
        typeof event.id !== "string" ||
        !Number.isSafeInteger(event.timestamp) ||
        event.timestamp < config.notBefore
    )
        return;
    directory.markNew(event.type === "group_joined" ? event.id.split(":", 1)[0] : event.id, event.timestamp);
    const id =
        "wa_" +
        sha256(JSON.stringify(["ladybird-chat-events", ...profileEventParts(containerId), event.type, event.id]));
    const title = typeof event.title === "string" ? event.title.trim().slice(0, 140) : "";
    const safeTitle = /^(?:\+?[\d\s().-]{5,}|\S+@\S+)$/u.test(title) ? "" : title;
    enqueue(id, event.timestamp, {
        source: "whatsapp",
        tipo: event.type,
        containerId,
        nombre: safeTitle,
        wa_message_id: id,
    });
}

async function deliver(subscription) {
    for (let i = 0; i < 8; i++) {
        queueSuspension.expireDue(Date.now());
        const row = next.get(subscription.generation, Date.now());
        if (!row) return;
        let code;
        const attempt = queueSuspension.reserveAttempt(row.id);
        if (attempt === null) continue;
        try {
            const event = JSON.parse(decrypt(row.payload));
            const envelope = JSON.parse(event.data.text);
            if (
                !row.scope_hold &&
                envelope.source === "whatsapp" &&
                envelope.tipo !== "whatsapp_linked" &&
                !eventPermission(envelope.containerId ?? "personal", Math.floor(Date.parse(event.timestamp) / 1000))
            ) {
                finish.run(row.id);
                continue;
            }
            const directory = profiles.get(envelope.containerId ?? "personal")?.directory;
            if (
                !row.scope_hold &&
                ((envelope.source === "whatsapp" && envelope.tipo !== "whatsapp_linked" && !directory) ||
                    (row.watch_id && !directory?.active(row.watch_id)) ||
                    (row.id.startsWith("pdf_") && envelope.expires_at <= Date.now()))
            ) {
                finish.run(row.id);
                continue;
            }
            code = await deliverEvent(config.owner, subscription, event, undefined, row.enqueued_at ?? undefined);
        } catch {
            code = 503;
        }
        if (isLegacyScopeSuspended(code)) {
            queueSuspension.releaseSuspendedAttempt(row.id);
            if (!queueSuspension.suspendEvent(row.id)) queueSuspension.discardNewUnproven(row.id);
            scheduleQueueRetention();
            status("legacy_scope_unproven: solo el trabajo previo al corte se retiene hasta su deadline fijo.");
            continue;
        }
        if (code >= 200 && code < 300) {
            finish.run(row.id);
            console.info("El broker procesó el evento automático; esto no confirma un turno del cliente.");
            continue;
        }
        const waits = [5_000, 15_000, 60_000, 3 * 60_000, 10 * 60_000];
        const callbackExpired = [401, 403, 404, 410].includes(code);
        if (callbackExpired) {
            queueSuspension.retire(row.id, "delivery_destination_unavailable");
            return "refresh";
        }
        if (attempt >= queueDeliveryAttemptLimit) {
            queueSuspension.retire(row.id, "retry_exhausted");
            continue;
        }
        retry.run(Date.now() + waits[Math.min(attempt - 1, waits.length - 1)], row.id);
        status("Entrega pendiente. Se conservará el identificador al reintentar.");
    }
}

const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-03-26",
};
let nextId = 0;
async function rpc(method, params, notification = false, native = false, dispatchHeaders, forceService = false) {
    const service = forceService || Boolean(dispatchHeaders) || (!native && process.env.LADYBIRD_PERMISSIONS_FILE);
    const token = readFileSync(
        service
            ? join(process.env.CREDENTIALS_DIRECTORY, "ladybird-native-service")
            : "/run/ladybird-private-mcp/token",
        "ascii"
    ).trim();
    const requestHeaders = { ...headers, Authorization: "Bearer " + token, ...dispatchHeaders };
    const call = { jsonrpc: "2.0", method, params };
    if (!notification) call.id = ++nextId;
    const res = await fetch("http://127.0.0.1:7334/mcp" + (service ? "/service" : ""), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(call),
        signal: AbortSignal.timeout(native ? 130_000 : 10000),
    });
    if (!res.ok) throw new Error("El MCP nativo rechazó la operación.");
    const session = res.headers.get("Mcp-Session-Id");
    if (session) headers["Mcp-Session-Id"] = session;
    const text = await res.text();
    if (!text && notification) return null;
    const json = res.headers.get("content-type")?.startsWith("text/event-stream")
        ? text
              .split("\n")
              .find(line => line.startsWith("data: "))
              ?.slice(6)
        : text;
    const parsed = JSON.parse(json);
    if (native) return parsed;
    if (parsed.error || parsed.result?.isError) throw new Error("El MCP nativo rechazó la consulta.");
    return parsed.result;
}
async function tool(name, args = {}) {
    const result = await rpc("tools/call", { name, arguments: args });
    return result.structuredContent ?? JSON.parse(result.content[0].text);
}
function extract(value) {
    if (typeof value === "string") {
        try {
            return extract(JSON.parse(value));
        } catch {
            return null;
        }
    }
    if (!value || typeof value !== "object") return null;
    if (value.ladybirdToDot === true) return value.message;
    for (const item of Object.values(value)) {
        const match = extract(item);
        if (match) return match;
    }
    return null;
}

async function callPrivateReview(input) {
    const token = readFileSync("/var/lib/ladybird-ui/mcp-gateway-token", "ascii").trim();
    const response = await fetch("http://127.0.0.1:7331/internal/native-review", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(8000),
    });
    const result = await response.json();
    if (!response.ok || result.error) throw new Error("Private native review is not ready");
    return result;
}
async function privateReviewControl(method, args) {
    if (method === "native_review_bind") {
        await loadEventConnection();
        return callPrivateReview(args);
    }
    if (method === "native_permissions_changed") {
        const result = await rpc("notifications/private/agent-permissions-changed", {}, false, false, undefined, true);
        return { invalidated: result?.invalidated === true };
    }
    if (method === "native_review_publish") {
        const event = args.event;
        if (
            !event ||
            event.source !== "ladybird" ||
            !nativeReviewEventKinds.includes(event.tipo) ||
            (event.tipo === "native_review_closed" && !safeNativeReviewClosure(event)) ||
            !/^[A-Za-z0-9_-]{43}$/.test(event.operationId) ||
            !/^[a-f0-9]{64}$/.test(event.recipient_subscription_id) ||
            !/^[a-f0-9]{32}$/.test(event.recipient_generation) ||
            !profilePattern.test(event.containerId)
        )
            throw new Error("Invalid private native review event");
        return {
            accepted: enqueue(
                "native_review_" + sha256(JSON.stringify([event.operationId, event.tipo])),
                Math.floor(Date.now() / 1000),
                event
            ),
        };
    }
    return callPrivateGateway(method, args, 6500);
}

async function callPrivateGateway(name, args, timeout) {
    const token = readFileSync("/var/lib/ladybird-ui/mcp-gateway-token", "ascii").trim();
    const result = await fetch("http://127.0.0.1:7331/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
                name,
                arguments: args,
            },
        }),
        signal: AbortSignal.timeout(timeout),
    });
    if (!result.ok) return { error: "El MCP privado de Ladybird no está disponible." };
    const reply = await result.json();
    return pdfToolResult(reply, name, args);
}

async function readMessages(chat, limit) {
    return callPrivateGateway(
        "read_whatsapp_messages",
        { container_id: chat.containerId, chat_name: chat.name, chat_identity: chat.remote, limit },
        40_000
    );
}

async function findSharedFiles(chat, query) {
    const details = await callPrivateGateway(
        "find_whatsapp_shared_files",
        { container_id: chat.containerId, chat_name: chat.name, chat_identity: chat.remote, query },
        42_000
    );
    if (details.error) return details;
    if (!Array.isArray(details?.files)) return { error: "Ladybird no devolvió el listado de archivos." };
    return {
        containerId: chat.containerId,
        chat: chat.name,
        files: details.files.slice(0, 10).map(file => ({ name: file.name, extension: file.extension })),
    };
}

async function readSharedPdf(chat, filename, approvalId, mode = "text") {
    const details = await callPrivateGateway(
        "read_whatsapp_pdf",
        {
            container_id: chat.containerId,
            chat_name: chat.name,
            chat_identity: chat.remote,
            filename,
            approval_id: approvalId,
            mode,
        },
        174_000
    );
    if (details.error) return details;
    if (details.status === "approval_required") {
        if (eventSubscription && /^[A-Za-z0-9_-]{43}$/.test(details.approval_id)) {
            const target = {
                containerId: chat.containerId,
                chatId: chat.id,
                filename,
                generation: eventSubscription.generation,
            };
            rememberPdf.run(details.approval_id, encrypt(JSON.stringify(target)), Date.now() + 600_000);
        }
        return {
            status: details.status,
            approvalId: details.approval_id,
            approval_url: details.approval_url,
            expires_in_seconds: details.expires_in_seconds,
            message:
                "Muestra el enlace al usuario para que autorice la lectura. Cuando confirme, repite la llamada con approvalId.",
        };
    }
    if (
        mode === "visual" &&
        details.processing === "unkernel" &&
        details.filename === filename &&
        details.mode === "visual" &&
        Array.isArray(details.page_images) &&
        details.page_images.length > 0
    ) {
        return {
            filename,
            pages: details.pages,
            partial: details.truncated === true,
            recovered: details.recovered === true,
            processing: "unkernel",
            mode,
            page_images: details.page_images,
        };
    }
    if (
        mode === "visual" ||
        details.processing !== "unkernel" ||
        details.filename !== filename ||
        typeof details.text !== "string"
    ) {
        return { error: "No se pudo verificar que Unkernel leyó el PDF solicitado." };
    }
    return {
        filename,
        pages: details.pages,
        partial: details.truncated === true,
        recovered: details.recovered === true,
        processing: "unkernel",
        text: details.text,
    };
}

async function archiveRequest(request, chat) {
    const profile = { container_id: request.containerId };
    if (request.action === "archive_list") {
        return callPrivateGateway(
            "list_archived_attachments",
            { ...profile, query: request.query, kind: request.kind, offset: request.offset, limit: request.limit },
            7000
        );
    }
    const saving = request.action === "archive_save";
    const mode = request.mode ?? "text";
    const args = saving
        ? {
              ...profile,
              chat_name: chat.name,
              chat_identity: chat.remote,
              kind: request.kind,
              filename: request.filename,
              position: request.position,
          }
        : { ...profile, archive_id: request.archiveId, mode };
    const tool = saving ? "archive_whatsapp_attachment" : "read_archived_attachment";
    const result = await callPrivateGateway(
        tool,
        { ...args, approval_id: request.approvalId },
        saving ? 401_000 : 305_000
    );
    if (result.status !== "approval_required" || !/^[A-Za-z0-9_-]{43}$/.test(result.approval_id)) return result;

    const tool_args = saving
        ? { chatId: chat.id, kind: request.kind, filename: request.filename, position: request.position }
        : { archiveId: request.archiveId, mode };
    if (eventSubscription) {
        const target = {
            containerId: request.containerId,
            tool,
            tool_args: { ...tool_args, containerId: request.containerId },
            generation: eventSubscription.generation,
        };
        rememberPdf.run(result.approval_id, encrypt(JSON.stringify(target)), Date.now() + 600_000);
    }
    return {
        status: result.status,
        approvalId: result.approval_id,
        approval_url: result.approval_url,
        expires_in_seconds: result.expires_in_seconds,
        message: "Ofrece el enlace de aprobación al usuario. La solicitud se retoma con el evento de Dot.",
    };
}

async function queueApprovedPdfs() {
    prunePdfs.run(Date.now());
    for (const row of pendingPdfs.all()) {
        const { generation, containerId = "personal", ...target } = JSON.parse(decrypt(row.target));
        if (generation !== eventSubscription.generation || !profiles.has(containerId)) {
            removePdf.run(row.id);
            continue;
        }
        const details = await callPrivateGateway("get_whatsapp_pdf_approval_status", { approval_id: row.id }, 2500);
        if (details.status === "expired") {
            removePdf.run(row.id);
            continue;
        }
        if (
            details.status !== "approved" ||
            !Number.isInteger(details.expires_in_seconds) ||
            details.expires_in_seconds < 1
        )
            continue;
        const now = Date.now();
        const id = "pdf_" + sha256(row.id);
        enqueue(id, Math.floor(now / 1000), {
            source: "ladybird",
            tipo: target.tool ? "whatsapp_archive_approved" : "whatsapp_pdf_approved",
            approvalId: row.id,
            ...target,
            containerId,
            ...(target.tool_args && { tool_args: { ...target.tool_args, containerId } }),
            expires_at: now + details.expires_in_seconds * 1000,
        });
        removePdf.run(row.id);
    }
}

async function queueWhatsAppLinks() {
    const reply = await callPrivateGateway("list_whatsapp_link_completions", {}, 4500);
    for (const receipt of reply.completions ?? []) {
        if (
            receipt.container_id !== "work" ||
            !/^[A-Za-z0-9_-]{24}$/.test(receipt.link_request_id) ||
            !Number.isSafeInteger(receipt.linked_at)
        )
            continue;
        const eventId = "wa_link_" + sha256(receipt.link_request_id);
        enqueue(eventId, receipt.linked_at, {
            source: "ladybird",
            tipo: "whatsapp_linked",
            containerId: receipt.container_id,
            linkRequestId: receipt.link_request_id,
        });
    }
}

async function connect() {
    delete headers["Mcp-Session-Id"];
    await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ladybird-dot-forwarder", version: "1" },
    });
    await rpc("notifications/initialized", {}, true);
}

async function resolveTab(containerId, tabs) {
    const options = tabs.filter(tab => {
        try {
            return tab.container_id === containerId && new URL(tab.url).origin === "https://web.whatsapp.com";
        } catch {
            return false;
        }
    });
    if (options.length === 0) {
        // Tab creation/restoration belongs to the native browser or an explicit
        // client request. Its lifecycle event wakes us when it becomes ready.
        return undefined;
    }
    // Same-origin tabs in one container share the same authenticated account.
    // Startup restoration and bootstrap may briefly open the same site twice.
    // Keep a deterministic existing tab instead of disabling all subscriptions.
    options.sort((a, b) => (a.tab_id ?? a.id) - (b.tab_id ?? b.id));
    return options[0].tab_id ?? options[0].id;
}

async function refreshDirectory({ tabId, directory }) {
    const records = [];
    for (let offset = 0; ; offset += 180) {
        const result = extract(
            await tool("eval_js", {
                tab_id: tabId,
                script: `
            const { Chat } = window.require('WAWebCollections');
            const serialize = id => typeof id === 'string' ? id : (id?._serialized ?? id?.$1);
            const me = window.require('WAWebUserPrefsMeUser');
            const own = new Set([me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.(), me.getMaybeMeUser?.()]
                .map(serialize).filter(Boolean));
            if (location.origin !== "https://web.whatsapp.com" || own.size === 0) return null;
            const rows = Chat.getModelsArray();
            const page = rows.slice(${offset}, ${offset + 180}).filter(chat => {
                const id = serialize(chat.id);
                if (!id?.endsWith('@g.us')) return true;
                return (chat.groupMetadata?.participants?.getModelsArray?.() ?? [])
                    .some(participant => own.has(serialize(participant.id)) || participant.contact?.isMe === true);
            }).map(chat => ({
                remote:serialize(chat.id), alias:serialize(chat.contact?.id),
                isSelf:chat.contact?.isMe === true || own.has(serialize(chat.id)) || own.has(serialize(chat.contact?.id)),
                name:chat.groupMetadata?.subject ?? chat.contact?.name ?? chat.name ?? chat.formattedTitle,
            }));
            return {ladybirdToDot:true, message:{page, total:rows.length}};
        `,
            })
        );
        if (!Array.isArray(result?.page) || !Number.isSafeInteger(result.total))
            throw new Error("No se pudo leer el listado de chats.");
        records.push(...result.page);
        if (offset + 180 >= result.total) break;
    }
    directory.update(records);
}

async function configureWatches({ tabId, directory, selfPdfNotBefore, containerId }) {
    const version = directory.version;
    const result = extract(
        await tool("eval_js", {
            tab_id: tabId,
            script: `
        const { Msg } = window.require('WAWebCollections');
        const installed = (${selectedChatsSource})(Msg, () => console.debug('ladybird-page-event-ready'));
        if (installed) {
            const own = [];
            {
                const me = window.require("WAWebUserPrefsMeUser");
                own.push(...[me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.(), me.getMaybeMeUser?.()]
                    .map(id => typeof id === "string" ? id : (id?._serialized ?? id?.$1)).filter(Boolean));
            }
            globalThis[${selectedChatsKey}].update(${JSON.stringify(directory.watches())}, own, ${Boolean(selfPdfNotBefore) && !(containerId==="personal" && profiles.get(containerId)?.attachments) && documentPermission(containerId)});
        }
        return {ladybirdToDot:true, message:{installed}};
    `,
        })
    );
    if (!result?.installed) throw new Error("No se pudo activar la escucha de chats seleccionados.");
    directory.applied(version);
    return version;
}

async function loadEventConnection() {
    const connection = await getEventConnection(config.owner, config.topic);
    const previous = eventSubscription;
    config.subscription = connection;
    eventSubscription = callback();
    target = eventSubscription;
    if (previous && target && previous.generation !== target.generation) {
        // No historical scope proof exists for automatic generation handover.
        // Preserve the exact encrypted work; do not retarget events, PDF jobs
        // or approval continuations to a different channel/generation.
        queueSuspension.suspendGeneration(previous.generation, Date.now(), {
            cutoffAt: target.legacyCutoffAt,
            expiresAt: previous.expires,
        });
    }
    if (Number.isSafeInteger(target?.legacyCutoffAt) && Number.isSafeInteger(target?.legacyRetainUntil))
        queueSuspension.holdPreCutover(target.generation, target.legacyCutoffAt, target.legacyRetainUntil, Date.now());
    if (!target) queueSuspension.expireUnroutable(Date.now());
    queueSuspension.expireDue(Date.now());
    scheduleQueueRetention();
    scheduleExpiry();
}
const socketEnabled = process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === "1";
const directoryProfiles = new Map([...profiles].map(([id, profile]) => [id, profile.directory]));
const directoryServer = createChatDirectoryServer(
    directoryProfiles,
    config.owner,
    (method, args) => privateReviewControl(method, args),
    (method, params, clientKey) =>
        dispatchWithNativeReview(
            method,
            params,
            clientKey,
            input => callPrivateReview(input),
            (rpcMethod, rpcParams, trustedHeaders) => rpc(rpcMethod, rpcParams, false, true, trustedHeaders)
        ),
    () => ({
        ready: callback()?.ready === true,
        status: callback()?.status ?? "event_subscription_required",
        legacyQuarantined: callback()?.legacyQuarantined ?? 0,
        connectionId: callback()?.id,
        event: { name: eventName, arguments: { topic: config.topic } },
    }),
    async input => {
        await loadEventConnection();
        await work?.signal("control");
        // Only report success when the requested authorized conversation has
        // an installed producer. Pending A2F scopes remain registered so the
        // host can receive the permission continuation automatically.
        for (const scope of target?.scopes ?? []) {
            if (scope.containerId !== input?.containerId || scope.chatId !== input?.chatId) continue;
            if (!eventPermission(scope.containerId)) continue;
            const profile = profiles.get(scope.containerId);
            if (!profile?.directory.listening || !profile.directory.active(scope.chatId))
                throw new Error("The authorized conversation listener is not ready");
        }
    },
    () => wakeup("control"),
    async input => {
        if (
            ["profiles", "list_containers"].includes(input.action) ||
            (input.containerId && !profiles.has(input.containerId))
        )
            await work?.signal("directory_request");
        if (!["list", "resolve_chat", "subscribe"].includes(input.action)) return;
        const profile = profiles.get(input.containerId);
        if (profile?.tabId !== undefined && readingAllowed(profile.containerId)) await refreshDirectory(profile);
    },
    createNativeResourceRelay()
);
if (socketEnabled) await directoryServer.start();
target = eventSubscription;
function reconcileProfileSubscriptions(profile) {
    const selections = (target?.scopes ?? []).filter(scope => scope.containerId === profile.containerId);
    if (!profile.directory.reconcile(selections, target?.legacyBroad === true)) return false;
    const own = profile.directory.selfChat();
    const selfScope = selections.find(scope => own?.id === scope.chatId);
    const since = selfScope
        ? Math.floor(selfScope.startedAt / 1000)
        : target?.legacyBroad
          ? profile.legacySelfPdfNotBefore
          : 0;
    const documents = documentPermission(profile.containerId);
    // Send personal PDFs through the same signed, expiring link as other documents.
    const autoPdf = profile.containerId === "personal" && documents && !!target && !!process.env.LADYBIRD_PUBLIC_ORIGIN && !!attachmentSecret;
    if (
        since !== profile.selfPdfNotBefore ||
        profile.pdfGeneration !== target?.generation ||
        profile.documentsAllowed !== documents ||
        profile.selfPdfs === undefined
    ) {
        profile.selfPdfNotBefore = since;
        profile.pdfGeneration = target?.generation;
        profile.documentsAllowed = documents;
        profile.selfPdfs = createSelfPdfForwarder({
            db,
            config: { ...config, selfPdfNotBefore: autoPdf ? 0 : since, selfChatId: own?.id },
            containerId: profile.containerId,
            subscriptionId: target?.id,
            tool,
            extract,
            encrypt,
            decrypt,
            status,
        });
        // A changed self-PDF policy also changes the page's PDF/message split.
        profile.watchedVersion = -1;
        profile.attachments?.close();
        profile.attachments = undefined;
        if (target && process.env.LADYBIRD_PUBLIC_ORIGIN && attachmentSecret) {
            profile.attachments = createAttachmentForwarding({
                db,
                encrypt,
                decrypt,
                tool,
                extract,
                directory: profile.directory,
                containerId: profile.containerId,
                owner: config.owner,
                topic: config.topic,
                channelId: target.id,
                generation: target.generation,
                root: "/run/ladybird-auto-attachments",
                origin: new URL(process.env.LADYBIRD_PUBLIC_ORIGIN).origin,
                secret: attachmentSecret,
                subscriptionStart: target.startedAt,
                selfPdfNotBefore: documents && !autoPdf ? since : 0,
                source: attachmentSource,
                enqueue,
                report: status,
                currentPermission: profilePermission,
                wasScheduled: id => Boolean(db.prepare("SELECT 1 FROM events WHERE id=?").get(id)),
                legacyWasScheduled:
                    profile.containerId === "personal" && config.attachmentLegacyMigration === true
                        ? event =>
                              Boolean(
                                  db
                                      .prepare("SELECT 1 FROM events WHERE id=?")
                                      .get(
                                          "wa_file_" +
                                              sha256(
                                                  JSON.stringify([
                                                      "Personal",
                                                      event.self === true ? null : event.watchId,
                                                      event.messageId,
                                                  ])
                                              )
                                      )
                              )
                        : undefined,
            });
        }
    }
    return true;
}

function invalidate(profile) {
    profile.tabId = undefined;
    profile.tabReady = false;
    profile.watchedVersion = -1;
    profile.directory.invalidate();
}

async function stopPageMonitoring(tabId) {
    await tool("eval_js", {
        tab_id: tabId,
        script: `
                for (const key of [Symbol.for('ladybird.folio.personal.v1'), ${chatEventsKey}, ${selectedChatsKey}, Symbol.for('ladybird.whatsapp.ready.v1'), Symbol.for('ladybird.whatsapp.self-signal-observer.v2'), Symbol.for('ladybird.whatsapp.self-pdfs.v2'), Symbol.for('ladybird.whatsapp.attachment-links.v3')])
                    globalThis[key]?.stop?.();
                return { stopped: true };
            `,
    });
}

function readingAllowed(containerId) {
    if (!process.env.LADYBIRD_PERMISSIONS_FILE) return true;
    try {
        return (
            effectivePermission(
                readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE),
                containerId,
                "https://web.whatsapp.com/"
            ).mode !== "blocked"
        );
    } catch {
        return false;
    }
}

function profilePermission(containerId, url = "https://web.whatsapp.com/") {
    if (!process.env.LADYBIRD_PERMISSIONS_FILE) return { mode: "full", documents: true, events: true };
    return effectivePermission(readPermissions(process.env.LADYBIRD_PERMISSIONS_FILE), containerId, url);
}
function documentPermission(containerId) {
    try {
        const rule = profilePermission(containerId);
        return rule.mode !== "blocked" && (rule.mode === "full" || rule.documents === true);
    } catch {
        return false;
    }
}

async function observe(profile, tabs) {
    if (!readingAllowed(profile.containerId)) {
        if (profile.tabId !== undefined) await stopPageMonitoring(profile.tabId);
        invalidate(profile);
        return;
    }
    const hasTab = tabs.some(
        tab => tab.container_id === profile.containerId && tab.url?.startsWith("https://web.whatsapp.com/")
    );
    if (!hasTab && !profile.selfPdfNotBefore && !profile.directory.watches().length) return;
    const tabId = await resolveTab(profile.containerId, tabs);
    if (tabId === undefined || profile.tabId !== tabId) {
        invalidate(profile);
        profile.tabId = tabId;
    }
    if (profile.containerId==='personal' && profile.folioTabState!==Boolean(tabId)) {
        profile.folioTabState=Boolean(tabId);console.log('Folio Personal tab present',Boolean(tabId));
    }
    if (tabId === undefined) return;
    const readiness = extract(
        await tool("eval_js", {
            tab_id: tabId,
            script: `
            if (location.origin !== 'https://web.whatsapp.com') return null;
            const key = Symbol.for('ladybird.whatsapp.ready.v1');
            function ready() {
                try { const collections = window.require('WAWebCollections');
                    const me = window.require('WAWebUserPrefsMeUser');
                    return Boolean(collections.Chat?.getModelsArray && collections.Msg?.on &&
                        (me.getMaybeMePnUser?.() || me.getMaybeMeUser?.() || me.getMaybeMeLidUser?.()));
                } catch { return false; }
            }
            if (ready()) {
                globalThis[key]?.stop();
                return {ladybirdToDot:true, message:{ready:true}};
            }
            if (!${eventPermission(profile.containerId)}) globalThis[key]?.stop();
            else if (!globalThis[key]) {
                const observer = new MutationObserver(check);
                function stop() { observer.disconnect(); document.removeEventListener('readystatechange', check); delete globalThis[key]; }
                function check() { if (ready()) { stop(); console.debug('ladybird-page-event-ready'); } }
                observer.observe(document, {childList:true, subtree:true});
                document.addEventListener('readystatechange', check);
                Object.defineProperty(globalThis, key, {value:{stop}, configurable:true});
                check();
            }
            return {ladybirdToDot:true, message:{ready:false}};
        `,
        })
    );
    if (profile.containerId==='personal' && profile.folioReady!==Boolean(readiness?.ready)){
        profile.folioReady=Boolean(readiness?.ready);console.log('Folio Personal ready, events',profile.folioReady,eventPermission(profile.containerId));
    }
    if (!readiness?.ready) {
        profile.tabReady = false;
        return;
    }
    if (socketEnabled && !profile.directory.ready) {
        await refreshDirectory(profile);
    }
    if (socketEnabled && !reconcileProfileSubscriptions(profile))
        throw new Error("The selected conversation is no longer available in this profile");
    profile.tabReady = true;
    if (!eventPermission(profile.containerId)) {
        if (profile.monitoringDisabled !== true) {
            await stopPageMonitoring(tabId);
        }
        profile.monitoringDisabled = true;
        return;
    }
    profile.monitoringDisabled = false;
    if(profile.containerId==='personal'){
        collectPersonal({tab:tabId,tool,extract,publish:a=>{
                const dir=profile.directory, watch=dir.inbox();
                if(!watch || !target || a.ts*1000<watch.since || !eventPermission('personal',a.ts))return;
                if(profile.attachments && documentPermission('personal') && attachmentKinds.has(a.kind))return;
                const chat=dir.personalChatId(a.chat);
                const id='wa_'+sha256(JSON.stringify(['personal-inbox',chat,a.id]));
                const envelope={source:'whatsapp',tipo:'subscribed_message',containerId:'personal',chat_id:watch.id,
                    conversation_id:chat,scope:a.scope,chat:a.title.slice(0,140),sender:a.sent?'Yo':a.sender.slice(0,140),
                    from_me:a.sent,message_type:a.kind,texto:a.text.slice(0,65536),truncated:a.text.length>65536,wa_message_id:id};
                if(!enqueue(id,a.ts,envelope,watch.id))throw Error('enqueue');
            },permission:()=>profilePermission('personal'),
            valid:timestamp=>profile.tabReady && profile.tabId===tabId && browser.allowed.has('personal') && !stopEvents.signal.aborted && eventPermission('personal',timestamp)});
    }
    const result = extract(
        await tool("eval_js", {
            tab_id: tabId,
            script: `
            if (location.origin !== "https://web.whatsapp.com") return null;
            const chatEvents = globalThis[${chatEventsKey}];
            const watched = globalThis[${selectedChatsKey}];
            const signal = globalThis[${selfSignalKey}];
            return { ladybirdToDot:true, message:{
                chatEventsActive:Boolean(chatEvents?.active), changes:chatEvents?.read() ?? [],
                directoryChanged:chatEvents?.takeDirectoryChanged?.() ?? false,
                watchedActive:Boolean(watched?.active), watched:watched?.read() ?? [],
                signalActive:Boolean(signal?.status()?.active), verifiedSelf:signal?.read() ?? [],
            } };
        `,
        })
    );
    if (!result) throw new Error("La pestaña de WhatsApp no está disponible");
    if (!result.chatEventsActive) await tool("eval_js", { tab_id: tabId, script: installChatEvents });
    for (const change of result.changes) queueChatEvent(profile, change);
    if (socketEnabled && (result.directoryChanged || result.changes.length)) await refreshDirectory(profile);
    if (socketEnabled) {
        for (const message of result.watched) queueWatched(profile, message);
        if (!result.watchedActive || profile.watchedVersion !== profile.directory.version) {
            profile.watchedVersion = await configureWatches(profile);
        }
    }
    const own = profile.directory.selfChat();
    if (own && profile.directory.active(own.id)) {
        if (!result.signalActive) {
            // Keep the installed Signal receive hook, extended only with the
            // existing native console invalidation, rather than removing it.
            await tool("eval_js", {
                tab_id: tabId,
                script: `try { return (${selfSignalSource})(() => console.debug('ladybird-page-event-ready')); } catch { return false; }`,
            });
        } else {
            const acknowledged = result.verifiedSelf
                .filter(message => queueVerifiedSelf(profile, message))
                .map(message => message.id);
            if (acknowledged.length)
                await tool("eval_js", {
                    tab_id: tabId,
                    script: `globalThis[${selfSignalKey}]?.acknowledge(${JSON.stringify(acknowledged)}); return true;`,
                });
        }
    } else if (result.signalActive) {
        await tool("eval_js", { tab_id: tabId, script: `globalThis[${selfSignalKey}]?.stop(); return true;` });
    }
}

// Acquisition is driven by native MCP invalidations and explicit control
// changes. Timers below only retry already queued work or expire a grant.
const subscribedTabs = new Set();
let browser = { tabs: [], allowed: new Set() };
let retryTimer;
const watchers = [];
async function reconcileBrowser() {
    const [{ tabs }, { containers }] = await Promise.all([tool("list_tabs"), tool("list_containers")]);
    browser = {
        tabs,
        allowed: new Set(
            containers.filter(item => item.ephemeral !== true && item.mcp_allowed !== false).map(item => item.id)
        ),
    };
    console.log('Personal allowed, WhatsApp present',browser.allowed.has('personal'),tabs.some(t=>t.container_id==='personal' && t.url?.startsWith('https://web.whatsapp.com/')));
    for (const tab of tabs) {
        const id = tab.tab_id ?? tab.id;
        if (subscribedTabs.has(id)) continue;
        // Subscribe before installing adapters or taking their initial snapshot.
        await rpc("resources/subscribe", { uri: `ladybird://console/tab/${id}` });
        subscribedTabs.add(id);
    }
    for (const id of subscribedTabs) {
        if (tabs.some(tab => (tab.tab_id ?? tab.id) === id)) continue;
        await rpc("resources/unsubscribe", { uri: `ladybird://console/tab/${id}` });
        subscribedTabs.delete(id);
    }
}
function scheduleQueueRetention() {
    clearTimeout(retentionTimer);
    if (stopEvents.signal.aborted) return;
    const deadline = queueSuspension.nextExpiry();
    if (typeof deadline === "number")
        retentionTimer = setTimeout(
            () => {
                queueSuspension.expireDue(Date.now());
                scheduleQueueRetention();
                scheduleQueuedDelivery();
            },
            Math.max(0, deadline - Date.now())
        );
}
function scheduleQueuedDelivery() {
    clearTimeout(retryTimer);
    if (!target || stopEvents.signal.aborted) return;
    const due = db
        .prepare(
            "SELECT MIN(due) AS due FROM events WHERE generation=? AND payload IS NOT NULL AND suspended_reason IS NULL"
        )
        .get(target.generation)?.due;
    const deadlines = [
        due,
        ...[...profiles.values()].flatMap(profile =>
            profile.tabReady && eventPermission(profile.containerId) && documentPermission(profile.containerId)
                ? [profile.selfPdfs?.nextDue(), profile.attachments?.nextDue()]
                : []
        ),
    ].filter(value => typeof value === "number" && Number.isFinite(value));
    if (deadlines.length)
        retryTimer = setTimeout(() => wakeup("delivery"), Math.max(0, Math.min(...deadlines) - Date.now()));
}
work = createResourceWorkQueue(
    async resources => {
        if (stopEvents.signal.aborted) return;
        if (resources.includes("bootstrap")) await loadEventConnection();
        if (resources.includes("control") && target) queueSuspension.resumeOnControl(target.generation);
        const reconcile =
            resources.includes("bootstrap") ||
            resources.includes("ladybird://tabs") ||
            resources.includes("directory_request");
        if (reconcile) await reconcileBrowser();
        if (!resources.every(uri => uri === "delivery")) {
            for (const id of browser.allowed) {
                if (!profilePattern.test(id) || profiles.has(id)) continue;
                const profile = profileEntry(id);
                profiles.set(id, profile);
                directoryProfiles.set(id, profile.directory);
            }
            await Promise.all(
                [...profiles.values()].map(async profile => {
                    if (!browser.allowed.has(profile.containerId)) {
                        invalidate(profile);
                        return;
                    }
                    const changed = resources.includes(`ladybird://console/tab/${profile.tabId}`);
                    if (reconcile || resources.includes("control") || changed) await observe(profile, browser.tabs);
                })
            );
            if (target) {
                queuePermissionChanges();
                await queueApprovedPdfs();
                await queueWhatsAppLinks();
            }
        }
        if (target) {
            const batches = await Promise.all(
                [...profiles.values()].map(async ({ tabId, tabReady, selfPdfs, attachments, containerId }) => {
                    if (tabId === undefined || !tabReady || !eventPermission(containerId)) return;
                    const acquire =
                        reconcile ||
                        resources.includes("control") ||
                        resources.includes(`ladybird://console/tab/${tabId}`);
                    if (attachments) {
                        await attachments.acquire(tabId, { event: acquire });
                        await attachments.deliverNext(tabId);
                    }
                    return selfPdfs?.run(tabId, { acquire });
                })
            );
            if (batches.includes("refresh") || (await deliver(target)) === "refresh") {
                stopEvents.abort();
                return;
            }
        }
        scheduleQueuedDelivery();
    },
    error => {
        status("El canal nativo requiere reconexión; no se iniciará polling.");
        stopEvents.abort(error);
    }
);
wakeup = resource => {
    void work.signal(resource).catch(() => {});
};
function watchChanges(path) {
    if (!path) return;
    const observer = watch(dirname(path), (_event, filename) => {
        if (!filename || String(filename) === basename(path) || String(filename).startsWith(basename(path) + "-"))
            wakeup("control");
    });
    observer.on("error", error => stopEvents.abort(error));
    watchers.push(observer);
}
function scheduleExpiry() {
    clearTimeout(expiryTimer);
    if (target)
        expiryTimer = setTimeout(
            () => {
                void loadEventConnection()
                    .then(() => work?.signal("control"))
                    .catch(error => stopEvents.abort(error));
            },
            Math.max(0, (target.nextChange ?? target.expires) - Date.now())
        );
}
try {
    queueSuspension.expireDue(Date.now());
    scheduleQueueRetention();
    await connect();
    const resources = await rpc("resources/list", {});
    const templates = await rpc("resources/templates/list", {});
    if (
        !resources.resources?.some(item => item.uri === "ladybird://tabs") ||
        !templates.resourceTemplates?.some(item => item.uriTemplate === "ladybird://console/tab/{tab_id}")
    )
        throw new Error("Ladybird necesita el canal push nativo. Actualiza el navegador; no se usará polling.");
    const response = await fetch("http://127.0.0.1:7334/mcp", {
        headers: {
            ...headers,
            Authorization: "Bearer " + readFileSync("/run/ladybird-private-mcp/token", "ascii").trim(),
            Accept: "text/event-stream",
        },
        signal: stopEvents.signal,
    });
    // Begin consuming before subscribing/reading. Invalidations arriving during
    // a read cause a second drain, rather than being lost or scanned on a timer.
    const receiving = consumeResourceEvents(
        response,
        uri => {
            wakeup(uri);
        },
        { signal: stopEvents.signal }
    );
    receiving.catch(error => stopEvents.abort(error));
    await rpc("resources/subscribe", { uri: "ladybird://tabs" });
    watchChanges(process.env.LADYBIRD_PERMISSIONS_FILE);
    watchChanges("/var/lib/ladybird-whatsapp-links/completions.sqlite3");
    process.once("SIGTERM", () => stopEvents.abort());
    process.once("SIGINT", () => stopEvents.abort());
    scheduleExpiry();
    await work.signal("bootstrap");
    await receiving;
} catch (error) {
    if (!stopEvents.signal.aborted) throw error;
    if (stopEvents.signal.reason instanceof Error && stopEvents.signal.reason.name !== "AbortError")
        throw stopEvents.signal.reason;
} finally {
    stopEvents.abort();
    clearTimeout(retryTimer);
    clearTimeout(expiryTimer);
    clearTimeout(retentionTimer);
    for (const observer of watchers) observer.close();
    await work.close();
    if (socketEnabled) await directoryServer.close();
    for (const profile of profiles.values()) {
        profile.attachments?.close();
        await profile.attachments?.cleanupDue();
    }
    db.close();
}
