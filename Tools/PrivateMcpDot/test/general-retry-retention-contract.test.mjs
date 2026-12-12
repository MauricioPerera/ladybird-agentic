import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createQueueSuspension } from "../event-queue-suspension.mjs";
const run = promisify(execFile);
for (const mode of ["deadline", "outage", "transient", "permanent", "no-target", "connection-outage"]) {
    test("general retry retention: actual forwarder " + mode, async () => {
        const result = await run(
            process.execPath,
            [
                "--experimental-vm-modules",
                fileURLToPath(new URL("./fixtures/general-retry-forwarder.mjs", import.meta.url)),
                mode,
            ],
            { timeout: 15000 }
        );
        assert.match(result.stdout, new RegExp("general-retention-contract: " + mode + " passed"));
    });
}
function database() {
    const db = new DatabaseSync(":memory:");
    db.exec(
        "CREATE TABLE events(id TEXT PRIMARY KEY,received INTEGER,payload BLOB,due INTEGER,attempts INTEGER DEFAULT 0,watch_id TEXT,generation TEXT,enqueued_at INTEGER)"
    );
    return db;
}
test("general retry retention: known rows expire without legacy and preserve other queue", () => {
    const db = database(),
        other = database(),
        start = 100000;
    for (const d of [db, other])
        d.prepare(
            "INSERT INTO events(id,received,payload,due,attempts,watch_id,generation,enqueued_at) VALUES('normal',0,X'0102',?,2,'qa-chat','gen',?)"
        ).run(start, start);
    const queue = createQueueSuspension(db, () => start),
        otherQueue = createQueueSuspension(other, () => start + 1000);
    const row = db.prepare("SELECT * FROM events").get();
    assert.equal(row.retention_deadline, start + 1800000);
    assert.equal(queue.nextExpiry(), start + 1800000);
    queue.expireDue(start + 1800000);
    const expired = db.prepare("SELECT * FROM events").get();
    assert.equal(expired.payload, null);
    assert.equal(expired.suspended_reason, "retry_retention_expired");
    assert.equal(expired.id, "normal");
    assert.equal(expired.generation, "gen");
    assert.equal(expired.attempts, 2);
    assert.ok(
        other.prepare("SELECT payload FROM events").get().payload,
        "separate profile queue must remain untouched"
    );
    assert.equal(otherQueue.nextExpiry(), start + 1800000);
    db.close();
    other.close();
});

test("general retry retention: insertion deadline and attempt budget cannot reset on restart", () => {
    const db = database(),
        start = 100000;
    let queue = createQueueSuspension(db, () => start);
    db.prepare(
        "INSERT INTO events(id,received,payload,due,attempts,watch_id,generation,enqueued_at) VALUES('normal',0,X'01',?,0,'qa','gen',?)"
    ).run(start, start);
    const original = db.prepare("SELECT * FROM events").get();
    for (let i = 1; i <= 5; i++) {
        assert.equal(queue.reserveAttempt("normal", start + i), i);
        queue = createQueueSuspension(db, () => start + i, Number.MAX_SAFE_INTEGER);
        assert.equal(
            db.prepare("SELECT retention_deadline FROM events").get().retention_deadline,
            original.retention_deadline
        );
    }
    assert.equal(queue.reserveAttempt("normal", start + 6), null);
    const expired = db.prepare("SELECT * FROM events").get();
    assert.equal(expired.attempts, 5);
    assert.equal(expired.payload, null);
    assert.equal(expired.suspended_reason, "retry_exhausted");
    db.close();
});
test("general retry retention: missing broker does not erase before deadline; confirmed cancellation does", () => {
    const db = database(),
        start = 100000;
    const queue = createQueueSuspension(db, () => start);
    db.prepare(
        "INSERT INTO events(id,received,payload,due,attempts,watch_id,generation,enqueued_at) VALUES('normal',0,X'01',?,0,'work','gen',?)"
    ).run(start, start);
    assert.equal(queue.expireDue(start + 1000), 0);
    assert.ok(db.prepare("SELECT payload FROM events").get().payload);
    assert.equal(queue.expireUnroutable(start + 1001), 1);
    const row = db.prepare("SELECT * FROM events").get();
    assert.equal(row.payload, null);
    assert.equal(row.suspended_reason, "delivery_destination_unavailable");
    assert.equal(row.id, "normal");
    assert.equal(row.generation, "gen");
    db.close();
});
