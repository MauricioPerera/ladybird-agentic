import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createQueueSuspension, initializeQueueSuspension, queueRetryWindowMs } from "../event-queue-suspension.mjs";

const gen = "a".repeat(32),
    bytes = Buffer.from("encrypted retry descriptor");
function database(t) {
    const db = new DatabaseSync(":memory:");
    db.exec(
        "CREATE TABLE events(id TEXT PRIMARY KEY,payload BLOB,due INTEGER,attempts INTEGER,watch_id TEXT,generation TEXT)"
    );
    t.after(() => db.close());
    return db;
}
function put(db, id, watch = "qa", enqueuedAt) {
    db.prepare("INSERT INTO events(id,payload,due,attempts,watch_id,generation,enqueued_at) VALUES(?,?,?,?,?,?,?)").run(
        id,
        bytes,
        123,
        2,
        watch,
        gen,
        enqueuedAt ?? null
    );
}

test("only existing unknown-time rows are inventoried; newly inserted unknown-time producers never become legacy history", t => {
    const db = database(t);
    initializeQueueSuspension(db);
    put(db, "existing");
    const queue = createQueueSuspension(db, () => 1000);
    put(db, "new-without-clock", "work");
    put(db, "new-clocked", "work", 1001);
    queue.holdPreCutover(gen, 1000, 100000, 1002);
    assert.equal(
        db.prepare("SELECT suspended_reason FROM events WHERE id='existing'").get().suspended_reason,
        "legacy_scope_unproven"
    );
    for (const id of ["new-without-clock", "new-clocked"]) {
        const row = db.prepare("SELECT * FROM events WHERE id=?").get(id);
        assert.equal(row.scope_hold, 0);
        assert.equal(row.retention_deadline, id === "new-clocked" ? 1001 + queueRetryWindowMs : null);
        assert.equal(row.suspended_reason, null);
    }
    createQueueSuspension(db, () => 2000).holdPreCutover(gen, 1000, 100000, 2000);
    assert.equal(
        db.prepare("SELECT legacy_preexisting FROM events WHERE id='new-without-clock'").get().legacy_preexisting,
        0
    );
    assert.throws(() => db.prepare("UPDATE event_queue_cutover_inventory SET observed_at=99999").run(), /immutable/);
});

test("unknown pre-cutover retry payload expires at original expiry, retaining ID/reason and leaving another profile untouched", t => {
    const db = database(t);
    initializeQueueSuspension(db);
    put(db, "old", "qa");
    let clock = 1000;
    const queue = createQueueSuspension(db, () => clock);
    put(db, "ordinary-other-profile", "work", 1001);
    queue.holdPreCutover(gen, 1000, 5000);
    const original = db.prepare("SELECT * FROM events WHERE id='old'").get();
    assert.equal(original.enqueued_at, null, "No historical insertion time is invented");
    assert.equal(original.retention_deadline, 5000);
    assert.equal(queue.nextExpiry(), 5000);
    clock = 3000;
    queue.resumeOnControl(gen);
    queue.holdPreCutover(gen, 1000, 99999999);
    assert.equal(db.prepare("SELECT retention_deadline FROM events WHERE id='old'").get().retention_deadline, 5000);
    createQueueSuspension(db, () => clock);
    clock = 5000;
    assert.equal(queue.expireDue(), 1);
    const expired = db.prepare("SELECT * FROM events WHERE id='old'").get();
    assert.equal(expired.payload, null);
    assert.equal(expired.id, original.id);
    assert.equal(expired.suspended_reason, "legacy_scope_unproven");
    assert.equal(expired.retention_expired_at, 5000);
    assert.equal(expired.attempts, 2);
    assert.equal(expired.generation, gen);
    assert.deepEqual(
        Buffer.from(db.prepare("SELECT payload FROM events WHERE id='ordinary-other-profile'").get().payload),
        bytes
    );
    assert.equal(queue.nextExpiry(), 1001 + queueRetryWindowMs);
    assert.equal(queue.expireDue(), 0);
});

test("cutover/retry retention is at most thirty minutes, clocked work keeps its earlier retry deadline, and deadlines are immutable", t => {
    const db = database(t);
    initializeQueueSuspension(db);
    put(db, "unknown");
    put(db, "known-before", "qa", 900);
    const queue = createQueueSuspension(db, () => 1000);
    queue.holdPreCutover(gen, 1000, Number.MAX_SAFE_INTEGER);
    assert.equal(
        db.prepare("SELECT retention_deadline FROM events WHERE id='unknown'").get().retention_deadline,
        1000 + queueRetryWindowMs
    );
    assert.equal(
        db.prepare("SELECT retention_deadline FROM events WHERE id='known-before'").get().retention_deadline,
        900 + queueRetryWindowMs
    );
    assert.throws(() => db.prepare("UPDATE events SET enqueued_at=2000 WHERE id='known-before'").run(), /immutable/);
    assert.throws(() => db.prepare("UPDATE events SET enqueued_at=100 WHERE id='unknown'").run(), /immutable/);
    assert.throws(
        () => db.prepare("UPDATE events SET retention_deadline=retention_deadline+1 WHERE id='unknown'").run(),
        /extended/
    );
});

test("an unavailable broker cannot leave the initial unknown retry queue without a finite deadline", t => {
    const db = database(t);
    initializeQueueSuspension(db);
    put(db, "offline-old");
    let clock = 1000;
    const queue = createQueueSuspension(db, () => clock, 2000);
    assert.equal(queue.nextExpiry(), 2000);
    // No connection/cutoff API is called in this scenario. A later startup
    // scrubs already expired retry content without extending its deadline.
    clock = 3000;
    createQueueSuspension(db, () => clock, 99999999);
    const row = db.prepare("SELECT * FROM events WHERE id='offline-old'").get();
    assert.equal(row.payload, null);
    assert.equal(row.retention_deadline, 2000);
    assert.equal(row.suspended_reason, "legacy_scope_unproven");
});

test("a confirmed absence of all destinations retires this owner/topic queue without touching a separate queue", t => {
    const db = database(t);
    initializeQueueSuspension(db);
    put(db, "old-removed");
    const queue = createQueueSuspension(db, () => 1000);
    put(db, "other-profile", "work", 1001);
    const other = database(t);
    initializeQueueSuspension(other);
    createQueueSuspension(other, () => 1000);
    put(other, "separate-profile-queue", "work", 1001);
    assert.equal(queue.expireUnroutable(1100), 2);
    assert.equal(db.prepare("SELECT payload FROM events WHERE id='old-removed'").get().payload, null);
    assert.equal(db.prepare("SELECT payload FROM events WHERE id='other-profile'").get().payload, null);
    assert.equal(
        db.prepare("SELECT suspended_reason FROM events WHERE id='other-profile'").get().suspended_reason,
        "delivery_destination_unavailable"
    );
    assert.deepEqual(
        Buffer.from(other.prepare("SELECT payload FROM events WHERE id='separate-profile-queue'").get().payload),
        bytes
    );
});
