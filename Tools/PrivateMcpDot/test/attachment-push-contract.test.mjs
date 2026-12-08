import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { createAttachmentForwarding } from "../dot-attachment-forwarding.mjs";
import { readPublishedAttachmentManifest } from "../published-attachment-access.mjs";

const observerSource = await readFile(new URL("../whatsapp-attachment-events.js", import.meta.url), "utf8");
const hash = bytes => createHash("sha256").update(bytes).digest();
const secret = "synthetic-url-key",
    owner = "fixture-owner",
    topic = "fixture-topic";
const channelId = "a".repeat(64),
    generation = "b".repeat(32);
const chatId = digit => "chat_" + digit.repeat(36);

function page() {
    const Msg = new EventEmitter();
    const models = new Map();
    let snapshots = 0,
        notices = 0;
    Msg.get = id => models.get(id);
    Msg.getModelsArray = () => {
        snapshots++;
        return [...models.values()];
    };
    class FileReader {
        readAsDataURL(blob) {
            blob.arrayBuffer().then(
                bytes => {
                    this.result = "data:;base64," + Buffer.from(bytes).toString("base64");
                    this.onload();
                },
                error => {
                    this.error = error;
                    this.onerror();
                }
            );
        }
    }
    const context = createContext({
        Blob,
        FileReader,
        Buffer,
        console: {
            debug() {
                notices++;
            },
        },
        location: { origin: "https://web.whatsapp.com" },
        window: {
            require(name) {
                if (name === "WAWebCollections") return { Msg };
                if (name === "WAWebUserPrefsMeUser") return { getMaybeMePnUser: () => "42@lid" };
                throw new Error("No extra site modules in the fixture");
            },
        },
    });
    const own = new Set(["42@lid"]);
    context.Msg = Msg;
    context.own = own;
    const observer = runInContext(
        "(" + observerSource + ")(Msg,own,()=>console.debug('ladybird-page-event-ready'))",
        context
    );
    return {
        Msg,
        models,
        context,
        observer,
        get snapshots() {
            return snapshots;
        },
        get notices() {
            return notices;
        },
        async tool(name, args) {
            assert.equal(name, "eval_js");
            return runInContext("(async()=>{" + args.script + "})()", context);
        },
    };
}

function message(id, kind, mime, bytes, remote = "42@lid", extra = {}) {
    const blob = new Blob([bytes], { type: mime });
    return {
        id: { _serialized: id, remote, fromMe: false },
        t: Math.floor(Date.now() / 1000),
        type: kind,
        mimetype: mime,
        filename: id + ".fixture",
        size: bytes.length,
        filehash: hash(bytes).toString("base64"),
        mediaData: { mediaBlob: blob },
        async downloadMedia() {},
        ...extra,
    };
}

test("Msg.on signals push; update takes one snapshot only on selection change; read never scans or replays own files", () => {
    const p = page(),
        now = Date.now() - 5000;
    const ownWatch = { id: chatId("1"), remote: "42@lid", isSelf: true, since: now };
    p.models.set("old", message("old", "image", "image/png", Buffer.from("image")));
    p.observer.update([], now, 0);
    assert.equal(p.observer.read().length, 0, "Own files require an explicitly selected watch");
    const before = p.snapshots;
    p.observer.update([ownWatch], now, 0);
    assert.equal(p.snapshots, before + 1);
    assert.equal(p.observer.read()[0].watchId, ownWatch.id, "The own chat also has a canonical chat ID");
    for (let i = 0; i < 3; i++) {
        p.observer.update([ownWatch], now, 0);
        p.observer.read();
    }
    assert.equal(p.snapshots, before + 1);
    const fresh = message("new", "video", "video/mp4", Buffer.from("video"));
    p.models.set("new", fresh);
    p.Msg.emit("add", fresh);
    assert.ok(p.notices > 0);
    assert.equal(p.observer.read().length, 2);
    assert.equal(p.snapshots, before + 1);
    assert.equal(p.observer.scan, undefined);
    assert.equal(p.observer.replayOwn, undefined);
    p.observer.stop();
    const notifications = p.notices;
    p.Msg.emit("add", message("after-stop", "image", "image/png", Buffer.from("image")));
    assert.equal(p.notices, notifications);
});

test("the PDF cutover, ephemeral/view-once exclusions and selected incoming chat scope survive push conversion", () => {
    const p = page(),
        now = Date.now() - 5000;
    const watch = { id: chatId("1"), remote: "42@lid", isSelf: true, since: now };
    const other = { id: chatId("2"), remote: "43@lid", since: now };
    p.observer.update([watch, other], now, Math.floor(now / 1000));
    const emit = msg => {
        p.models.set(msg.id._serialized, msg);
        p.Msg.emit("add", msg);
    };
    emit(message("own-pdf", "document", "application/pdf", Buffer.from("%PDF-fixture")));
    emit(message("view-once", "image", "image/png", Buffer.from("png"), "42@lid", { isViewOnce: true }));
    emit(message("ephemeral", "audio", "audio/ogg", Buffer.from("ogg"), "42@lid", { ephemeralDuration: 60 }));
    emit(message("unselected", "image", "image/png", Buffer.from("png"), "44@lid"));
    emit(message("selected", "image", "image/png", Buffer.from("png"), "43@lid"));
    emit(
        message("sent-other", "image", "image/png", Buffer.from("png"), "43@lid", {
            id: { _serialized: "sent-other", remote: "43@lid", fromMe: true },
            ack: 1,
        })
    );
    assert.deepEqual(
        Array.from(p.observer.read(), item => item.messageId),
        ["selected"]
    );
});

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "lb-attachment-contract-"));
    const db = new DatabaseSync(":memory:");
    const permission = { mode: "read_only", events: true, documents: true, events_since: 0 };
    const durable = new Map(),
        heads = [],
        views = [],
        reports = [];
    const jpeg = Buffer.from([255, 216, 255, 224, 0, 1, 255, 217]);
    const pipe = process.platform === "win32" ? "\\\\.\\pipe\\lb-preview-" + randomUUID() : join(root, "preview.sock");
    const previewServer = createSocketServer(socket => {
        let input = Buffer.alloc(0);
        socket.on("data", block => {
            input = Buffer.concat([input, block]);
            if (input.length < 8 || input.length !== 8 + input.readUInt32BE(4)) return;
            assert.equal(input.subarray(0, 4).toString(), "VPIC");
            views.push(input.subarray(8));
            const body = Buffer.from(
                JSON.stringify({
                    result: {
                        mode: "preview",
                        sha256: hash(input.subarray(8)).toString("hex"),
                        preview: jpeg.toString("base64"),
                        preview_pages: 1,
                    },
                })
            );
            const header = Buffer.alloc(4);
            header.writeUInt32BE(body.length);
            socket.end(Buffer.concat([header, body]));
        });
    });
    await new Promise(resolve => previewServer.listen(pipe, resolve));
    const http = createHttpServer(async (req, res) => {
        const url = new URL(req.url, "https://fixture.customer.example");
        const [, , , id, filename] = url.pathname.split("/");
        // Independent rendering of the existing Nginx secure_link_md5 contract;
        // do not call the producer's URL builder to calculate its own oracle.
        const expires = url.searchParams.get("expires"),
            grant = url.searchParams.get("grant");
        const signature = createHash("md5")
            .update(expires + url.pathname + " " + grant + " " + secret)
            .digest("base64url");
        const expected =
            "https://fixture.customer.example" +
            url.pathname +
            "?sig=" +
            signature +
            "&expires=" +
            expires +
            "&grant=" +
            grant;
        assert.equal(url.href, expected, "The original Nginx secure-link contract is preserved");
        const manifest = await readPublishedAttachmentManifest(owner, id, filename, root);
        assert.ok(manifest, "Manifest must already exist and validate before the first HEAD");
        assert.equal(manifest.generation, generation);
        assert.ok(permission.events && (permission.documents || permission.mode === "full"));
        const file = manifest.files.find(file => file.name === filename);
        assert.equal(hash(await readFile(join(root, id, filename))).toString("hex"), file.sha256);
        heads.push({ id, filename, manifest });
        res.setHeader("Content-Length", file.bytes);
        res.end();
    });
    await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        http.closeAllConnections();
        await new Promise(resolve => http.close(resolve));
        await new Promise(resolve => previewServer.close(resolve));
        db.close();
        await rm(root, { recursive: true, force: true });
    });
    const closers = [];
    t.after(() => {
        for (const item of closers) item.close?.();
    });
    function producer(profile = "qa", overrides = {}) {
        const p = page();
        const watch = {
            id: profile === "qa" ? chatId("1") : chatId("2"),
            remote: "42@lid",
            name: "Synthetic self",
            isSelf: true,
            since: Date.now() - 5000,
        };
        let selected = true;
        const directory = {
            watches: () => (selected ? [watch] : []),
            active: id => (selected && id === watch.id ? watch : undefined),
            selfChat: () => watch,
        };
        let calls = 0;
        const api = createAttachmentForwarding({
            db,
            encrypt: value => Buffer.from(value),
            decrypt: value => Buffer.from(value).toString("utf8"),
            tool: (...args) => {
                calls++;
                return p.tool(...args);
            },
            extract: value => value?.message,
            directory,
            containerId: profile,
            owner,
            topic,
            channelId,
            generation,
            root,
            origin: "https://fixture.customer.example",
            secret,
            source: observerSource,
            subscriptionStart: watch.since,
            selfPdfNotBefore: 0,
            previewSocket: pipe,
            currentPermission: () => ({ ...permission }),
            wasScheduled: id => durable.has(id),
            enqueue(id, timestamp, envelope, watchId) {
                durable.set(id, { timestamp, envelope, watchId });
                return true;
            },
            head: (url, options) =>
                fetch("http://127.0.0.1:" + http.address().port + new URL(url).pathname + new URL(url).search, options),
            report: value => reports.push(value),
            ...overrides,
        });
        closers.push(api);
        return {
            p,
            api,
            watch,
            get calls() {
                return calls;
            },
            deselect() {
                selected = false;
            },
            emit(value) {
                p.models.set(value.id._serialized, value);
                p.Msg.emit("add", value);
            },
        };
    }
    return { root, db, durable, permission, producer, heads, views, jpeg, reports };
}

test("PDF, image, GIF, audio, voice, video and document originals retain bytes/hash with canonical scopes and manifest-first HEAD", async t => {
    const f = await fixture(t);
    const kinds = [
        ["document", "application/pdf", Buffer.from("%PDF-1.4\nsynthetic\n")],
        ["image", "image/png", Buffer.from("synthetic png")],
        ["image", "image/gif", Buffer.from("GIF89a synthetic")],
        ["audio", "audio/mpeg", Buffer.from("synthetic mp3")],
        ["ptt", "audio/ogg", Buffer.from("OggS synthetic voice")],
        ["video", "video/mp4", Buffer.alloc(196615, 77)],
        ["document", "application/vnd.fixture", Buffer.from("synthetic document")],
    ];
    const a = f.producer("qa"),
        b = f.producer("work");
    await a.api.acquire(1, { control: true });
    await b.api.acquire(2, { control: true });
    for (const [index, [kind, mime, bytes]] of kinds.entries()) {
        const chosen = index % 2 ? b : a;
        chosen.emit(message("medium-" + index, kind, mime, bytes));
        await chosen.api.acquire(1, { event: true });
        const snapshots = chosen.p.snapshots;
        await chosen.api.deliverNext(1);
        assert.equal(chosen.p.snapshots, snapshots, "Delivery of known jobs never scans loaded models");
        const delivered = [...f.durable.values()].at(-1);
        assert.equal(delivered.envelope.containerId, chosen === a ? "qa" : "work");
        assert.equal(delivered.envelope.chat_id, chosen.watch.id);
        assert.equal(delivered.envelope.source_hash_verified, true);
        assert.equal(delivered.envelope.bytes, bytes.length);
        assert.equal(delivered.envelope.sha256, hash(bytes).toString("hex"));
        if (mime === "application/pdf") {
            assert.ok(delivered.envelope.vista_previa);
            assert.equal(f.views.length, 1);
            assert.equal(f.heads.at(-1).manifest.files.length, 2);
            assert.equal(f.heads.at(-1).manifest.files[1].sha256, hash(f.jpeg).toString("hex"));
        }
    }
    assert.equal(f.durable.size, kinds.length);
});

test("retry runs only a known job, nextDue exposes its deadline, and initialization cannot erase another profile's queue", async t => {
    const f = await fixture(t),
        a = f.producer("qa");
    await a.api.acquire(1, { control: true });
    const value = message("pending", "image", "image/png", Buffer.from("png"));
    value.downloadMedia = async () => {
        value.mediaData = undefined;
    };
    a.emit(value);
    await a.api.acquire(1, { event: true });
    const before = a.p.snapshots;
    await a.api.deliverNext(1);
    assert.equal(a.p.snapshots, before);
    assert.ok(a.api.nextDue() > Date.now());
    const queued = f.db.prepare("SELECT count(*) n FROM attachment_jobs WHERE container_id='qa'").get().n;
    f.producer("work", { generation: "c".repeat(32) });
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs WHERE container_id='qa'").get().n, queued);
    assert.equal(f.durable.size, 0);
});

test("revocation or deselection during preparation cannot publish or enqueue; rejected enqueue retains its job", async t => {
    const f = await fixture(t),
        a = f.producer("qa");
    await a.api.acquire(1, { control: true });
    const value = message("revoked", "image", "image/png", Buffer.from("png"));
    value.downloadMedia = async () => {
        f.permission.documents = false;
    };
    a.emit(value);
    await a.api.acquire(1, { event: true });
    await a.api.deliverNext(1);
    assert.equal(f.heads.length, 0);
    assert.equal(f.durable.size, 0);
    f.permission.documents = true;
    const b = f.producer("work", { enqueue: () => false });
    await b.api.acquire(2, { control: true });
    b.emit(message("rejected", "image", "image/png", Buffer.from("png")));
    await b.api.acquire(2, { event: true });
    await b.api.deliverNext(2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs WHERE container_id='work'").get().n, 1);
    b.deselect();
    await b.api.deliverNext(2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs WHERE container_id='work'").get().n, 0);
    assert.equal(f.durable.size, 0);
});

test("mismatched and invalid source hashes fail closed; an absent source hash is explicitly unverified", async t => {
    const f = await fixture(t),
        a = f.producer();
    await a.api.acquire(1, { control: true });
    for (const [index, sourceHash] of [
        hash(Buffer.from("different")).toString("base64"),
        "invalid",
        null,
        undefined,
    ].entries()) {
        const value = message("hash-" + index, "image", "image/png", Buffer.from("same original"), "42@lid", {
            filehash: sourceHash,
        });
        a.emit(value);
        await a.api.acquire(1, { event: true });
        // Advance only this known job's retry time; no source scans or timers.
        f.db.prepare("UPDATE attachment_jobs SET due=?").run(Date.now());
        await a.api.deliverNext(1);
        if (sourceHash !== undefined) {
            assert.equal(f.durable.size, 0);
            f.db.prepare("DELETE FROM attachment_jobs").run();
        } else {
            assert.equal(f.durable.size, 1);
            const ready = [...f.durable.values()][0].envelope;
            assert.equal(ready.source_hash_verified, false);
            assert.equal(ready.sha256, hash(Buffer.from("same original")).toString("hex"));
        }
    }
});

test("identical message IDs in two profiles remain separate jobs, publications and canonical chat scopes", async t => {
    const f = await fixture(t),
        a = f.producer("qa"),
        b = f.producer("work");
    await a.api.acquire(1, { control: true });
    await b.api.acquire(2, { control: true });
    for (const p of [a, b]) {
        p.emit(message("same-message-id", "image", "image/png", Buffer.from("png")));
        await p.api.acquire(1, { event: true });
    }
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs").get().n, 2);
    await a.api.deliverNext(1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs WHERE container_id='work'").get().n, 1);
    await b.api.deliverNext(2);
    assert.equal(f.durable.size, 2);
    assert.deepEqual([...f.durable.values()].map(item => item.envelope.containerId).sort(), ["qa", "work"]);
    assert.notEqual(f.heads[0].id, f.heads[1].id);
});

test("expiry cleanup removes only ledger-known artifacts and leaves legacy/other-profile files alone", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await fixture(t),
        a = f.producer("qa"),
        b = f.producer("work");
    await a.api.acquire(1, { control: true });
    await b.api.acquire(2, { control: true });
    a.emit(message("expire-a", "image", "image/png", Buffer.from("png")));
    b.emit(message("expire-b", "image", "image/png", Buffer.from("png")));
    await a.api.acquire(1, { event: true });
    await b.api.acquire(2, { event: true });
    await a.api.deliverNext(1);
    await b.api.deliverNext(2);
    const knownA = f.heads.find(item => item.manifest.containerId === "qa").id;
    const knownB = f.heads.find(item => item.manifest.containerId === "work").id;
    const legacy = join(f.root, "f".repeat(48));
    await mkdir(legacy);
    await writeFile(join(legacy, "legacy.pdf"), "synthetic legacy");
    const deadline = f.db
        .prepare("SELECT expires_at FROM attachment_publications WHERE artifact_id=?")
        .get(knownA).expires_at;
    t.mock.timers.tick(deadline - Date.now() + 1);
    await a.api.cleanupDue();
    await assert.rejects(stat(join(f.root, knownA)), error => error.code === "ENOENT");
    assert.ok((await stat(join(f.root, knownB))).isDirectory());
    assert.equal(await readFile(join(legacy, "legacy.pdf"), "utf8"), "synthetic legacy");
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_publications WHERE container_id='qa'").get().n, 0);
});

test("events are always required, full mode substitutes documents, and acquiring without an invalidation does nothing", async t => {
    const f = await fixture(t),
        a = f.producer();
    await a.api.acquire(1);
    assert.equal(a.calls, 0);
    f.permission.events = false;
    await a.api.acquire(1, { control: true });
    assert.equal(a.calls, 0);
    f.permission.events = true;
    f.permission.documents = false;
    f.permission.mode = "full";
    await a.api.acquire(1, { control: true });
    a.emit(message("full-mode", "image", "image/png", Buffer.from("png")));
    await a.api.acquire(1, { event: true });
    await a.api.deliverNext(1);
    assert.equal(f.durable.size, 1);
    f.permission.mode = "blocked";
    const before = a.calls;
    await a.api.acquire(1, { event: true });
    assert.equal(a.calls, before);
});

test("an explicit read-only legacy dedup adapter suppresses old receipts without activating unselected own files", async t => {
    const f = await fixture(t),
        a = f.producer("qa", { legacyWasScheduled: item => item.messageId === "already-delivered-v3" });
    await a.api.acquire(1, { control: true });
    a.emit(message("already-delivered-v3", "image", "image/png", Buffer.from("png")));
    await a.api.acquire(1, { event: true });
    await a.api.deliverNext(1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs").get().n, 0);
    assert.equal(f.durable.size, 0);
    assert.equal(a.p.observer.read().length, 0, "Legacy receipt is acknowledged without a second publication");
    a.deselect();
    a.emit(message("not-selected", "image", "image/png", Buffer.from("png")));
    await a.api.acquire(1, { control: true });
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs").get().n, 0);
});

test("oversized media produces only an unavailable event, and missing own-chat authority cannot select own media", async t => {
    const f = await fixture(t),
        a = f.producer();
    await a.api.acquire(1, { control: true });
    a.emit(
        message("too-large", "document", "application/octet-stream", Buffer.from("tiny fixture"), "42@lid", {
            size: 32 * 1024 * 1024 + 1,
        })
    );
    await a.api.acquire(1, { event: true });
    await a.api.deliverNext(1);
    const unavailable = [...f.durable.values()][0].envelope;
    assert.equal(unavailable.tipo, "whatsapp_attachment_unavailable");
    assert.equal(unavailable.motivo, "too_large");
    assert.equal(unavailable.enlace, undefined);
    assert.equal(f.heads.length, 0);
    const fakeWatch = { id: chatId("3"), remote: "42@lid", name: "Wrong self", isSelf: true, since: Date.now() - 5000 };
    const b = f.producer("work", {
        directory: { watches: () => [fakeWatch], active: () => fakeWatch, selfChat: () => undefined },
    });
    await b.api.acquire(2, { control: true });
    b.emit(message("unvalidated-own", "image", "image/png", Buffer.from("png")));
    await b.api.acquire(2, { event: true });
    await b.api.deliverNext(2);
    assert.equal(f.durable.size, 1);
    assert.equal(f.heads.length, 0);
});

test("a queued attachment cannot cross a newer selection start for the same canonical chat", async t => {
    const f = await fixture(t),
        a = f.producer();
    await a.api.acquire(1, { control: true });
    a.emit(message("before-reselection", "image", "image/png", Buffer.from("png")));
    await a.api.acquire(1, { event: true });
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs").get().n, 1);
    a.watch.since = Date.now() + 1000;
    await a.api.deliverNext(1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_jobs").get().n, 0);
    assert.equal(f.durable.size, 0);
    assert.equal(f.heads.length, 0);
});

test("revocation after HEAD but before enqueue removes the published capability and withholds the event", async t => {
    const f = await fixture(t);
    let a;
    a = f.producer("qa", {
        tool: async (name, args) => {
            const result = await a.p.tool(name, args);
            if (args.script.includes("?.release(")) f.permission.events = false;
            return result;
        },
    });
    await a.api.acquire(1, { control: true });
    a.emit(message("late-revocation", "image", "image/png", Buffer.from("png")));
    await a.api.acquire(1, { event: true });
    await a.api.deliverNext(1);
    assert.equal(f.heads.length, 1, "The file was initially ready under a current grant");
    assert.equal(f.durable.size, 0);
    await assert.rejects(stat(join(f.root, f.heads[0].id)), error => error.code === "ENOENT");
    assert.equal(f.db.prepare("SELECT count(*) n FROM attachment_publications").get().n, 0);
});
