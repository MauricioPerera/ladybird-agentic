import { personalInboxId } from "./personal-inbox-id.mjs";
import { createHash, randomUUID } from "node:crypto";
import { resourceEventEnvelope } from "./resource-event-contract.mjs";
import { nativeReviewEventKinds, safeNativeReviewClosure } from "./native-review-dispatch.mjs";
import type { DatabaseSync } from "node:sqlite";
import { initializeLegacyScopeMigration, isUnprovenLegacyScope } from "./legacy-event-scopes.ts";

export type EventScope = { containerId?: string; chatId?: string; self?: boolean; operationId?: string };

export function initializeEventRouting(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_subscription_scopes (
        id TEXT PRIMARY KEY, client_id TEXT NOT NULL, container_id TEXT, chat_id TEXT, include_self INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO mcp_subscription_scopes(id, client_id)
        SELECT id, 'legacy' FROM demo_subscriptions;
    CREATE TABLE IF NOT EXISTS mcp_event_channels (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL, generation TEXT NOT NULL,
        started_at INTEGER NOT NULL, UNIQUE(owner, topic)
    );
    CREATE TABLE IF NOT EXISTS mcp_event_delivery_receipts (
        subscription_id TEXT NOT NULL, generation TEXT NOT NULL, event_id TEXT NOT NULL, delivered_at INTEGER NOT NULL,
        PRIMARY KEY(subscription_id, generation, event_id)
    );`);
    db.exec("CREATE TABLE IF NOT EXISTS mcp_subscription_operations(id TEXT PRIMARY KEY, operation_id TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS mcp_subscription_resources(id TEXT PRIMARY KEY, uri TEXT NOT NULL)");
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_resource_event_state(
        id TEXT PRIMARY KEY, grant_generation TEXT NOT NULL, native_epoch TEXT NOT NULL,
        scope TEXT NOT NULL, digest TEXT NOT NULL, event_id TEXT, timestamp TEXT)`);
    initializeLegacyScopeMigration(db);
    for (const row of db
        .prepare(
            `SELECT sub.owner, sub.topic, MIN(COALESCE(started.started_at, ?)) AS started_at
        FROM demo_subscriptions sub LEFT JOIN demo_subscription_starts started ON started.id=sub.id
        WHERE sub.expires_at>? GROUP BY sub.owner, sub.topic`
        )
        .all(Date.now(), Date.now()))
        ensureEventChannel(db, String(row.owner), String(row.topic), Number(row.started_at));
}

export function ensureEventChannel(db: DatabaseSync, owner: string, topic: string, now: number) {
    const id = createHash("sha256")
        .update(JSON.stringify(["ladybird-event-channel", owner, topic]))
        .digest("hex");
    db.prepare("INSERT OR IGNORE INTO mcp_event_channels VALUES (?, ?, ?, ?, ?)").run(
        id,
        owner,
        topic,
        randomUUID().replaceAll("-", ""),
        now
    );
    return id;
}

export function eventMatchesScope(
    scope: {
        id?: unknown;
        generation?: unknown;
        operation_id?: unknown;
        client_id?: unknown;
        registration_verified?: unknown;
        container_id?: unknown;
        chat_id?: unknown;
        include_self?: unknown;
        resource_uri?: unknown;
    },
    text: string
) {
    // Missing client metadata is not historical authorization. Frozen legacy
    // migration remains unavailable until a real evidence verifier is supplied.
    if (isUnprovenLegacyScope(scope)) return false;
    // include_self is stored only after authoritative self-chat validation.
    if (scope.include_self === 1 && (!scope.container_id || !scope.chat_id)) return false;
    let value: Record<string, any>;
    try {
        value = JSON.parse(text);
    } catch {
        // Unscoped generic browser events also support plain text. A scoped
        // recipient cannot accept data whose profile/chat cannot be checked.
        return !scope.operation_id && !scope.container_id && !scope.chat_id;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if(scope.chat_id===personalInboxId||value.chat_id===personalInboxId){
        return scope.chat_id===personalInboxId && scope.container_id==='personal' && !scope.operation_id &&
            !scope.resource_uri && value.source==='whatsapp' && value.containerId==='personal' &&
            value.chat_id===scope.chat_id && ['subscribed_message','whatsapp_attachment','whatsapp_attachment_unavailable'].includes(value.tipo);
    }
    if (scope.resource_uri) return resourceEventEnvelope(scope, value);
    if (value.tipo === "native_resource_updated") return false;
    if (value.tipo === "native_review_closed" && !safeNativeReviewClosure(value)) return false;
    if (scope.operation_id || nativeReviewEventKinds.includes(value.tipo)) {
        return Boolean(
            scope.operation_id &&
            value.operationId === scope.operation_id &&
            scope.id === value.recipient_subscription_id &&
            scope.generation === value.recipient_generation &&
            scope.container_id &&
            value.containerId === scope.container_id &&
            value.source === "ladybird" &&
            nativeReviewEventKinds.includes(value.tipo)
        );
    }
    // Installation/profile discovery is not consent to monitor every chat.
    // A conversation filter is mandatory for all message/file payloads.
    if (
        !scope.chat_id &&
        [
            "subscribed_message",
            "whatsapp_attachment",
            "whatsapp_attachment_unavailable",
            "whatsapp_pdf_approved",
            "whatsapp_archive_approved",
        ].includes(value.tipo)
    )
        return false;
    if (scope.container_id && value.containerId !== scope.container_id) return false;
    if (!scope.chat_id) return true;
    if (value.chat_id === scope.chat_id || value.chatId === scope.chat_id || value.tool_args?.chatId === scope.chat_id)
        return true;
    // Automatic self-chat PDFs already have their own permission check and
    // use chat_id=null. They belong only to an explicitly selected self chat.
    return (
        scope.include_self === 1 &&
        value.source === "whatsapp" &&
        value.tipo === "whatsapp_attachment" &&
        value.chat_id === null
    );
}
