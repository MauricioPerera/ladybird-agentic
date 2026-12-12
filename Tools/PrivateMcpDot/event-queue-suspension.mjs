export const queueRetryWindowMs = 30 * 60_000;
export const queueDeliveryAttemptLimit = 5;

export function initializeQueueSuspension(db) {
    const columns = new Set(
        db
            .prepare("PRAGMA table_info(events)")
            .all()
            .map(row => row.name)
    );
    for (const [name, type] of [
        ["suspended_reason", "TEXT"],
        ["suspended_at", "INTEGER"],
        ["scope_hold", "INTEGER NOT NULL DEFAULT 0"],
        ["enqueued_at", "INTEGER"],
        ["legacy_preexisting", "INTEGER NOT NULL DEFAULT 0"],
        ["retention_deadline", "INTEGER"],
        ["retention_expired_at", "INTEGER"],
    ])
        if (!columns.has(name)) db.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    db.exec(`CREATE TABLE IF NOT EXISTS event_queue_cutover_inventory(slot INTEGER PRIMARY KEY CHECK(slot=1),observed_at INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS event_queue_inventory_immutable
            BEFORE UPDATE ON event_queue_cutover_inventory BEGIN SELECT RAISE(ABORT,'queue cutover inventory is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS event_queue_insert_time_immutable
            BEFORE UPDATE OF enqueued_at ON events WHEN NEW.enqueued_at IS NOT OLD.enqueued_at
            BEGIN SELECT RAISE(ABORT,'queue insertion time is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS event_queue_retention_no_extension
            BEFORE UPDATE OF retention_deadline ON events WHEN OLD.retention_deadline IS NOT NULL
            AND (NEW.retention_deadline IS NULL OR NEW.retention_deadline>OLD.retention_deadline)
            BEGIN SELECT RAISE(ABORT,'queue retention deadline cannot be extended'); END;
        CREATE TRIGGER IF NOT EXISTS event_queue_new_retry_deadline AFTER INSERT ON events
            WHEN NEW.enqueued_at IS NOT NULL AND NEW.payload IS NOT NULL
            BEGIN UPDATE events SET retention_deadline=MIN(COALESCE(retention_deadline,NEW.enqueued_at+1800000),NEW.enqueued_at+1800000) WHERE id=NEW.id; END`);
}

export function createQueueSuspension(db, clock = () => Date.now(), initialExpiry) {
    initializeQueueSuspension(db);
    // One inventory of existing unknown-time retry rows, not historical timing.
    db.exec("BEGIN IMMEDIATE");
    try {
        if (!db.prepare("SELECT 1 FROM event_queue_cutover_inventory WHERE slot=1").get()) {
            const observed = clock();
            const provisionalDeadline = Math.min(
                observed + queueRetryWindowMs,
                Number.isSafeInteger(initialExpiry) ? initialExpiry : observed + queueRetryWindowMs
            );
            db.prepare(
                `UPDATE events SET legacy_preexisting=1,scope_hold=1,suspended_reason='legacy_scope_unproven',
                suspended_at=COALESCE(suspended_at,?),
                retention_deadline=CASE WHEN retention_deadline IS NULL THEN ? ELSE MIN(retention_deadline,?) END
                WHERE payload IS NOT NULL AND enqueued_at IS NULL`
            ).run(observed, provisionalDeadline, provisionalDeadline);
            db.prepare("INSERT INTO event_queue_cutover_inventory VALUES(1,?)").run(observed);
        }
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
    // Reconcile known insertion times once at startup. No restart may extend
    // a retry deadline, even when the broker cannot be reached.
    db.prepare(
        `UPDATE events SET retention_deadline=MIN(COALESCE(retention_deadline,enqueued_at+1800000),enqueued_at+1800000,?)
        WHERE payload IS NOT NULL AND enqueued_at IS NOT NULL`
    ).run(Number.isSafeInteger(initialExpiry) ? initialExpiry : Number.MAX_SAFE_INTEGER);
    function expireDue(now = clock()) {
        return db
            .prepare(
                `UPDATE events SET payload=NULL,retention_expired_at=COALESCE(retention_expired_at,?),
            suspended_reason=COALESCE(suspended_reason,'retry_retention_expired')
            WHERE payload IS NOT NULL AND retention_deadline IS NOT NULL AND retention_deadline<=?`
            )
            .run(now, now).changes;
    }
    expireDue(clock());
    function retire(id, reason, now = clock()) {
        db.prepare(
            `UPDATE events SET payload=NULL,suspended_reason=COALESCE(suspended_reason,?),
            retention_expired_at=COALESCE(retention_expired_at,?) WHERE id=? AND payload IS NOT NULL`
        ).run(reason, now, id);
    }
    const reserve = db.prepare(`UPDATE events SET attempts=attempts+1 WHERE id=? AND payload IS NOT NULL
        AND suspended_reason IS NULL AND attempts<${queueDeliveryAttemptLimit} AND retention_deadline>?
        RETURNING attempts`);
    return {
        reserveAttempt(id, now = clock()) {
            expireDue(now);
            const reserved = reserve.get(id, now);
            if (reserved) return Number(reserved.attempts);
            const row = db.prepare("SELECT attempts FROM events WHERE id=? AND payload IS NOT NULL").get(id);
            if (row && row.attempts >= queueDeliveryAttemptLimit) retire(id, "retry_exhausted", now);
            return null;
        },
        releaseSuspendedAttempt(id) {
            db.prepare("UPDATE events SET attempts=MAX(0,attempts-1) WHERE id=?").run(id);
        },
        retire,
        holdPreCutover(generation, cutoff, originalExpiry, now = clock()) {
            if (!generation || !Number.isSafeInteger(cutoff) || !Number.isSafeInteger(originalExpiry)) return;
            const deadline = Math.min(cutoff + queueRetryWindowMs, originalExpiry);
            db.prepare(
                `UPDATE events SET scope_hold=1,
                suspended_reason=CASE WHEN legacy_preexisting=1 AND enqueued_at IS NULL THEN 'legacy_scope_unproven' ELSE suspended_reason END,
                suspended_at=CASE WHEN legacy_preexisting=1 AND enqueued_at IS NULL THEN COALESCE(suspended_at,?) ELSE suspended_at END,
                retention_deadline=CASE WHEN retention_deadline IS NULL THEN MIN(?,COALESCE(enqueued_at+1800000,?))
                    ELSE MIN(retention_deadline,?,COALESCE(enqueued_at+1800000,?)) END
                WHERE generation=? AND payload IS NOT NULL AND
                ((enqueued_at IS NOT NULL AND enqueued_at<?) OR (legacy_preexisting=1 AND enqueued_at IS NULL))`
            ).run(now, deadline, deadline, deadline, deadline, generation, cutoff);
            expireDue(now);
        },
        suspendGeneration(generation, now = clock(), { cutoffAt, expiresAt } = {}) {
            if (!generation) return;
            const observed = db
                .prepare("SELECT observed_at FROM event_queue_cutover_inventory WHERE slot=1")
                .get().observed_at;
            const cutoff = Number.isSafeInteger(cutoffAt) ? cutoffAt : observed;
            const deadline = Math.min(
                cutoff + queueRetryWindowMs,
                Number.isSafeInteger(expiresAt) ? expiresAt : cutoff + queueRetryWindowMs
            );
            db.prepare(
                `UPDATE events SET scope_hold=1,suspended_reason=COALESCE(suspended_reason,'legacy_scope_unproven'),
                suspended_at=COALESCE(suspended_at,?),
                retention_deadline=CASE WHEN retention_deadline IS NULL THEN MIN(?,COALESCE(enqueued_at+1800000,?))
                    ELSE MIN(retention_deadline,?,COALESCE(enqueued_at+1800000,?)) END
                WHERE generation=? AND payload IS NOT NULL`
            ).run(now, deadline, deadline, deadline, deadline, generation);
            expireDue(now);
        },
        suspendEvent(id, now = clock()) {
            const row = db
                .prepare("SELECT scope_hold,retention_deadline FROM events WHERE id=? AND payload IS NOT NULL")
                .get(id);
            if (!row?.scope_hold || !Number.isSafeInteger(row.retention_deadline)) return false;
            db.prepare(
                `UPDATE events SET suspended_reason='legacy_scope_unproven',
                suspended_at=COALESCE(suspended_at,?) WHERE id=? AND payload IS NOT NULL`
            ).run(now, id);
            expireDue(now);
            return true;
        },
        discardNewUnproven(id) {
            db.prepare(
                "UPDATE events SET payload=NULL,suspended_reason='legacy_scope_not_pre_cutover' WHERE id=? AND payload IS NOT NULL AND scope_hold=0"
            ).run(id);
        },
        resumeOnControl(generation, now = clock()) {
            if (!generation) return;
            expireDue(now);
            db.prepare(
                `UPDATE events SET suspended_reason=NULL WHERE generation=? AND suspended_reason='legacy_scope_unproven'
                AND payload IS NOT NULL AND retention_deadline>? AND NOT(legacy_preexisting=1 AND enqueued_at IS NULL)`
            ).run(generation, now);
        },
        nextDue(generation) {
            return (
                db
                    .prepare(
                        `SELECT MIN(due) AS due FROM events WHERE generation=?
                AND payload IS NOT NULL AND suspended_reason IS NULL`
                    )
                    .get(generation)?.due ?? undefined
            );
        },
        nextExpiry() {
            return (
                db
                    .prepare(
                        "SELECT MIN(retention_deadline) deadline FROM events WHERE payload IS NOT NULL AND retention_deadline IS NOT NULL"
                    )
                    .get()?.deadline ?? undefined
            );
        },
        expireUnroutable(now = clock()) {
            // A successful broker lookup with no active destination is not an
            // outage. There is no remaining legacy retry lifetime to preserve.
            db.prepare(
                `UPDATE events SET retention_deadline=MIN(COALESCE(retention_deadline,?),?),
                suspended_reason=COALESCE(suspended_reason,'delivery_destination_unavailable')
                WHERE payload IS NOT NULL`
            ).run(now, now);
            return expireDue(now);
        },
        expireDue,
    };
}
