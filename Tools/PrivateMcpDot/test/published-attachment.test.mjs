import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { readPublishedAttachmentManifest, writePublishedAttachmentManifest } from "../published-attachment-access.mjs";
import { registerPublishedAttachmentAccess } from "../published-attachment-router.ts";

async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "lb-published-"));
    const id = "a".repeat(48);
    const folder = join(root, id);
    await mkdir(folder);
    const data = Buffer.from("synthetic file, never a user document");
    await writeFile(join(folder, "fixture.pdf"), data);
    const manifest = {
        version: 1,
        artifactId: id,
        owner: "fixture-owner",
        topic: "whatsapp",
        containerId: "personal",
        chatId: "chat_" + "1".repeat(36),
        channelId: "c".repeat(64),
        generation: "d".repeat(32),
        eventId: "wa_" + "e".repeat(64),
        timestamp: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60000,
        files: [{ name: "fixture.pdf", bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }],
    };
    await writePublishedAttachmentManifest(root, manifest);
    return { root, id, folder, manifest };
}

test("published manifests reject missing, malformed, foreign, unlisted, expired and symlink resources", async () => {
    const { root, id, folder, manifest } = await fixture();
    const read = (owner = "fixture-owner", name = "fixture.pdf") =>
        readPublishedAttachmentManifest(owner, id, name, root);
    try {
        assert.deepEqual(await read(), manifest);
        assert.equal(await read("another-owner"), null);
        for (const name of [".manifest.json", "../fixture.pdf", "missing.pdf", "fixture.pdf/other"])
            assert.equal(await read("fixture-owner", name), null);
        assert.equal(await readPublishedAttachmentManifest("fixture-owner", "../outside", "fixture.pdf", root), null);
        await writeFile(join(folder, ".manifest.json"), "{");
        assert.equal(await read(), null);
        await writePublishedAttachmentManifest(root, { ...manifest, expiresAt: Date.now() - 1 });
        assert.equal(await read(), null);
        await writePublishedAttachmentManifest(root, manifest);
        await writeFile(join(folder, "fixture.pdf"), "different length");
        assert.equal(await read(), null);
        const moved = join(root, "outside");
        await rename(folder, moved);
        await symlink(moved, folder, "junction");
        assert.equal(await read(), null);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("the internal GET/HEAD authorizer uses manifest scope and current permission, never public scope headers", async () => {
    const { root, id, manifest } = await fixture();
    const previous = process.env.LADYBIRD_PERMISSIONS_FILE;
    const policy = join(root, "permissions.json");
    const rule = {
        container_id: "personal",
        origin: "https://web.whatsapp.com",
        path: "/",
        mode: "read_only",
        documents: true,
        events: true,
    };
    const save = () =>
        writeFile(policy, JSON.stringify({ version: 1, revision: 0, administration: false, rules: [rule] }));
    await save();
    process.env.LADYBIRD_PERMISSIONS_FILE = policy;
    let enabled = true,
        lookups = 0;
    const app = express();
    registerPublishedAttachmentAccess(
        app,
        "fixture-owner",
        async request => {
            lookups++;
            assert.equal(request.owner, "fixture-owner");
            assert.equal(request.action, "attachment_manifest");
            return {
                manifest: await readPublishedAttachmentManifest(
                    request.owner,
                    request.artifactId,
                    request.filename,
                    root
                ),
            };
        },
        {
            isActive: (channel, owner, topic, generation, envelope) => {
                assert.equal(channel, manifest.channelId);
                assert.equal(owner, manifest.owner);
                assert.equal(topic, manifest.topic);
                assert.equal(generation, manifest.generation);
                assert.equal(envelope.containerId, "personal");
                assert.equal(envelope.chat_id, manifest.chatId);
                return enabled;
            },
        }
    );
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/internal/ladybird-auto-attachment-access";
    const headers = {
        "X-Ladybird-Artifact": id,
        "X-Ladybird-Artifact-File": "fixture.pdf",
        "X-Ladybird-Attachment-Grant": manifest.generation,
        "X-Ladybird-Container": "work",
        "X-Ladybird-Chat": "foreign",
    };
    try {
        assert.equal((await fetch(url)).status, 403);
        assert.equal(lookups, 0);
        assert.equal((await fetch(url, { headers })).status, 204);
        assert.equal((await fetch(url, { method: "HEAD", headers })).status, 204);
        assert.equal(
            (await fetch(url, { headers: { ...headers, "X-Ladybird-Attachment-Grant": "f".repeat(32) } })).status,
            403
        );
        assert.equal(
            (await fetch(url, { headers: { ...headers, "X-Ladybird-Artifact-File": ".manifest.json" } })).status,
            403
        );
        rule.documents = false;
        await save();
        assert.equal((await fetch(url, { headers })).status, 403);
        rule.documents = true;
        rule.events = false;
        await save();
        assert.equal((await fetch(url, { headers })).status, 403);
        rule.events = true;
        await save();
        enabled = false;
        assert.equal((await fetch(url, { headers })).status, 403);
        assert.match((await fetch(url, { headers })).headers.get("cache-control"), /no-store/);
        assert.equal((await readFile(join(root, id, ".manifest.json"), "utf8")).includes("synthetic file"), false);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        if (previous === undefined) delete process.env.LADYBIRD_PERMISSIONS_FILE;
        else process.env.LADYBIRD_PERMISSIONS_FILE = previous;
        await rm(root, { recursive: true, force: true });
    }
});
