function installSelfSignalObserver(notify = () => {}) {
    if (location.origin !== "https://web.whatsapp.com" || !globalThis.crypto?.subtle) return false;
    const key = Symbol.for("ladybird.whatsapp.self-signal-observer.v2");
    const previous = globalThis[key];
    if (previous?.status().active && previous.setNotifier) {
        previous.setNotifier(notify);
        return true;
    }
    previous?.stop();

    const { Msg } = window.require("WAWebCollections");
    const prefs = window.require("WAWebUserPrefsMeUser");
    const encModule = window.require("WAWebMsgProcessingDecryptEnc");
    const cipherModule = window.require("WACryptoLibrary");
    const parser = window.require("WASignalCipher");
    const { decodeProtobuf } = window.require("decodeProtobuf");
    const { MessageSpec } = window.require("WAWebProtobufsE2E.pb");
    const originalEnc = encModule.decryptEnc;
    const originalDecrypt = cipherModule.decryptContent;
    const normalize = value => value.replace(/:\d+(?=@)/, "").replace(/@s\.whatsapp\.net$/, "@c.us");
    const jid = value => {
        if (typeof value === "string") return normalize(value);
        if (typeof value?.user === "string" && typeof value?.server === "string") {
            return normalize(value.user + "@" + value.server);
        }
        return null;
    };
    const own = new Set(
        [
            prefs.getMaybeMePnUser?.(),
            prefs.getMaybeMeLidUser?.(),
            prefs.getMaybeMeDevicePn?.(),
            prefs.getMaybeMeDeviceLid?.(),
        ]
            .map(jid)
            .filter(Boolean)
    );
    if (
        !own.size ||
        typeof Msg?.on !== "function" ||
        typeof Msg?.off !== "function" ||
        typeof originalEnc !== "function" ||
        typeof originalDecrypt !== "function" ||
        !Object.getOwnPropertyDescriptor(encModule, "decryptEnc")?.writable ||
        !Object.getOwnPropertyDescriptor(cipherModule, "decryptContent")?.writable
    )
        return false;

    const floor = Math.floor(Date.now() / 1000);
    const inflight = new WeakMap();
    const observed = new Map();
    const authenticated = new Map();
    const ready = new Map();
    const completed = new Set();
    const encoder = new TextEncoder();
    const getInfo = encoder.encode("WhisperMessageKeys");
    const ratchetInfo = encoder.encode("WhisperRatchet");
    const pkcs8 = Uint8Array.of(48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32);
    let failures = 0;
    let active = true;

    function keep(map, id, value, limit) {
        if (map.size >= limit && !map.has(id)) map.delete(map.keys().next().value);
        map.set(id, value);
    }

    function copy(value) {
        if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
        if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
        return null;
    }

    function publicKey(bytes) {
        if (bytes?.length === 32) return Uint8Array.of(5, ...bytes);
        return bytes?.length === 33 && bytes[0] === 5 ? bytes : null;
    }

    function equal(a, b) {
        if (!a || !b || a.length !== b.length) return false;
        let difference = 0;
        for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
        return difference === 0;
    }

    function snapshot(record, packet) {
        const current = record?.recvChains ? record : record?.session;
        if (!current?.recvChains) return [];
        const previous = Array.isArray(current.prevSessions) ? current.prevSessions.slice(0, 4) : [];
        return [current, ...previous].flatMap(state => {
            const sender = publicKey(copy(state.remote?.pubKey));
            const receiver = publicKey(copy(state.local?.pubKey));
            if (!sender || !receiver || state.sessionVersion > 3) return [];
            if (packet.baseKey && !equal(packet.baseKey, publicKey(copy(state.aliceBaseKey)))) return [];
            const chain = state.recvChains?.find(item => equal(publicKey(copy(item.ratchetPubKey)), packet.ratchet));
            if (chain) {
                const skipped = chain.unusedMsgKeys?.find(item => item.index === packet.counter);
                let saved;
                if (skipped) {
                    saved = { cipher: copy(skipped.cipherKey), mac: copy(skipped.macKey), iv: copy(skipped.iv) };
                }
                return [{ sender, receiver, next: chain.nextMsgIndex, chainKey: copy(chain.chainKey), saved }];
            }
            return [
                {
                    sender,
                    receiver,
                    next: 0,
                    rootKey: copy(state.rootKey),
                    localRatchet: copy(state.sendChain?.ratchetKey?.privateKey),
                },
            ];
        });
    }

    function clear(states) {
        for (const state of states) {
            for (const bytes of [
                state.chainKey,
                state.rootKey,
                state.localRatchet,
                state.saved?.cipher,
                state.saved?.mac,
                state.saved?.iv,
            ])
                bytes?.fill(0);
        }
    }

    async function mac(keyBytes, data) {
        const handle = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, [
            "sign",
        ]);
        return new Uint8Array(await crypto.subtle.sign("HMAC", handle, data));
    }

    async function derive(keyBytes, salt, info, length) {
        const key = await crypto.subtle.importKey("raw", keyBytes, "HKDF", false, ["deriveBits"]);
        return new Uint8Array(
            await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8)
        );
    }

    async function ratchet(state, remote) {
        if (state.localRatchet?.length !== 32 || state.rootKey?.length !== 32) return null;
        const encoded = new Uint8Array(pkcs8.length + 32);
        encoded.set(pkcs8);
        encoded.set(state.localRatchet, pkcs8.length);
        try {
            const privateKey = await crypto.subtle.importKey("pkcs8", encoded, "X25519", false, ["deriveBits"]);
            const publicKey = await crypto.subtle.importKey("raw", remote.subarray(1), "X25519", false, []);
            const agreement = new Uint8Array(
                await crypto.subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey, 256)
            );
            try {
                const expanded = await derive(agreement, state.rootKey, ratchetInfo, 64);
                const chainKey = expanded.slice(32);
                expanded.fill(0);
                return chainKey;
            } finally {
                agreement.fill(0);
            }
        } finally {
            encoded.fill(0);
        }
    }

    // Signal v3 receive steps from libsignal-node's SessionCipher. WhatsApp keeps
    // ownership of the session and advances its state on the normal receive path.
    async function decryptPacket(packet, state) {
        let key = state.chainKey;
        let seed;
        let derived;
        try {
            let keys = state.saved;
            if (!keys) {
                if (
                    !Number.isSafeInteger(state.next) ||
                    state.next < 0 ||
                    packet.counter < state.next ||
                    packet.counter - state.next > 2000
                )
                    return null;
                key ??= await ratchet(state, packet.ratchet);
                if (key?.length !== 32) return null;
                for (let i = state.next; i < packet.counter; i++) {
                    const next = await mac(key, Uint8Array.of(2));
                    if (key !== state.chainKey) key.fill(0);
                    key = next;
                }
                seed = await mac(key, Uint8Array.of(1));
                derived = await derive(seed, new Uint8Array(32), getInfo, 80);
                keys = { cipher: derived.subarray(0, 32), mac: derived.subarray(32, 64), iv: derived.subarray(64, 80) };
            }
            if (keys.cipher?.length !== 32 || keys.mac?.length !== 32 || keys.iv?.length !== 16) return null;
            const authenticated = new Uint8Array(66 + packet.wire.length - 8);
            authenticated.set(state.sender);
            authenticated.set(state.receiver, 33);
            authenticated[66] = 0x33;
            authenticated.set(packet.wire.subarray(1, -8), 67);
            const tag = await mac(keys.mac, authenticated);
            if (!equal(tag.subarray(0, 8), packet.wire.subarray(-8))) return null;
            const aes = await crypto.subtle.importKey("raw", keys.cipher, "AES-CBC", false, ["decrypt"]);
            return new Uint8Array(
                await crypto.subtle.decrypt({ name: "AES-CBC", iv: keys.iv }, aes, packet.ciphertext)
            );
        } finally {
            if (key !== state.chainKey) key?.fill(0);
            seed?.fill(0);
            derived?.fill(0);
        }
    }

    function openPacket(envelope) {
        const { ciphertext, type } = envelope;
        if (ciphertext[0] !== 0x33 || (type !== "msg" && type !== "pkmsg")) return null;
        const parsed = type === "msg" ? parser.deserializeMsg(ciphertext) : parser.deserializePkMsg(ciphertext);
        if (!parsed?.success) return null;
        const value = parsed.value;
        const wire = copy(value.versionContentMac);
        const ratchet = publicKey(copy(value.ratchetPubKey));
        const body = copy(value.ciphertext);
        if (
            wire?.[0] !== 0x33 ||
            wire.length <= 9 ||
            !ratchet ||
            !body?.length ||
            !Number.isSafeInteger(value.counter) ||
            value.counter < 0
        )
            return null;
        const baseKey = publicKey(copy(value.sessionBaseKey));
        if (type === "pkmsg" && !baseKey) return null;
        return { wire, ratchet, ciphertext: body, counter: value.counter, baseKey };
    }

    function messageText(plain) {
        const padding = plain.at(-1);
        const padded =
            padding >= 1 &&
            padding <= 16 &&
            padding < plain.length &&
            plain.subarray(-padding).every(byte => byte === padding);
        let message = decodeProtobuf(MessageSpec, padded ? plain.subarray(0, -padding) : plain);
        for (let i = 0; message?.deviceSentMessage && i < 3; i++) {
            const wrapper = message.deviceSentMessage;
            if (wrapper.destinationJid && !own.has(jid(wrapper.destinationJid))) return null;
            message = wrapper.message;
        }
        const text = message?.conversation ?? message?.extendedTextMessage?.text;
        return typeof text === "string" && text.trim() ? text : null;
    }

    function match(id) {
        const observedId = observed.has(id)
            ? id
            : Array.from(observed).find(([, record]) => record.legacyId === id)?.[0];
        const record = observed.get(observedId);
        const proof = authenticated.get(id);
        if (!record || !proof || record.message.body !== proof || completed.has(record.id)) return;
        if (ready.size >= 128) {
            failures++;
            return;
        }
        ready.set(record.id, {
            id: record.id,
            legacyId: record.legacyId,
            timestamp: record.message.t,
            verified: "signal_v3",
            text: proof,
        });
        notify();
        observed.delete(observedId);
        authenticated.delete(id);
    }

    function collect(message) {
        if (
            !active ||
            message?.id?.fromMe !== true ||
            !own.has(jid(message.id.remote)) ||
            message.type !== "chat" ||
            !Number.isSafeInteger(message.t) ||
            message.t < floor
        )
            return;
        const id = message.id.id;
        const legacyId = typeof message.id._serialized === "string" ? message.id._serialized : null;
        if (
            typeof id !== "string" ||
            completed.has(id) ||
            ready.has(id) ||
            (!message.isNewMsg && !authenticated.has(id) && !authenticated.has(legacyId))
        )
            return;
        keep(observed, id, { id, legacyId, message }, 128);
        match(id);
        if (authenticated.has(legacyId)) match(legacyId);
    }

    async function authenticate(externalId, packet, states) {
        try {
            for (const state of states) {
                const plain = await decryptPacket(packet, state);
                if (!plain) continue;
                try {
                    const text = messageText(plain);
                    if (active && text !== null) {
                        keep(authenticated, externalId, text, 128);
                        match(externalId);
                    }
                } finally {
                    plain.fill(0);
                }
                return;
            }
            failures++;
        } catch {
            failures++;
        } finally {
            clear(states);
            packet.wire.fill(0);
        }
    }

    function capture(event, ...rest) {
        const info = event?.parsedMsgPayload?.msgInfo;
        const bytes = event?.enc?.ciphertext;
        if (
            active &&
            typeof info?.externalId === "string" &&
            own.has(jid(info.chat)) &&
            own.has(jid(event.from)) &&
            (ArrayBuffer.isView(bytes) || bytes instanceof ArrayBuffer) &&
            bytes.byteLength > 9 &&
            bytes.byteLength <= 256 * 1024
        ) {
            const pending = { id: info.externalId };
            inflight.set(bytes, pending);
            try {
                return Promise.resolve(originalEnc.call(this, event, ...rest)).finally(() => {
                    if (inflight.get(bytes) === pending) inflight.delete(bytes);
                });
            } catch (error) {
                inflight.delete(bytes);
                throw error;
            }
        }
        return originalEnc.call(this, event, ...rest);
    }

    function decrypt(callbacks, registration, remote, envelope, ...rest) {
        const pending = inflight.get(envelope?.ciphertext);
        if (!pending || typeof callbacks?.loadSession !== "function") {
            return originalDecrypt.call(this, callbacks, registration, remote, envelope, ...rest);
        }
        inflight.delete(envelope.ciphertext);
        let read = false;
        const copyCallbacks = {
            ...callbacks,
            loadSession(...args) {
                return Promise.resolve(callbacks.loadSession.apply(callbacks, args)).then(record => {
                    if (read || !active) return record;
                    read = true;
                    try {
                        const packet = openPacket({ ...envelope, ciphertext: copy(envelope.ciphertext) });
                        if (packet) void authenticate(pending.id, packet, snapshot(record, packet));
                        else failures++;
                    } catch {
                        failures++;
                    }
                    return record;
                });
            },
        };
        return originalDecrypt.call(this, copyCallbacks, registration, remote, envelope, ...rest);
    }

    function stop() {
        if (!active) return;
        active = false;
        if (encModule.decryptEnc === capture) encModule.decryptEnc = originalEnc;
        if (cipherModule.decryptContent === decrypt) cipherModule.decryptContent = originalDecrypt;
        Msg.off("add", collect);
        Msg.off("change:type", collect);
        observed.clear();
        authenticated.clear();
        ready.clear();
        completed.clear();
    }

    const observer = Object.freeze({
        setNotifier(callback) {
            notify = callback;
        },
        status: () => ({
            active: active && encModule.decryptEnc === capture && cipherModule.decryptContent === decrypt,
            failures,
            pending: ready.size,
        }),
        read: () =>
            Array.from(ready.values())
                .slice(0, 2)
                .map(message => ({
                    ...message,
                    text: message.text.slice(0, 65536),
                    truncated: message.text.length > 65536,
                })),
        acknowledge(ids) {
            for (const id of ids) {
                if (!ready.delete(id)) continue;
                if (completed.size >= 512) completed.delete(completed.values().next().value);
                completed.add(id);
            }
            for (const [id, record] of observed) {
                match(id);
                if (authenticated.has(record.legacyId)) match(record.legacyId);
            }
            if (ready.size) notify();
        },
        stop,
    });
    try {
        Msg.on("add", collect);
        Msg.on("change:type", collect);
        encModule.decryptEnc = capture;
        cipherModule.decryptContent = decrypt;
        Object.defineProperty(globalThis, key, { value: observer, configurable: true });
    } catch {
        stop();
        return false;
    }
    globalThis[Symbol.for("ladybird.whatsapp.self-chat.observer.v1")]?.stop();
    globalThis[Symbol.for("ladybird.whatsapp.self-signal-observer.v1")]?.stop();
    return true;
}
