import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const legacyRetryWindowMs = 30 * 60_000;

export const legacyScopeSuspended = Object.freeze({
    status: 423,
    reason: "legacy_scope_unproven",
    suspended: true,
});

export function isLegacyScopeSuspended(value: unknown): value is typeof legacyScopeSuspended {
    return (
        value !== null &&
        typeof value === "object" &&
        (value as Record<string, unknown>).status === 423 &&
        (value as Record<string, unknown>).reason === "legacy_scope_unproven" &&
        (value as Record<string, unknown>).suspended === true
    );
}

export function isUnprovenLegacyScope(scope: { client_id?: unknown; registration_verified?: unknown }) {
    return (
        typeof scope.client_id !== "string" ||
        !scope.client_id ||
        (scope.client_id === "legacy" && scope.registration_verified !== 1)
    );
}

export function legacySubscriptionIdentity(owner: string, url: string, name: string, topic: string) {
    return createHash("sha256")
        .update(JSON.stringify([owner, url, name, topic]))
        .digest("hex");
}

export function initializeLegacyScopeMigration(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_verified_event_registrations (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL, client_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_legacy_cutovers (
        owner TEXT NOT NULL, topic TEXT NOT NULL, quarantined_at INTEGER NOT NULL,
        retention_until INTEGER NOT NULL, PRIMARY KEY(owner,topic)
    );
    CREATE TRIGGER IF NOT EXISTS mcp_legacy_cutover_immutable
        BEFORE UPDATE ON mcp_legacy_cutovers BEGIN SELECT RAISE(ABORT,'legacy cutover is immutable'); END;
    CREATE TABLE IF NOT EXISTS mcp_legacy_scope_migrations (
        subscription_id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL,
        generation TEXT, subscription_started_at INTEGER, state TEXT NOT NULL,
        reason TEXT NOT NULL, snapshot_id TEXT
    );
    CREATE TABLE IF NOT EXISTS mcp_legacy_scope_bindings (
        subscription_id TEXT NOT NULL, generation TEXT NOT NULL, snapshot_id TEXT NOT NULL,
        container_id TEXT NOT NULL, chat_id TEXT NOT NULL, started_at INTEGER NOT NULL,
        include_self INTEGER NOT NULL,
        PRIMARY KEY(subscription_id,generation,container_id,chat_id)
    );
    CREATE TRIGGER IF NOT EXISTS mcp_legacy_scope_binding_immutable_update
        BEFORE UPDATE ON mcp_legacy_scope_bindings BEGIN SELECT RAISE(ABORT,'legacy bindings are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS mcp_legacy_scope_binding_immutable_delete
        BEFORE DELETE ON mcp_legacy_scope_bindings BEGIN SELECT RAISE(ABORT,'legacy bindings are immutable'); END;
    INSERT OR IGNORE INTO mcp_legacy_scope_migrations(subscription_id,owner,topic,generation,subscription_started_at,state,reason,snapshot_id)
        SELECT sub.id,sub.owner,sub.topic,grant.generation,started.started_at,
        'quarantined','legacy_scope_unproven',NULL FROM demo_subscriptions sub
        LEFT JOIN demo_subscription_grants grant ON grant.id=sub.id
        LEFT JOIN demo_subscription_starts started ON started.id=sub.id
        LEFT JOIN mcp_subscription_scopes scope ON scope.id=sub.id
        LEFT JOIN mcp_verified_event_registrations proof ON proof.id=sub.id
            AND proof.owner=sub.owner AND proof.topic=sub.topic AND proof.client_id=scope.client_id
        WHERE scope.client_id IS NULL OR scope.client_id='' OR (scope.client_id='legacy' AND proof.id IS NULL)`);
    const columns = new Set(
        db
            .prepare("PRAGMA table_info(mcp_legacy_scope_migrations)")
            .all()
            .map(row => row.name)
    );
    if (!columns.has("quarantined_at"))
        db.exec("ALTER TABLE mcp_legacy_scope_migrations ADD COLUMN quarantined_at INTEGER");
    if (!columns.has("original_expires_at"))
        db.exec("ALTER TABLE mcp_legacy_scope_migrations ADD COLUMN original_expires_at INTEGER");
    db.exec(`CREATE TRIGGER IF NOT EXISTS mcp_legacy_original_deadline_immutable
        BEFORE UPDATE OF quarantined_at,original_expires_at ON mcp_legacy_scope_migrations
        WHEN OLD.quarantined_at IS NOT NULL AND
        (NEW.quarantined_at IS NOT OLD.quarantined_at OR NEW.original_expires_at IS NOT OLD.original_expires_at)
        BEGIN SELECT RAISE(ABORT,'legacy cutover and original expiry are immutable'); END`);
    recordLegacyCutovers(db);
}

export function recordLegacyCutovers(db: DatabaseSync, now = Date.now()) {
    const rows = db
        .prepare(
            `SELECT sub.id,sub.owner,sub.topic,sub.expires_at,grant.generation,started.started_at
        FROM demo_subscriptions sub LEFT JOIN mcp_subscription_scopes scope ON scope.id=sub.id
        LEFT JOIN demo_subscription_grants grant ON grant.id=sub.id
        LEFT JOIN demo_subscription_starts started ON started.id=sub.id
        LEFT JOIN mcp_verified_event_registrations proof ON proof.id=sub.id AND proof.owner=sub.owner
            AND proof.topic=sub.topic AND proof.client_id=scope.client_id
        LEFT JOIN mcp_legacy_scope_migrations migration ON migration.subscription_id=sub.id
        WHERE (scope.client_id IS NULL OR scope.client_id='' OR (scope.client_id='legacy' AND proof.id IS NULL))
        AND (migration.subscription_id IS NULL OR migration.quarantined_at IS NULL)`
        )
        .all();
    for (const row of rows) {
        const originalDeadline = Math.min(
            now + legacyRetryWindowMs,
            ...rows
                .filter(candidate => candidate.owner === row.owner && candidate.topic === row.topic)
                .map(candidate => Number(candidate.expires_at))
        );
        db.prepare("INSERT OR IGNORE INTO mcp_legacy_cutovers VALUES(?,?,?,?)").run(
            row.owner,
            row.topic,
            now,
            originalDeadline
        );
        db.prepare(
            `INSERT OR IGNORE INTO mcp_legacy_scope_migrations
            (subscription_id,owner,topic,generation,subscription_started_at,state,reason,snapshot_id)
            VALUES(?,?,?,?,?,'quarantined','legacy_scope_unproven',NULL)`
        ).run(row.id, row.owner, row.topic, row.generation ?? null, row.started_at ?? null);
        const cutoff = db
            .prepare("SELECT quarantined_at FROM mcp_legacy_cutovers WHERE owner=? AND topic=?")
            .get(row.owner, row.topic);
        db.prepare(
            "UPDATE mcp_legacy_scope_migrations SET quarantined_at=?,original_expires_at=? WHERE subscription_id=? AND quarantined_at IS NULL"
        ).run(cutoff!.quarantined_at, row.expires_at, row.id);
    }
}

export function installFrozenLegacyScopeBindings(_db: DatabaseSync, _evidence: unknown): never {
    // Reserved server-private API. A boolean or digest does NOT prove a writer
    // barrier, historical ownership or an exclusive pre-modern snapshot.
    // No operational historical-evidence verifier exists in this release.
    throw Object.assign(
        new Error("Historical evidence verifier is not implemented; legacy scope remains quarantined"),
        {
            code: "legacy_migration_evidence_verifier_pending",
        }
    );
}
