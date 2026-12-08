import { selectedChatEvent } from "./selected-chat-event.mjs";
import { pdfToolResult } from "./pdf-tool-result.mjs";
import { readPermissions, effectivePermission, permissionChangeEvent } from "./browser-permissions.mjs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { eventName } from "./mcp-events.ts";
import { deliverEvent } from "./dot-event-delivery.mjs";
import { createChatDirectory, createChatDirectoryServer } from "./dot-whatsapp-directory.mjs";
import { createSelfPdfForwarder } from "./dot-self-pdf-forwarder.mjs";
import { profileEventParts, profilePattern, whatsappProfiles } from "./dot-whatsapp-profiles.mjs";

const state = process.env.STATE_DIRECTORY;
const config = JSON.parse(readFileSync(join(process.env.RUNTIME_DIRECTORY, "subscription.json"), "utf8"));
const sha256 = value => createHash("sha256").update(value).digest("hex");
const refreshMs = 5 * 60_000;
const deadline = Math.min(config.subscription?.expires ?? Infinity, Date.now() + refreshMs);
const chatEventsKey = "Symbol.for('ladybird.whatsapp.chat-events.observer.v1')";
const chatEventsObserver = readFileSync(new URL("./whatsapp-chat-events.js", import.meta.url), "utf8");
const selectedChatsKey = "Symbol.for('ladybird.whatsapp.selected-chats.observer.v3')";
const selectedChatsSource = readFileSync(new URL("./whatsapp-selected-chats.js", import.meta.url), "utf8");
const installChatEvents = `const { Chat, Msg } = window.require('WAWebCollections');
const me = window.require('WAWebUserPrefsMeUser');
const own = new Set([me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.(), me.getMaybeMeUser?.()]
    .map(id => typeof id === 'string' ? id : (id?._serialized ?? id?.$1)).filter(Boolean));
return (${chatEventsObserver})(Chat, Msg, own, Math.floor(Date.now() / 1000));`;
let lastStatus;

function status(message) {
    if (lastStatus !== message) console.info(message);
    lastStatus = message;
}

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
const settings = whatsappProfiles();
function profileEntry(containerId, selfPdfNotBefore = 0) {
    return {
        containerId,
        selfPdfNotBefore,
        directory: createChatDirectory(
            db,
            key,
            config.owner,
            findSharedFiles,
            readSharedPdf,
            archiveRequest,
            readMessages,
            containerId
        ),
        tabId: undefined,
        watchedVersion: -1,
        nextDirectoryRead: 0,
    };
}
const profiles = new Map([...settings].map(([id, since]) => [id, profileEntry(id, since)]));
const schedule = db.prepare(
    "INSERT OR IGNORE INTO events(id, received, payload, due, watch_id, generation) VALUES (?, ?, ?, ?, ?, ?)"
);
const next = db.prepare(
    `SELECT id, payload, attempts, watch_id FROM events
     WHERE generation = ? AND payload IS NOT NULL AND due <= ? ORDER BY received, rowid LIMIT 1`
);
const finish = db.prepare("UPDATE events SET payload=NULL WHERE id=?");
const retry = db.prepare("UPDATE events SET due=?, attempts=attempts+1 WHERE id=?");
db.exec(
    "CREATE TABLE IF NOT EXISTS pending_pdf_approvals (id TEXT PRIMARY KEY, target BLOB NOT NULL, deadline INTEGER NOT NULL)"
);
const rememberPdf = db.prepare("INSERT OR IGNORE INTO pending_pdf_approvals VALUES (?, ?, ?)");
const pendingPdfs = db.prepare("SELECT id, target FROM pending_pdf_approvals ORDER BY rowid");
const removePdf = db.prepare("DELETE FROM pending_pdf_approvals WHERE id=?");
const prunePdfs = db.prepare("DELETE FROM pending_pdf_approvals WHERE deadline <= ?");
const bufferedIds = new Set();
const eventSubscription = callback();
if (eventSubscription) {
    db.prepare(
        `UPDATE events SET payload = NULL
        WHERE payload IS NOT NULL AND (generation IS NULL OR generation <> ?)`
    ).run(eventSubscription.generation);
}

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
        return;
    if (!eventSubscription || bufferedIds.has(id) || timestamp < Math.floor((eventSubscription.startedAt ?? 0) / 1000))
        return;
    const event = {
        eventId: id,
        name: eventName,
        timestamp: new Date(timestamp * 1000).toISOString(),
        data: { topic: config.topic, text: JSON.stringify(envelope) },
        cursor: null,
    };
    schedule.run(id, timestamp, encrypt(JSON.stringify(event)), Date.now(), watchId, eventSubscription.generation);
    bufferedIds.add(id);
    if (bufferedIds.size > 512) bufferedIds.delete(bufferedIds.values().next().value);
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

function queueWatched({ directory, containerId }, message) {
    const event = selectedChatEvent(directory, containerId, message);
    if (event) enqueue(event.id, event.timestamp, event.envelope, event.watchId);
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
        const row = next.get(subscription.generation, Date.now());
        if (!row) return;
        let code;
        try {
            const event = JSON.parse(decrypt(row.payload));
            const envelope = JSON.parse(event.data.text);
            if (
                envelope.source === "whatsapp" &&
                envelope.tipo !== "whatsapp_linked" &&
                !eventPermission(envelope.containerId ?? "personal", Math.floor(Date.parse(event.timestamp) / 1000))
            ) {
                finish.run(row.id);
                continue;
            }
            const directory = profiles.get(envelope.containerId ?? "personal")?.directory;
            if (
                (envelope.source === "whatsapp" && envelope.tipo !== "whatsapp_linked" && !directory) ||
                (row.watch_id && !directory?.active(row.watch_id)) ||
                (row.id.startsWith("pdf_") && envelope.expires_at <= Date.now())
            ) {
                finish.run(row.id);
                continue;
            }
            code = await deliverEvent(config.owner, subscription, event);
        } catch {
            code = 503;
        }
        if (code >= 200 && code < 300) {
            finish.run(row.id);
            console.info("Dot aceptó un mensaje automático por HTTPS.");
            continue;
        }
        const waits = [5_000, 15_000, 60_000, 3 * 60_000, 10 * 60_000];
        const callbackExpired = [401, 403, 404, 410].includes(code);
        retry.run(Date.now() + (callbackExpired ? 60_000 : waits[Math.min(row.attempts, waits.length - 1)]), row.id);
        status("Entrega pendiente. Se conservará el identificador al reintentar.");
        if (callbackExpired) return "refresh";
    }
}

const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-03-26",
};
let nextId = 0;
async function rpc(method, params, notification = false, native = false) {
    const service = !native && process.env.LADYBIRD_PERMISSIONS_FILE;
    const token = readFileSync(
        service
            ? join(process.env.CREDENTIALS_DIRECTORY, "ladybird-native-service")
            : "/run/ladybird-private-mcp/token",
        "ascii"
    ).trim();
    headers.Authorization = "Bearer " + token;
    const call = { jsonrpc: "2.0", method, params };
    if (!notification) call.id = ++nextId;
    const res = await fetch("http://127.0.0.1:7334/mcp" + (service ? "/service" : ""), {
        method: "POST",
        headers,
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

const missingTabs = new Map();
async function resolveTab(containerId, tabs) {
    const options = tabs.filter(tab => {
        try {
            return tab.container_id === containerId && new URL(tab.url).origin === "https://web.whatsapp.com";
        } catch {
            return false;
        }
    });
    if (options.length === 0) {
        // Let configured browser bootstrap restore its tabs before opening one.
        // This also coalesces repeated attempts while a tab is being created.
        const missingSince = missingTabs.get(containerId) ?? Date.now();
        missingTabs.set(containerId, missingSince);
        if (Date.now() - missingSince < 10000) return undefined;
        missingTabs.set(containerId, Date.now());
        await tool("open_tab", {
            url: "https://web.whatsapp.com/",
            container_id: containerId,
            activate: false,
            wait_for_load: false,
        });
        return undefined;
    }
    missingTabs.delete(containerId);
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

async function configureWatches({ tabId, directory, selfPdfNotBefore }) {
    const version = directory.version;
    const result = extract(
        await tool("eval_js", {
            tab_id: tabId,
            script: `
        const { Msg } = window.require('WAWebCollections');
        const installed = (${selectedChatsSource})(Msg);
        if (installed) {
            const own = [];
            {
                const me = window.require("WAWebUserPrefsMeUser");
                own.push(...[me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.(), me.getMaybeMeUser?.()]
                    .map(id => typeof id === "string" ? id : (id?._serialized ?? id?.$1)).filter(Boolean));
            }
            globalThis[${selectedChatsKey}].update(${JSON.stringify(directory.watches())}, own, ${Boolean(selfPdfNotBefore)});
        }
        return {ladybirdToDot:true, message:{installed}};
    `,
        })
    );
    if (!result?.installed) throw new Error("No se pudo activar la escucha de chats seleccionados.");
    directory.applied(version);
    return version;
}

let refreshRequested = false;
const socketEnabled = process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === "1";
const directoryProfiles = new Map([...profiles].map(([id, profile]) => [id, profile.directory]));
const directoryServer = createChatDirectoryServer(
    directoryProfiles,
    config.owner,
    (method, args) => callPrivateGateway(method, args, 6500),
    (method, params) => rpc(method, params, false, true),
    () => ({
        ready: Boolean(callback()),
        connectionId: callback()?.id,
        event: { name: eventName, arguments: { topic: config.topic } },
    }),
    () => {
        refreshRequested = true;
    }
);
if (socketEnabled) await directoryServer.start();
const target = eventSubscription;
for (const profile of profiles.values()) {
    profile.selfPdfs = createSelfPdfForwarder({
        db,
        config: { ...config, selfPdfNotBefore: profile.selfPdfNotBefore },
        containerId: profile.containerId,
        subscriptionId: target?.id,
        tool,
        extract,
        encrypt,
        decrypt,
        status,
    });
}

function invalidate(profile) {
    profile.tabId = undefined;
    profile.nextDirectoryRead = 0;
    profile.watchedVersion = -1;
    profile.directory.invalidate();
}

async function stopPageMonitoring(tabId) {
    await tool("eval_js", {
        tab_id: tabId,
        script: `
                for (const key of [${chatEventsKey}, ${selectedChatsKey}, Symbol.for('ladybird.whatsapp.self-signal-observer.v2'), Symbol.for('ladybird.whatsapp.self-pdfs.v2'), Symbol.for('ladybird.whatsapp.attachment-links.v3')])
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
    if (tabId === undefined) return;
    if (socketEnabled && Date.now() >= profile.nextDirectoryRead) {
        await refreshDirectory(profile);
        profile.nextDirectoryRead = Date.now() + 12_000;
    }
    if (!eventPermission(profile.containerId)) {
        if (profile.monitoringDisabled !== true) {
            await stopPageMonitoring(tabId);
        }
        profile.monitoringDisabled = true;
        return;
    }
    profile.monitoringDisabled = false;
    const result = extract(
        await tool("eval_js", {
            tab_id: tabId,
            script: `
            if (location.origin !== "https://web.whatsapp.com") return null;
            const chatEvents = globalThis[${chatEventsKey}];
            const watched = globalThis[${selectedChatsKey}];
            return { ladybirdToDot:true, message:{
                chatEventsActive:Boolean(chatEvents?.active), changes:chatEvents?.read() ?? [],
                watchedActive:Boolean(watched?.active), watched:watched?.read() ?? [],
            } };
        `,
        })
    );
    if (!result) throw new Error("La pestaña de WhatsApp no está disponible");
    if (!result.chatEventsActive) await tool("eval_js", { tab_id: tabId, script: installChatEvents });
    for (const change of result.changes) queueChatEvent(profile, change);
    if (socketEnabled) {
        for (const message of result.watched) queueWatched(profile, message);
        if (!result.watchedActive || profile.watchedVersion !== profile.directory.version) {
            profile.watchedVersion = await configureWatches(profile);
        }
    }
}

let connected = false;
while (Date.now() < deadline && !refreshRequested) {
    let browser;
    try {
        if (!connected) await connect();
        const [{ tabs }, { containers }] = await Promise.all([tool("list_tabs"), tool("list_containers")]);
        browser = {
            tabs,
            allowed: new Set(
                containers.filter(item => item.ephemeral !== true && item.mcp_allowed !== false).map(item => item.id)
            ),
        };
        connected = true;
    } catch {
        connected = false;
        for (const profile of profiles.values()) invalidate(profile);
        status("Esperando el MCP nativo de Ladybird.");
    }
    if (browser) {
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
                try {
                    await observe(profile, browser.tabs);
                } catch {
                    invalidate(profile);
                }
            })
        );
    }
    if (target) {
        try {
            queuePermissionChanges();
        } catch {
            status("La consulta de permisos se reintentará.");
        }
        try {
            await queueApprovedPdfs();
        } catch {
            status("La consulta de aprobaciones de PDF se reintentará.");
        }
        try {
            await queueWhatsAppLinks();
        } catch {
            status("La consulta de vinculaciones de WhatsApp se reintentará.");
        }
        const batches = await Promise.all(
            [...profiles.values()].map(async ({ tabId, selfPdfs, containerId }) => {
                if (tabId === undefined || !selfPdfs || !eventPermission(containerId)) return;
                try {
                    return await selfPdfs.run(tabId);
                } catch {
                    status("La consulta de PDFs nuevos se reintentará.");
                }
            })
        );
        if (batches.includes("refresh") || (await deliver(target)) === "refresh") break;
    }
    await sleep(browser ? 1500 : 4000);
}
if (socketEnabled) await directoryServer.close();
db.close();
