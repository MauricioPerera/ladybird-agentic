import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import {
    createBrowserPermissions,
    permissionChangeEvent,
    effectivePermission,
    permissionScope,
    readPermissions,
    writePermissions,
} from "../browser-permissions.mjs";
import { browserPermissionsRouter, registerBrowserPermissions } from "../browser-permissions-router.ts";

function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "ladybird-permissions-"));
    const path = join(dir, "permissions.json");
    writePermissions(path, { version: 1, revision: 0, administration: false, rules: [] });
    const db = new DatabaseSync(":memory:");
    const store = createBrowserPermissions(db, { path, origin: "https://browser.example", owner: "owner" });
    return {
        dir,
        path,
        db,
        store,
        close() {
            db.close();
            rmSync(dir, { recursive: true });
        },
    };
}
const idOf = row => new URL(row.settings_url).pathname.split("/").pop();
const grant = { mode: "full", documents: true, events: false, administration: false };

test("an A2F event grant resumes the exact subscription without requiring documents or JavaScript", () => {
    const f = fixture();
    try {
        const chatId = "chat_" + "1".repeat(36);
        const request = f.store.request("work", "https://web.whatsapp.com/", "/", {
            events: true,
            continuation: { tool: "set_whatsapp_chat_subscription", containerId: "work", action: "subscribe", chatId },
        });
        f.store.save(
            idOf(request),
            { mode: "read_only", documents: false, events: true, administration: false },
            "accepted"
        );
        const event = permissionChangeEvent(readPermissions(f.path));
        assert.equal(event.tipo, "whatsapp_subscription_authorized");
        assert.deepEqual(event.tool_args, { containerId: "work", action: "subscribe", chatId });
        assert.equal(f.store.current("work", "https://web.whatsapp.com/").mode, "read_only");
        assert.equal(f.store.current("personal", "https://web.whatsapp.com/").events, false);
    } finally {
        f.close();
    }
});

test("new sites inherit navigation/read while grants are bound to profile, origin and path", () => {
    const f = fixture();
    try {
        for (const address of ["https://one.example/path", "https://another.example/"])
            assert.equal(f.store.current("personal", address).mode, "read_only");
        const request = f.store.request("work", "https://one.example/editor", "/editor");
        assert.throws(() => f.store.save(idOf(request), grant, "invalid"), /A2F/);
        assert.equal(readPermissions(f.path).revision, 0);
        f.store.save(idOf(request), { ...grant, mode: "approval" }, "accepted");
        assert.equal(f.store.current("work", "https://one.example/editor/123").mode, "approval");
        assert.equal(f.store.current("personal", "https://one.example/editor/123").mode, "read_only");
        assert.equal(f.store.current("work", "https://one.example/editorial").mode, "read_only");
        assert.equal(f.store.current("work", "https://elsewhere.example/editor").mode, "read_only");
        const reopened = createBrowserPermissions(f.db, {
            path: f.path,
            origin: "https://browser.example",
            owner: "owner",
        });
        assert.equal(reopened.current("work", "https://one.example/editor/123").mode, "approval");
        assert.equal(reopened.lookup(idOf(request)), undefined);
    } finally {
        f.close();
    }
});

test("requests freeze scope/revision, reject stale forms and more specific revocations win", () => {
    const f = fixture();
    try {
        const first = f.store.request("work", "https://one.example");
        const stale = f.store.request("personal", "https://elsewhere.example");
        f.store.save(idOf(first), { ...grant, mode: "approval" }, "accepted");
        assert.throws(() => f.store.save(idOf(stale), grant, "accepted"), /cambiaron/);
        const revoke = f.store.request("work", "https://one.example/private/", "/private");
        f.store.save(idOf(revoke), { ...grant, mode: "blocked", documents: false }, "accepted");
        const policy = readPermissions(f.path);
        assert.equal(effectivePermission(policy, "work", "https://one.example/private/item").mode, "blocked");
        assert.equal(effectivePermission(policy, "work", "https://one.example/elsewhere").mode, "approval");
        assert.throws(() => permissionScope("work", "https://evil:password@one.example"));
        assert.throws(() => permissionScope("work", "https://one.example", "//elsewhere.example/"));
        writeFileSync(f.path, "{}");
        assert.throws(() => f.store.current("work", "https://one.example"));
    } finally {
        f.close();
    }
});

test("HTTP permission changes need same-origin A2F, never caller-supplied scope or approval", async () => {
    const f = fixture();
    let verifications = 0;
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(
        browserPermissionsRouter("https://browser.example", f.store, code => {
            verifications++;
            return code === "654321" ? "accepted" : "invalid";
        })
    );
    const server = await new Promise(resolve => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const url = "http://127.0.0.1:" + server.address().port;
    const path = new URL(f.store.request("work", "https://one.example").settings_url).pathname;
    const post = (body, origin = "https://browser.example") =>
        fetch(url + path, {
            method: "POST",
            headers: {
                "X-Forwarded-Proto": "https",
                "Content-Type": "application/x-www-form-urlencoded",
                Origin: origin,
            },
            body: new URLSearchParams(body),
        });
    try {
        const form = await fetch(url + path, { headers: { "X-Forwarded-Proto": "https" } });
        assert.equal(form.headers.get("referrer-policy"), "same-origin");
        assert.equal((await post({ mode: "full", otp: "654321" }, "null")).status, 403);
        assert.equal(verifications, 0);
        assert.equal((await post({ mode: "full", otp: "654321" }, "https://evil.example")).status, 403);
        assert.equal(verifications, 0);
        assert.equal((await post({ mode: "full", otp: "654321", containerId: "personal" })).status, 400);
        assert.equal(verifications, 0);
        assert.equal((await post({ mode: "full", otp: "000000" })).status, 403);
        assert.equal(f.store.current("work", "https://one.example").mode, "read_only");
        assert.equal((await post({ mode: "full", otp: "654321", documents: "on" })).status, 200);
        assert.equal(f.store.current("work", "https://one.example").mode, "full");
        assert.equal((await post({ mode: "full", otp: "654321" })).status, 410);
    } finally {
        await new Promise(resolve => server.close(resolve));
        f.close();
    }
});

test("MCP only queries permissions or creates a form; authenticated calls cannot save them", async () => {
    const f = fixture();
    let registration;
    registerBrowserPermissions(
        {
            registerTool(name, definition, handler) {
                registration = { name, definition, handler };
            },
        },
        auth => (auth.account === "owner" ? "owner" : undefined),
        f.store
    );
    try {
        assert.equal(registration.name, "manage_browser_permissions");
        const args = {
            containerId: "work",
            url: "https://one.example",
            settingsLink: true,
            mode: "full",
            verified: "accepted",
        };
        assert.equal((await registration.handler(args, {})).isError, true);
        const result = await registration.handler(args, { authInfo: { account: "owner" } });
        assert.ok(JSON.parse(result.content[0].text).settings_url);
        assert.equal(f.store.current("work", args.url).mode, "read_only");
        assert.equal(Object.hasOwn(registration.definition.inputSchema, "mode"), false);
    } finally {
        f.close();
    }
});

test("standing documents resume and policy remains readable with private umask", () => {
    const old = process.umask(0o077),
        f = fixture();
    try {
        const req = f.store.request("personal", "https://web.whatsapp.com/", "/", {
            documents: true,
            continuation: {
                tool: "read_whatsapp_shared_pdf",
                containerId: "personal",
                chatId: "opaque-chat",
                filename: "sample.pdf",
            },
        });
        assert.equal(f.store.lookup(idOf(req)).requested_documents, true);
        f.store.save(idOf(req), { ...grant, mode: "read_only", documents: true }, "accepted");
        assert.equal(f.store.current("personal", "https://web.whatsapp.com/").documents, true);
        const event = permissionChangeEvent(readPermissions(f.path));
        assert.equal(event.tipo, "whatsapp_pdf_approved");
        assert.equal(event.authorization, "standing_permission");
        assert.equal(event.filename, "sample.pdf");
        if (process.platform !== "win32") assert.equal(statSync(f.path).mode & 0o777, 0o640);
    } finally {
        f.close();
        process.umask(old);
    }
});
