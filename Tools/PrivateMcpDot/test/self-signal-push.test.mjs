import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createCipheriv, createHash, createHmac, hkdfSync, webcrypto } from "node:crypto";

const sourcePath =
    process.env.SELF_SIGNAL_SOURCE ?? fileURLToPath(new URL("../whatsapp-self-signal.js", import.meta.url));
const source = await readFile(sourcePath, "utf8");
const sourceSha256 = createHash("sha256").update(source).digest("hex");
const SELF = "qa-self@c.us";
const NOW = 1_750_000_000_000;
const OBSERVER = Symbol.for("ladybird.whatsapp.self-signal-observer.v2");
const bytes = (label, length = 32) => createHash("sha256").update(label).digest().subarray(0, length);
const pub = label => Buffer.concat([Buffer.from([5]), bytes(label)]);
const sender = pub("synthetic sender identity");
const receiver = pub("synthetic receiver identity");
const ratchet = pub("synthetic remote ratchet");

function deriveChainKeys(initialKey, nextIndex, counter) {
    // Independent Node primitives, outside the VM/source under test. The test
    // does not call the observer's private derivation/encryption helpers.
    let chainKey = Buffer.from(initialKey);
    for (let index = nextIndex; index < counter; index++)
        chainKey = createHmac("sha256", chainKey)
            .update(Buffer.from([2]))
            .digest();
    const seed = createHmac("sha256", chainKey)
        .update(Buffer.from([1]))
        .digest();
    const material = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(32), Buffer.from("WhisperMessageKeys"), 80));
    return { cipher: material.subarray(0, 32), mac: material.subarray(32, 64), iv: material.subarray(64, 80) };
}

function savedKeys(counter) {
    return {
        cipher: bytes(`saved cipher ${counter}`),
        mac: bytes(`saved MAC ${counter}`),
        iv: bytes(`saved IV ${counter}`, 16),
    };
}

function vector({
    id = "synthetic-1",
    text = "Authenticated synthetic message",
    counter = 2,
    mode = "saved",
    tamperMac = false,
    modelBody = text,
} = {}) {
    const initialChain = bytes("synthetic receiving chain");
    const nextIndex = mode === "saved" ? counter + 1 : 3;
    const keys = mode === "saved" ? savedKeys(counter) : deriveChainKeys(initialChain, nextIndex, counter);
    // JSON deliberately stands in for WA protobuf ONLY. AES padding remains
    // Node's native PKCS#7 and the observer decrypts with real WebCrypto AES-CBC.
    const plaintext = Buffer.from(JSON.stringify({ conversation: text }));
    const cipher = createCipheriv("aes-256-cbc", keys.cipher, keys.iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    // Explicit synthetic parser framing: version | ratchet | u32BE counter |
    // AES ciphertext | 8-byte tag. This is NOT a WhatsApp protobuf wire encoder.
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    const unsigned = Buffer.concat([Buffer.from([0x33]), ratchet, count, ciphertext]);
    const tag = createHmac("sha256", keys.mac)
        .update(Buffer.concat([sender, receiver, unsigned]))
        .digest()
        .subarray(0, 8);
    const wire = Buffer.concat([unsigned, tag]);
    if (tamperMac) wire[wire.length - 1] ^= 0x80;
    const state = {
        sessionVersion: 3,
        remote: { pubKey: Uint8Array.from(sender.subarray(1)) },
        local: { pubKey: Uint8Array.from(receiver.subarray(1)) },
        recvChains: [
            {
                ratchetPubKey: Uint8Array.from(ratchet),
                nextMsgIndex: nextIndex,
                chainKey: Uint8Array.from(initialChain),
                unusedMsgKeys:
                    mode === "saved"
                        ? [
                              {
                                  index: counter,
                                  cipherKey: Uint8Array.from(keys.cipher),
                                  macKey: Uint8Array.from(keys.mac),
                                  iv: Uint8Array.from(keys.iv),
                              },
                          ]
                        : [],
            },
        ],
        prevSessions: [],
    };
    const record = { session: state, sentinel: "original storage record" };
    const message = {
        id: { id, fromMe: true, remote: SELF, _serialized: `true_${SELF}_${id}` },
        type: "chat",
        t: NOW / 1000,
        body: modelBody,
        isNewMsg: true,
    };
    return {
        record,
        wire: Uint8Array.from(wire),
        text,
        message,
        keys,
        before: structuredClone(record),
        beforeWire: Uint8Array.from(wire),
    };
}

function cryptoActivity({ paused = false } = {}) {
    let release;
    const gate = paused
        ? new Promise(resolve => {
              release = resolve;
          })
        : Promise.resolve();
    const pending = new Set();
    const idleWaiters = [];
    let scheduled = false;
    let started = 0;
    function scheduleIdleBoundary() {
        if (scheduled || !idleWaiters.length) return;
        scheduled = true;
        // One turn scheduled by actual crypto activity, not an idle scan loop.
        // Promise continuations drain before this boundary, so importKey->sign
        // cannot look quiescent merely because one operation just completed.
        setImmediate(() => {
            scheduled = false;
            if (pending.size) return; // Completion of pending work wakes us.
            for (const resolve of idleWaiters.splice(0)) resolve();
        });
    }
    const subtle = Object.fromEntries(
        ["importKey", "sign", "deriveBits", "decrypt"].map(name => [
            name,
            (...args) => {
                started++;
                const operation = gate.then(() => webcrypto.subtle[name](...args));
                pending.add(operation);
                operation.then(
                    () => {
                        pending.delete(operation);
                        scheduleIdleBoundary();
                    },
                    () => {
                        pending.delete(operation);
                        scheduleIdleBoundary();
                    }
                );
                return operation;
            },
        ])
    );
    return {
        subtle,
        release: () => release?.(),
        get started() {
            return started;
        },
        idle: () =>
            new Promise(resolve => {
                idleWaiters.push(resolve);
                scheduleIdleBoundary();
            }),
    };
}

function harness({ pausedCrypto = false } = {}) {
    const handlers = new Map();
    const calls = { enc: 0, decrypt: 0, load: 0, protobuf: 0, parse: 0, notifierArguments: [] };
    const notifications = [];
    const activity = cryptoActivity({ paused: pausedCrypto });
    let current;
    const Msg = {
        on(name, callback) {
            if (!handlers.has(name)) handlers.set(name, new Set());
            handlers.get(name).add(callback);
        },
        off(name, callback) {
            handlers.get(name)?.delete(callback);
        },
        emit(name, value) {
            for (const callback of handlers.get(name) ?? []) callback(value);
        },
    };
    const callbacks = {
        async loadSession(...args) {
            calls.load++;
            assert.equal(this, callbacks, "original callback receiver must be preserved");
            assert.deepEqual(args, ["synthetic session address"]);
            return current.record;
        },
    };
    const cipherModule = {
        async decryptContent(actualCallbacks, registration, remote, envelope) {
            calls.decrypt++;
            assert.equal(this, cipherModule);
            assert.equal(registration, 7);
            assert.equal(remote, SELF);
            assert.equal(envelope.ciphertext, current.wire);
            const record = await actualCallbacks.loadSession("synthetic session address");
            assert.equal(record, current.record, "observer must return the original session to normal receive");
            Msg.emit("add", current.message);
            return "normal receive result";
        },
    };
    const encModule = {
        decryptEnc(event, sentinel) {
            calls.enc++;
            assert.equal(this, encModule);
            assert.equal(sentinel, "normal caller argument");
            return cipherModule.decryptContent(callbacks, 7, SELF, event.enc);
        },
    };
    const originals = { enc: encModule.decryptEnc, decrypt: cipherModule.decryptContent };
    const modules = {
        WAWebCollections: { Msg },
        WAWebUserPrefsMeUser: { getMaybeMePnUser: () => SELF },
        WAWebMsgProcessingDecryptEnc: encModule,
        WACryptoLibrary: cipherModule,
        WASignalCipher: {
            deserializeMsg(input) {
                calls.parse++;
                const wire = Buffer.from(input);
                if (wire.length < 62) return { success: false };
                return {
                    success: true,
                    value: {
                        versionContentMac: Uint8Array.from(wire),
                        ratchetPubKey: Uint8Array.from(wire.subarray(1, 34)),
                        counter: wire.readUInt32BE(34),
                        ciphertext: Uint8Array.from(wire.subarray(38, -8)),
                    },
                };
            },
            deserializePkMsg() {
                throw new Error("Pre-key parsing is outside this fixture");
            },
        },
        decodeProtobuf: {
            decodeProtobuf(spec, input) {
                calls.protobuf++;
                assert.equal(spec, modules["WAWebProtobufsE2E.pb"].MessageSpec);
                return JSON.parse(Buffer.from(input).toString("utf8"));
            },
        },
        "WAWebProtobufsE2E.pb": { MessageSpec: Object.freeze({ synthetic: true }) },
    };
    class FixedDate extends Date {
        static now() {
            return NOW;
        }
    }
    const noTimer = () => {
        throw new Error("Observer must not install polling or scanning timers");
    };
    const context = vm.createContext({
        crypto: { subtle: activity.subtle },
        TextEncoder,
        TextDecoder,
        Uint8Array,
        ArrayBuffer,
        Date: FixedDate,
        location: { origin: "https://web.whatsapp.com" },
        setTimeout: noTimer,
        setInterval: noTimer,
        requestAnimationFrame: noTimer,
        require(name) {
            assert.ok(Object.hasOwn(modules, name), `Unexpected module ${name}`);
            return modules[name];
        },
    });
    context.window = context;
    vm.runInContext(source + "\nglobalThis.installForTest = installSelfSignalObserver;", context, {
        filename: sourcePath,
    });
    const notifier = (...args) => {
        calls.notifierArguments.push(args);
        notifications.push(JSON.parse(JSON.stringify(context[OBSERVER].read())));
    };
    assert.equal(context.installForTest(notifier), true);
    const observer = context[OBSERVER];
    return {
        observer,
        notifications,
        calls,
        Msg,
        encModule,
        cipherModule,
        originals,
        activity,
        install: callback => context.installForTest(callback),
        async receive(value, { from = SELF, chat = SELF } = {}) {
            current = value;
            return encModule.decryptEnc(
                {
                    from,
                    enc: { type: "msg", ciphertext: value.wire },
                    parsedMsgPayload: { msgInfo: { externalId: value.message.id.id, chat } },
                },
                "normal caller argument"
            );
        },
        listenerCount: name => handlers.get(name)?.size ?? 0,
    };
}

function assertUnchanged(value) {
    assert.deepEqual(value.record, value.before, "session chains/saved keys must remain byte-for-byte unchanged");
    assert.deepEqual(value.wire, value.beforeWire, "the normal receiver must retain its original ciphertext");
}

function assertPublicPayload(payload, value, { truncated = false } = {}) {
    assert.deepEqual(
        Object.keys(payload).sort(),
        ["id", "legacyId", "timestamp", "verified", "text", "truncated"].sort()
    );
    assert.deepEqual(payload, {
        id: value.message.id.id,
        legacyId: value.message.id._serialized,
        timestamp: NOW / 1000,
        verified: "signal_v3",
        text: value.text.slice(0, 65536),
        truncated,
    });
    const json = JSON.stringify(payload);
    for (const key of Object.values(value.keys)) {
        assert.ok(!json.includes(Buffer.from(key).toString("hex")));
        assert.ok(!json.includes(Buffer.from(key).toString("base64")));
    }
    assert.doesNotMatch(json, /cipherKey|macKey|chainKey|recvChains|unusedMsgKeys|privateKey/);
}

test(
    "saved Signal v3 keys authenticate real ciphertext before model text causes a push",
    { timeout: 5000 },
    async () => {
        const h = harness({ pausedCrypto: true });
        const value = vector();
        assert.equal(await h.receive(value), "normal receive result");
        assert.equal(h.calls.load, 1);
        assert.equal(h.notifications.length, 0, "plain model body alone is not authentication");
        assert.equal(h.observer.read().length, 0);
        h.activity.release();
        await h.activity.idle();
        assert.equal(h.notifications.length, 1);
        assert.equal(h.calls.protobuf, 1);
        assertPublicPayload(h.notifications[0][0], value);
        assert.equal(h.calls.notifierArguments[0].length, 0, "push is an invalidation, not a key-bearing event");
        assertUnchanged(value);
        h.observer.stop();
    }
);

test(
    "receiving-chain derivation and skipped counters use independent HMAC/HKDF/AES vector",
    { timeout: 5000 },
    async () => {
        const h = harness();
        const value = vector({ mode: "chain", counter: 6, id: "chain-6", text: "Independent receiving-chain vector" });
        await h.receive(value);
        await h.activity.idle();
        assert.equal(h.notifications.length, 1);
        assertPublicPayload(h.notifications[0][0], value);
        assertUnchanged(value);
        h.observer.stop();
    }
);

test(
    "a bad Signal MAC publishes nothing even when model body contains the expected text",
    { timeout: 5000 },
    async () => {
        const h = harness();
        const value = vector({ tamperMac: true, id: "bad-mac" });
        assert.equal(await h.receive(value), "normal receive result");
        await h.activity.idle();
        assert.equal(h.notifications.length, 0);
        assert.equal(h.observer.read().length, 0);
        assert.equal(h.observer.status().failures, 1);
        assert.equal(h.calls.protobuf, 0, "unauthenticated bytes must never reach the protobuf decoder");
        assertUnchanged(value);
        h.observer.stop();
    }
);

test("authenticated plaintext must match the observed model body before publication", { timeout: 5000 }, async () => {
    const h = harness();
    const value = vector({ id: "body-mismatch", modelBody: "model text without matching proof" });
    await h.receive(value);
    await h.activity.idle();
    assert.equal(h.notifications.length, 0);
    assert.equal(h.observer.read().length, 0);
    value.message.body = value.text;
    h.Msg.emit("change:type", value.message);
    assert.equal(h.notifications.length, 1);
    assertPublicPayload(h.notifications[0][0], value);
    assertUnchanged(value);
    h.observer.stop();
});

test(
    "other-chat envelopes and model-only additions cannot create authenticated pushes",
    { timeout: 5000 },
    async () => {
        const h = harness();
        const value = vector({ id: "excluded" });
        h.Msg.emit("add", value.message);
        await h.receive(value, { chat: "qa-other@c.us" });
        await h.activity.idle();
        assert.equal(h.activity.started, 0);
        assert.equal(h.notifications.length, 0);
        assert.equal(h.observer.read().length, 0);
        assertUnchanged(value);
        h.observer.stop();
    }
);

test(
    "stop restores original hooks/listeners and cancels publication by in-flight crypto",
    { timeout: 5000 },
    async () => {
        const h = harness({ pausedCrypto: true });
        const value = vector({ id: "stop-inflight" });
        await h.receive(value);
        assert.notEqual(h.encModule.decryptEnc, h.originals.enc);
        assert.notEqual(h.cipherModule.decryptContent, h.originals.decrypt);
        assert.equal(h.listenerCount("add"), 1);
        assert.equal(h.listenerCount("change:type"), 1);
        h.observer.stop();
        assert.equal(h.encModule.decryptEnc, h.originals.enc);
        assert.equal(h.cipherModule.decryptContent, h.originals.decrypt);
        assert.equal(h.listenerCount("add"), 0);
        assert.equal(h.listenerCount("change:type"), 0);
        h.activity.release();
        await h.activity.idle();
        assert.equal(h.observer.status().active, false);
        assert.equal(h.notifications.length, 0);
        assert.equal(h.observer.read().length, 0);
        assertUnchanged(value);
        assert.equal(await h.receive(value), "normal receive result");
        assert.equal(h.notifications.length, 0);
        h.observer.stop();
    }
);

test(
    "notifier replacement reuses hooks and bounded read/ACK re-emits remaining ready work",
    { timeout: 5000 },
    async () => {
        const h = harness();
        const installedEnc = h.encModule.decryptEnc;
        const installedDecrypt = h.cipherModule.decryptContent;
        let replacementSignals = 0;
        assert.equal(
            h.install(() => replacementSignals++),
            true
        );
        assert.equal(h.encModule.decryptEnc, installedEnc);
        assert.equal(h.cipherModule.decryptContent, installedDecrypt);
        const values = [
            vector({ id: "batch-1", counter: 1, text: "x".repeat(65540) }),
            vector({ id: "batch-2", counter: 2 }),
            vector({ id: "batch-3", counter: 3 }),
        ];
        for (const value of values) {
            await h.receive(value);
            await h.activity.idle();
            assertUnchanged(value);
        }
        assert.equal(replacementSignals, 3);
        assert.equal(h.notifications.length, 0);
        const batch = JSON.parse(JSON.stringify(h.observer.read()));
        assert.equal(batch.length, 2);
        assertPublicPayload(batch[0], values[0], { truncated: true });
        assertPublicPayload(batch[1], values[1]);
        h.observer.acknowledge(batch.map(value => value.id));
        assert.equal(replacementSignals, 4, "ACK wakes the consumer when another bounded batch remains");
        const remaining = JSON.parse(JSON.stringify(h.observer.read()));
        assert.equal(remaining.length, 1);
        assertPublicPayload(remaining[0], values[2]);
        h.observer.acknowledge([remaining[0].id]);
        assert.equal(h.observer.read().length, 0);
        assert.equal(replacementSignals, 4);
        await h.receive(values[0]);
        await h.activity.idle();
        assert.equal(h.observer.read().length, 0, "acknowledged identity does not republish");
        assert.equal(replacementSignals, 4);
        h.observer.stop();
    }
);

test("evidence identifies the exact real source, with no copied crypto implementation under test", () => {
    assert.match(sourceSha256, /^[a-f0-9]{64}$/);
    assert.match(source, /function installSelfSignalObserver/);
    assert.ok(!source.includes("setInterval("));
    // Print metadata only, never state records or cryptographic key bytes.
    console.log(`self-signal-push source sha256=${sourceSha256}`);
});
