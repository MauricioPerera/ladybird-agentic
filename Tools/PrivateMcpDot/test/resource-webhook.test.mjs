import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createEventDelivery } from "../event-delivery.ts";
import { createResourceEventSource } from "../resource-event-source.mjs";
import { resourceEventEnvelope, resourceEventName, resourceEventTopic } from "../resource-event-contract.mjs";

// Deterministic acquisition double. Actual native HTTP/renderer and host Dot
// are verified separately; an idle source MUST NOT read on a scan timer.
function fixture(t) {
    const db = new DatabaseSync(":memory:");
    const sent = [],
        streams = [],
        changes = [];
    let tabs = [],
        reads = 0,
        active = true,
        epoch = "native-generation",
        paused = false,
        beforeSign,
        signing,
        failNext = false;
    const attempts = [];
    const delivery = createEventDelivery(db, async (_url, subscription, _id, body) => {
        attempts.push(_id);
        if (beforeSign) {
            signing.resolve();
            await beforeSign.promise;
        }
        assert.ok(await subscription.signingState());
        if (failNext) {
            failNext = false;
            throw new Error("uncertain network delivery");
        }
        sent.push(JSON.parse(body));
        return { status: 204, body: "" };
    });
    const backend = {
        available: async () => true,
        open: async (update, ended) => {
            const stream = { update, ended, closed: false };
            streams.push(stream);
            return {
                generation: epoch,
                change: async (...args) => changes.push(args),
                close() {
                    stream.closed = true;
                },
            };
        },
        snapshot: async uri => {
            reads++;
            if (paused) throw new Error("Native agent paused");
            if (uri !== "ladybird://tabs")
                return {
                    scope: JSON.stringify([9, "qa", new URL(tabs[0].url).origin]),
                    value: { notification: "synthetic" },
                    recheck: () => active,
                };
            return {
                scope: "ladybird://tabs",
                value: { contents: [{ text: JSON.stringify({ tabs }) }] },
                recheck: () => active,
            };
        },
    };
    const configuration = {
        db,
        owner: "operator",
        backend,
        delivery,
        profileExists: async id => ["qa", "agent"].includes(id),
        clientActive: () => active,
    };
    let source = createResourceEventSource(configuration);
    function register(id, profile = "qa", client = "client", uri = "ladybird://tabs") {
        const generation = "e".repeat(32);
        db.prepare("INSERT INTO demo_subscriptions VALUES(?,?,?,?,?,?)").run(
            id,
            "operator",
            resourceEventTopic,
            "https://callback.example/" + id,
            "secret",
            Date.now() + 60000
        );
        db.prepare("INSERT INTO demo_subscription_grants VALUES(?,?)").run(id, generation);
        db.prepare("INSERT INTO demo_subscription_starts VALUES(?,?)").run(id, Date.now());
        db.prepare("INSERT INTO mcp_subscription_scopes VALUES(?,?,?,?,?)").run(id, client, profile, null, 0);
        db.prepare("INSERT INTO mcp_verified_event_registrations VALUES(?,?,?,?)").run(
            id,
            "operator",
            resourceEventTopic,
            client
        );
        db.prepare("INSERT INTO mcp_subscription_resources VALUES(?,?)").run(id, uri);
    }
    t.after(async () => {
        await source.close();
        db.close();
    });
    return {
        db,
        delivery,
        get source() {
            return source;
        },
        sent,
        attempts,
        streams,
        changes,
        register,
        reads: () => reads,
        tabs: value => {
            tabs = value;
        },
        revoke: () => {
            active = false;
        },
        epoch: value => {
            epoch = value;
        },
        pause: () => {
            paused = true;
        },
        failDelivery: () => {
            failNext = true;
        },
        holdSigning: () => {
            beforeSign = Promise.withResolvers();
            signing = Promise.withResolvers();
            return {
                entered: signing.promise,
                release: () => {
                    beforeSign.resolve();
                    beforeSign = undefined;
                },
            };
        },
        restart: async () => {
            await source.close();
            source = createResourceEventSource(configuration);
            await source.reconcile();
        },
    };
}

const drain = async () => {
    for (let n = 0; n < 12; n++) await new Promise(resolve => setImmediate(resolve));
};
test("resource invalidations are an exact metadata envelope, never a carrier for extra page data", () => {
    const scope = { id: "a", generation: "g", container_id: "qa", resource_uri: "ladybird://tabs" };
    const value = {
        source: "ladybird",
        tipo: "native_resource_updated",
        containerId: "qa",
        resourceUri: "ladybird://tabs",
        recipient_subscription_id: "a",
        recipient_generation: "g",
    };
    assert.equal(resourceEventEnvelope(scope, value), true);
    for (const patch of [
        { containerId: "other" },
        { recipient_subscription_id: "other" },
        { resourceUri: "ladybird://console/tab/8" },
        { text: "private content" },
    ])
        assert.equal(resourceEventEnvelope(scope, { ...value, ...patch }), false);
});
test("verified resource destination receives only native event-triggered changes of its own profile", async t => {
    const f = fixture(t);
    f.register("a".repeat(64));
    await f.source.reconcile();
    const initial = f.reads();
    await drain();
    assert.equal(f.reads(), initial);
    assert.equal(f.sent.length, 0);
    f.tabs([{ id: 1, container_id: "agent", url: "https://private.example/" }]);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 0);
    f.tabs([
        { id: 1, container_id: "agent", url: "https://private.example/" },
        { id: 2, container_id: "qa", url: "https://fixture.example/" },
    ]);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].name, resourceEventName);
    const value = JSON.parse(f.sent[0].data.text);
    assert.equal(value.containerId, "qa");
    assert.equal(value.resourceUri, "ladybird://tabs");
    assert.doesNotMatch(JSON.stringify(value), /private\.example|fixture\.example|url|title/);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
});
test("another profile cannot create an update solely by reordering the native registry", async t => {
    const f = fixture(t);
    const a = { id: 2, container_id: "qa", url: "https://fixture.example/a" },
        b = { id: 3, container_id: "qa", url: "https://fixture.example/b" };
    f.tabs([a, b]);
    f.register("3".repeat(64));
    await f.source.reconcile();
    f.tabs([b, { id: 4, container_id: "agent", url: "https://other.example/" }, a]);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 0);
});
test("unsubscribe A preserves B; late notifications and revoked authorization cannot deliver", async t => {
    const f = fixture(t);
    const a = "a".repeat(64),
        b = "b".repeat(64);
    f.register(a);
    f.register(b, "qa", "other-client");
    await f.source.reconcile();
    f.delivery.revoke(a, "operator");
    await f.source.reconcile();
    assert.equal(f.streams[0].closed, true);
    assert.equal(f.streams[1].closed, false);
    f.tabs([{ id: 3, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams[0].update("ladybird://tabs");
    f.streams[1].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
    f.revoke();
    f.tabs([{ id: 4, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams[1].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
});
test("acknowledged unchanged state is not redelivered on EOF, and a new native epoch cannot leave a confirmed empty listener", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    f.register("c".repeat(64));
    await f.source.reconcile();
    f.tabs([{ id: 9, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
    f.streams[0].ended();
    t.mock.timers.tick(100);
    await drain();
    assert.equal(f.sent.length, 1, "an acknowledged snapshot must not produce another ID on forced reconciliation");
    f.epoch("replacement-browser-generation");
    f.streams.at(-1).ended();
    t.mock.timers.tick(100);
    await drain();
    await f.source.reconcile();
    f.tabs([{ id: 10, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams.at(-1).update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 2, "metadata listener must be connected after safe generation recovery");
});
test("a frontend restart restores its verified interest and checkpoint without replaying an acknowledged event", async t => {
    const f = fixture(t);
    f.register("d".repeat(64));
    await f.source.reconcile();
    f.tabs([{ id: 9, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
    await f.restart();
    assert.equal(f.sent.length, 1);
    assert.equal(f.streams.at(-1).closed, false);
    f.tabs([{ id: 10, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams.at(-1).update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 2);
});
test("a tab URI cannot inherit a replacement browser epoch or a different origin", async t => {
    for (const change of ["epoch", "origin"])
        await t.test(change, async t => {
            t.mock.timers.enable({ apis: ["setTimeout"] });
            const f = fixture(t);
            f.tabs([{ id: 9, container_id: "qa", url: "https://original.example/" }]);
            f.register("f".repeat(64), "qa", "client", "ladybird://console/tab/9");
            await f.source.reconcile();
            if (change === "epoch") {
                f.epoch("replacement");
                f.streams[0].ended();
                t.mock.timers.tick(100);
            } else {
                f.tabs([{ id: 9, container_id: "qa", url: "https://different.example/" }]);
                f.streams[0].update("ladybird://console/tab/9");
            }
            await drain();
            await assert.rejects(
                f.source.reconcile("f".repeat(64)),
                error => error.reason === "resource_scope_changed"
            );
            assert.equal(f.sent.length, 0);
            assert.ok(f.streams.every(row => row.closed));
        });
});
test("native pause after acquisition but before final signing suppresses the callback and cannot create a delivery receipt", async t => {
    const f = fixture(t);
    f.register("1".repeat(64));
    await f.source.reconcile();
    const gate = f.holdSigning();
    f.tabs([{ id: 9, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams[0].update("ladybird://tabs");
    await gate.entered;
    f.pause();
    gate.release();
    await drain();
    assert.equal(f.sent.length, 0);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM mcp_event_delivery_receipts").get().n, 0);
});
test("an uncertain delivery keeps its event ID across producer restart and obtains one receipt", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    f.register("2".repeat(64));
    await f.source.reconcile();
    f.failDelivery();
    f.tabs([{ id: 9, container_id: "qa", url: "https://fixture.example/" }]);
    f.streams[0].update("ladybird://tabs");
    await drain();
    assert.equal(f.attempts.length, 1);
    assert.equal(f.sent.length, 0);
    await f.restart();
    assert.equal(f.attempts.length, 2);
    assert.equal(new Set(f.attempts).size, 1);
    assert.equal(f.sent.length, 1);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM mcp_event_delivery_receipts").get().n, 1);
});
test("an unavailable scoped resource cannot prevent another verified destination from listening", async t => {
    const f = fixture(t),
        bad = "0".repeat(64),
        good = "9".repeat(64);
    f.register(bad, "qa", "bad-client", "ladybird://console/tab/9");
    f.register(good);
    await f.source.reconcile(good);
    await assert.rejects(f.source.reconcile(bad), error => error.reason === "resource_source_unavailable");
    f.tabs([{ id: 10, container_id: "qa", url: "https://fixture.example/" }]);
    for (const stream of f.streams) if (!stream.closed) stream.update("ladybird://tabs");
    await drain();
    assert.equal(f.sent.length, 1);
    assert.equal(JSON.parse(f.sent[0].data.text).recipient_subscription_id, good);
});
