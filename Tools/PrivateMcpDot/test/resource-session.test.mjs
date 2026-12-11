import assert from "node:assert/strict";
import test from "node:test";
import { ResourceSession, resourceSnapshot, resourceDigest } from "../native-resource-client.mjs";

test("restored checkpoints reconcile inside the resource read queue before subscribe confirms", async () => {
    for (const [value, force, expected] of [
        [1, false, 0],
        [2, false, 1],
        [1, true, 1],
    ]) {
        const sent = [];
        const session = new ResourceSession({
            open: async () => ({ generation: "fixture", change: async () => {}, close() {} }),
            initialState: () => ({
                scope: "fixture-scope",
                digest: resourceDigest({ scope: "fixture-scope", value: 1 }),
                force,
            }),
            snapshot: async () => ({ scope: "fixture-scope", value }),
            authorized: async () => true,
            send: async uri => {
                sent.push(uri);
                return true;
            },
            disconnected() {},
        });
        await session.start();
        await session.subscribe("ladybird://tabs");
        assert.equal(sent.length, expected);
        await session.close();
    }
});

// Contract tests with an explicit transport double. HTTP/native integration is
// tested separately; these barriers control races without sleep/scan timers.
function fixture() {
    let updated;
    let ended;
    let value = 0;
    let allowed = true;
    let hold;
    const changes = [],
        sent = [];
    const session = new ResourceSession({
        open: async (onUpdate, onEnd) => {
            updated = onUpdate;
            ended = onEnd;
            return { change: async (...args) => changes.push(args), close() {} };
        },
        snapshot: async () => {
            const result = value;
            if (hold) {
                const gate = hold;
                hold = undefined;
                await gate.promise;
            }
            return { result };
        },
        authorized: async () => allowed,
        send: async uri => sent.push(uri),
        disconnected() {},
    });
    return {
        session,
        changes,
        sent,
        update: uri => updated(uri),
        end: () => ended(),
        value: next => {
            value = next;
        },
        deny: () => {
            allowed = false;
        },
        hold: gate => {
            hold = gate;
        },
    };
}

test("concurrent duplicate subscribe waits for the initial outcome and cannot confirm a failed interest", async () => {
    const gate = Promise.withResolvers();
    const session = new ResourceSession({
        open: async () => ({ change: async () => {}, close() {} }),
        snapshot: () => gate.promise,
        authorized: async () => true,
        send: async () => {},
        disconnected() {},
    });
    await session.start();
    const first = session.subscribe("ladybird://tabs");
    await new Promise(resolve => setImmediate(resolve));
    let confirmed = false;
    const second = session.subscribe("ladybird://tabs").then(value => {
        confirmed = true;
        return value;
    });
    const result = Promise.allSettled([first, second]);
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(confirmed, false);
    } finally {
        gate.resolve(null);
    }
    assert.deepEqual(
        (await result).map(row => row.status),
        ["rejected", "rejected"]
    );
    await session.close();
});

test("subscribe precedes initial state; an invalidation during that state performs another read", async () => {
    const f = fixture();
    const uri = "ladybird://console/tab/1";
    await f.session.start();
    const gate = Promise.withResolvers();
    f.hold(gate);
    const subscription = f.session.subscribe(uri);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.changes, [["resources/subscribe", uri]]);
    f.value(1);
    f.update(uri);
    gate.resolve();
    await subscription;
    await f.session.work.signal(uri);
    assert.deepEqual(f.sent, [uri]);
    await f.session.close();
});

test("independent sessions, cancellation, EOF reconciliation and authorization do not cross scopes", async () => {
    const a = fixture(),
        b = fixture();
    const personal = "ladybird://console/tab/1",
        work = "ladybird://console/tab/2";
    await a.session.start();
    await b.session.start();
    await a.session.subscribe(personal);
    await b.session.subscribe(work);
    a.value(1);
    b.value(1);
    a.update(work);
    b.update(personal);
    await a.session.work.signal(work);
    await b.session.work.signal(personal);
    assert.deepEqual(a.sent, []);
    assert.deepEqual(b.sent, []);
    a.end();
    a.value(2);
    await a.session.start();
    assert.deepEqual(a.sent, [personal]);
    await a.session.unsubscribe(personal);
    a.update(personal);
    await a.session.work.signal(personal);
    assert.deepEqual(a.sent, [personal]);
    b.deny();
    b.update(work);
    await assert.rejects(b.session.work.signal(work));
    assert.deepEqual(b.sent, []);
    await a.session.close();
    await b.session.close();
});

test("resource scope rechecks the actual tab/profile/page grants before and after a native read", async () => {
    let revision = false,
        events = true;
    const rows = [
        { id: 1, container_id: "personal", url: "https://own.example/page" },
        { id: 2, container_id: "work", url: "https://work.example/page" },
    ];
    const request = async (_method, { uri }) => {
        if (uri === "ladybird://tabs") return { contents: [{ text: JSON.stringify({ tabs: rows }) }] };
        if (revision) rows[0] = { ...rows[0], container_id: "other" };
        return { contents: [{ text: "synthetic logs" }] };
    };
    const snapshot = resourceSnapshot(request, {
        current: profile => ({ mode: "read_only", events: events && profile !== "other" && profile !== "work" }),
    });
    assert.notEqual(await snapshot("ladybird://console/tab/1"), null);
    assert.equal(await snapshot("ladybird://console/tab/2"), null);
    assert.notEqual(
        await snapshot("ladybird://tabs"),
        null,
        "browser tab discovery follows read authorization, not page event grants"
    );
    assert.equal(await snapshot("ladybird://console/tab/999"), null);
    revision = true;
    assert.equal(await snapshot("ladybird://console/tab/1"), null);
    events = false;
    assert.equal(await snapshot("ladybird://console/tab/1"), null);
});

test("a tab resource cannot migrate its subscription to another permitted profile", async () => {
    let profile = "first",
        changed;
    const rows = () => [{ id: 7, container_id: profile, url: "https://fixture.example/page" }];
    const snapshot = resourceSnapshot(
        async (_method, { uri }) => ({
            contents: [{ text: JSON.stringify(uri === "ladybird://tabs" ? { tabs: rows() } : { value: profile }) }],
        }),
        { current: () => ({ mode: "full", events: true }) }
    );
    const sent = [];
    const session = new ResourceSession({
        open: async update => {
            changed = update;
            return { change: async () => {}, close() {} };
        },
        snapshot,
        authorized: async () => true,
        send: async uri => sent.push(uri),
        disconnected() {},
    });
    await session.start();
    await session.subscribe("ladybird://console/tab/7");
    profile = "second";
    changed("ladybird://console/tab/7");
    await session.work.signal("ladybird://console/tab/7");
    assert.equal(session.resources.has("ladybird://console/tab/7"), false);
    assert.deepEqual(sent, []);
    await session.close();
});

test("a new browser generation cannot inherit tab interests from a prior browser", async () => {
    let generation = "first-browser",
        resets = 0;
    const changes = [];
    const session = new ResourceSession({
        open: async () => ({ generation, change: async (...args) => changes.push(args), close() {} }),
        snapshot: async () => ({ value: "synthetic" }),
        authorized: async () => true,
        send: async () => assert.fail("No inherited notification"),
        disconnected() {},
        reset: () => {
            resets++;
        },
    });
    await session.start();
    await session.subscribe("ladybird://console/tab/7");
    session.disconnect();
    generation = "replacement-browser";
    await session.start();
    assert.equal(resets, 1);
    assert.deepEqual(changes, [["resources/subscribe", "ladybird://console/tab/7"]]);
    assert.equal(session.resources.size, 0);
    await session.close();
});

test("unsubscribe cancels an in-flight first connection without confirming or retaining its interest", async () => {
    const opening = Promise.withResolvers();
    let signal,
        opens = 0,
        closes = 0;
    const changes = [];
    const session = new ResourceSession({
        open: async (_updated, _ended, stop) => {
            signal = stop;
            opens++;
            return opening.promise;
        },
        snapshot: async () => ({}),
        authorized: async () => true,
        send: async () => assert.fail("Cancelled subscription emitted"),
        disconnected() {},
    });
    await session.start();
    assert.equal(opens, 0, "an idle MCP GET must not consume a native stream");
    const result = Promise.allSettled([session.subscribe("ladybird://tabs")]);
    await new Promise(resolve => setImmediate(resolve));
    await session.unsubscribe("ladybird://tabs");
    assert.equal(signal.aborted, true);
    opening.resolve({
        change: async (...args) => changes.push(args),
        close() {
            closes++;
        },
    });
    assert.equal((await result)[0].status, "rejected");
    assert.deepEqual(changes, []);
    assert.equal(closes, 1);
    assert.equal(session.resources.size, 0);
    await session.close();
});

test("a replacement subscription waits for an earlier physical unsubscribe instead of losing its listener", async () => {
    const deleting = Promise.withResolvers(),
        removed = Promise.withResolvers();
    const changes = [];
    let listening = false;
    const session = new ResourceSession({
        open: async () => ({
            async change(method) {
                changes.push(method);
                if (method === "resources/unsubscribe") {
                    deleting.resolve();
                    await removed.promise;
                    listening = false;
                } else listening = true;
            },
            close() {},
        }),
        snapshot: async () => ({}),
        authorized: async () => true,
        send: async () => {},
        disconnected() {},
    });
    await session.start();
    await session.subscribe("ladybird://tabs");
    const unsubscribe = session.unsubscribe("ladybird://tabs");
    await deleting.promise;
    let confirmed = false;
    const replacement = session.subscribe("ladybird://tabs").then(() => {
        confirmed = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(confirmed, false);
    assert.deepEqual(changes, ["resources/subscribe", "resources/unsubscribe"]);
    removed.resolve();
    await unsubscribe;
    await replacement;
    assert.equal(listening, true);
    assert.deepEqual(changes, ["resources/subscribe", "resources/unsubscribe", "resources/subscribe"]);
    await session.close();
});

test("revoking one resource cannot suppress an unrelated allowed resource in the same MCP session", async () => {
    const personal = "ladybird://console/tab/1",
        work = "ladybird://console/tab/2";
    let denied = false,
        value = 0,
        updated;
    const sent = [];
    const session = new ResourceSession({
        open: async callback => {
            updated = callback;
            return { change: async () => {}, close() {} };
        },
        snapshot: async uri => (denied && uri === personal ? null : { value }),
        authorized: async () => true,
        send: async uri => sent.push(uri),
        disconnected() {},
    });
    await session.start();
    await session.subscribe(personal);
    await session.subscribe(work);
    denied = true;
    value++;
    updated(personal);
    updated(work);
    await assert.doesNotReject(session.work.signal(work));
    assert.deepEqual(sent, [work]);
    assert.equal(session.resources.has(personal), false);
    assert.equal(session.resources.has(work), true);
    await session.close();
});

test("an old failed snapshot cannot disconnect a replacement subscription", async () => {
    const held = Promise.withResolvers(),
        entered = Promise.withResolvers();
    let hold = false,
        changed;
    const sent = [];
    const session = new ResourceSession({
        open: async update => {
            changed = update;
            return { change: async () => {}, close() {} };
        },
        snapshot: async () => {
            if (hold) {
                hold = false;
                entered.resolve();
                await held.promise;
            }
            return { value: 1 };
        },
        authorized: async () => true,
        send: async uri => sent.push(uri),
        disconnected() {},
    });
    await session.start();
    await session.subscribe("ladybird://tabs");
    hold = true;
    changed("ladybird://tabs");
    await entered.promise;
    await session.unsubscribe("ladybird://tabs");
    await session.subscribe("ladybird://tabs");
    held.reject(new Error("Old connection failed"));
    await session.work.signal("ladybird://tabs");
    assert.equal(session.active, true);
    assert.equal(session.resources.has("ladybird://tabs"), true);
    assert.deepEqual(sent, []);
    await session.close();
});

test("a late authorization result cannot deliver a cancelled generation into its replacement stream", async () => {
    const entered = Promise.withResolvers(),
        release = Promise.withResolvers();
    let value = 0,
        changed,
        hold = false,
        checks = 0;
    const sent = [];
    const session = new ResourceSession({
        open: async update => {
            changed = update;
            return { change: async () => {}, close() {} };
        },
        snapshot: async () => ({ value }),
        authorized: async () => {
            if (hold && ++checks === 2) {
                hold = false;
                entered.resolve();
                await release.promise;
            }
            return true;
        },
        send: async uri => sent.push(uri),
        disconnected() {},
    });
    const uri = "ladybird://tabs";
    await session.start();
    await session.subscribe(uri);
    value++;
    hold = true;
    changed(uri);
    await entered.promise;
    await session.unsubscribe(uri);
    await session.subscribe(uri);
    release.resolve();
    await session.work.signal(uri);
    assert.deepEqual(sent, []);
    assert.equal(session.active, true);
    assert.equal(session.resources.has(uri), true);
    await session.close();
});

test("cancelling during initial authorization prevents a later resource read", async () => {
    const entered = Promise.withResolvers(),
        release = Promise.withResolvers();
    let changed,
        hold = false,
        reads = 0;
    const session = new ResourceSession({
        open: async update => {
            changed = update;
            return { change: async () => {}, close() {} };
        },
        snapshot: async () => {
            reads++;
            return {};
        },
        authorized: async () => {
            if (hold) {
                hold = false;
                entered.resolve();
                await release.promise;
            }
            return true;
        },
        send: async () => assert.fail("No cancelled notification"),
        disconnected() {},
    });
    const uri = "ladybird://tabs";
    await session.start();
    await session.subscribe(uri);
    hold = true;
    changed(uri);
    await entered.promise;
    await session.unsubscribe(uri);
    await session.subscribe(uri);
    release.resolve();
    await session.work.signal("barrier");
    assert.equal(reads, 2);
    await session.close();
});

test("a cancelled subscribe cannot acquire its native interest through a replacement connection", async () => {
    const entered = Promise.withResolvers(),
        release = Promise.withResolvers();
    let hold = true;
    const changes = [];
    const session = new ResourceSession({
        open: async () => ({ change: async (method, uri) => changes.push([method, uri]), close() {} }),
        snapshot: async () => ({}),
        authorized: async () => {
            if (hold) {
                hold = false;
                entered.resolve();
                await release.promise;
            }
            return true;
        },
        send: async () => {},
        disconnected() {},
    });
    const a = "ladybird://console/tab/1",
        b = "ladybird://console/tab/2";
    await session.start();
    const first = Promise.allSettled([session.subscribe(a)]);
    await entered.promise;
    await session.unsubscribe(a);
    await session.subscribe(b);
    release.resolve();
    assert.equal((await first)[0].status, "rejected");
    assert.equal(
        changes.some(([method, uri]) => method === "resources/subscribe" && uri === a),
        false
    );
    assert.equal(session.resources.has(b), true);
    await session.close();
});

for (const initial of [true, false])
    test(`EOF during ${initial ? "initial" : "duplicate"} reconciliation cannot confirm a disconnected subscription`, async () => {
        const entered = Promise.withResolvers(),
            release = Promise.withResolvers();
        let hold = initial;
        const session = new ResourceSession({
            open: async () => ({ change: async () => {}, close() {} }),
            snapshot: async () => {
                if (hold) {
                    hold = false;
                    entered.resolve();
                    await release.promise;
                }
                return {};
            },
            authorized: async () => true,
            send: async () => {},
            disconnected() {},
        });
        const uri = "ladybird://tabs";
        await session.start();
        if (!initial) {
            await session.subscribe(uri);
            hold = true;
        }
        const result = Promise.allSettled([session.subscribe(uri)]);
        await entered.promise;
        session.disconnect();
        release.resolve();
        assert.equal((await result)[0].status, "rejected");
        assert.equal(session.resources.has(uri), !initial);
        assert.equal(session.active, false);
        await session.close();
    });
