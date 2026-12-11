import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePermissions } from "../browser-permissions.mjs";
import { authorizeEventDelivery } from "../event-authorization.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createConnector } from "../server.ts";
import { createEventDelivery } from "../event-delivery.ts";
import { eventName } from "../mcp-events.ts";
import { eventMatchesScope } from "../event-routing.ts";
import { browserPermissionsRouter } from "../browser-permissions-router.ts";
import {
    authenticatedReviewClient,
    dispatchWithNativeReview,
    notifyNativePolicyCommitted,
} from "../native-review-dispatch.mjs";

const op = "o".repeat(43),
    id = "a".repeat(64),
    generation = "b".repeat(32);
const envelope = {
    source: "ladybird",
    tipo: "native_review_ready",
    containerId: "qa",
    operationId: op,
    recipient_subscription_id: id,
    recipient_generation: generation,
    tool: "upload_file",
    tool_args: { tab_id: 23 },
};

test("terminal native review metadata is scoped and cannot carry URLs, credentials or arguments", () => {
    const scope = {
        id,
        generation,
        client_id: "fixture-client",
        registration_verified: 1,
        container_id: "qa",
        operation_id: op,
    };
    const closed = {
        source: "ladybird",
        tipo: "native_review_closed",
        operationId: op,
        containerId: "qa",
        recipient_subscription_id: id,
        recipient_generation: generation,
        nativeSurface: "vault",
        reason: "closed",
    };
    const originalPath = process.env.LADYBIRD_PERMISSIONS_FILE;
    delete process.env.LADYBIRD_PERMISSIONS_FILE;
    try {
        assert.equal(eventMatchesScope(scope, JSON.stringify(closed)), true);
        assert.equal(
            authorizeEventDelivery({ timestamp: new Date().toISOString(), data: { text: JSON.stringify(closed) } }),
            true
        );
        for (const patch of [
            { page_url: "SECRET" },
            { tool_args: { password: "SECRET" } },
            { intent: "SECRET" },
            { reason: "SECRET" },
        ]) {
            const text = JSON.stringify({ ...closed, ...patch });
            assert.equal(eventMatchesScope(scope, text), false);
            assert.equal(authorizeEventDelivery({ timestamp: new Date().toISOString(), data: { text } }), false);
        }
        assert.equal(eventMatchesScope({ ...scope, operation_id: null }, JSON.stringify(closed)), false);
        assert.equal(eventMatchesScope({ ...scope, container_id: "other" }, JSON.stringify(closed)), false);
        assert.equal(eventMatchesScope({ ...scope, generation: "wrong" }, JSON.stringify(closed)), false);
    } finally {
        if (originalPath !== undefined) process.env.LADYBIRD_PERMISSIONS_FILE = originalPath;
    }
});

test("blind Vault operations bind the original pending approval without exposing credentials", async () => {
    for (const name of ["fill_credential", "login_with_credential"]) {
        const params = { name, arguments: { tab_id: 23, credential_id: "synthetic-only" } };
        let taken = 0;
        const result = await dispatchWithNativeReview(
            "tools/call",
            params,
            "owner",
            async () => {
                ++taken;
                return {
                    state: "ready",
                    headers: {
                        "X-Ladybird-Dispatch-Actor": "actor",
                        "X-Ladybird-Dispatch-Correlation": "c".repeat(43),
                    },
                };
            },
            async (_method, actual, headers) => {
                assert.deepEqual(actual, params);
                assert.equal(headers?.["X-Ladybird-Dispatch-Actor"], "actor");
                return { success: true };
            }
        );
        assert.deepEqual(result, { success: true });
        assert.equal(taken, 2); // Take plus completion, never a second native call.
    }
});

test("private continuations never reach broad/chat/other-operation recipients", () => {
    const scope = {
        id,
        generation,
        client_id: "shared-client",
        registration_verified: 1,
        container_id: "qa",
        operation_id: op,
    };
    assert.equal(eventMatchesScope(scope, JSON.stringify(envelope)), true);
    for (const patch of [
        { operation_id: null },
        { operation_id: "x".repeat(43) },
        { id: "c".repeat(64) },
        { generation: "d".repeat(32) },
        { container_id: "other" },
    ])
        assert.equal(eventMatchesScope({ ...scope, ...patch }, JSON.stringify(envelope)), false);
    assert.equal(
        eventMatchesScope(
            { ...scope, operation_id: null, chat_id: "chat_" + "1".repeat(36) },
            JSON.stringify(envelope)
        ),
        false
    );
    assert.equal(
        eventMatchesScope(scope, JSON.stringify({ source: "whatsapp", tipo: "subscribed_message", containerId: "qa" })),
        false
    );
});

test("trusted metadata is local to one native RPC and original params/results stay intact", async () => {
    const original = { name: "upload_file", arguments: { tab_id: 23, path: "fixture.txt", _meta: { actor: "model" } } };
    const snapshot = structuredClone(original),
        calls = [];
    const headers = { "X-Ladybird-Dispatch-Correlation": "c".repeat(43), "X-Ladybird-Dispatch-Actor": "human-real" };
    const output = { content: [{ type: "image", data: "fixture" }], isError: false };
    const call = async (...args) => {
        calls.push(args);
        return output;
    };
    assert.equal(
        await dispatchWithNativeReview(
            "tools/call",
            original,
            "principal",
            async () => ({ state: "ready", headers }),
            call
        ),
        output
    );
    await dispatchWithNativeReview(
        "tools/call",
        { name: "list_tabs", arguments: {} },
        "principal",
        () => {
            throw Error("unexpected");
        },
        call
    );
    assert.equal(calls[0][2], headers);
    assert.equal(calls[1].length, 2);
    assert.deepEqual(original, snapshot);
    await assert.rejects(
        dispatchWithNativeReview("tools/call", original, "principal", async () => ({ error: "wait for event" }), call)
    );
    assert.equal(calls.length, 2);
    const auth = { clientId: "client", token: "bearer-a" };
    assert.notEqual(
        authenticatedReviewClient("owner", auth),
        authenticatedReviewClient("owner", { ...auth, token: "bearer-b" })
    );
    assert.equal(authenticatedReviewClient("owner", auth), authenticatedReviewClient("owner", auth)); // Same bearer is same principal.
});

test("real MCP HTTP registration binds exact verified operation callback without touching other chats", async () => {
    const db = new DatabaseSync(":memory:"),
        arrivals = [],
        bindings = [];
    const owner = "fixture-owner",
        topic = "fixture",
        origin = new URL("https://connector.invalid");
    const delivery = createEventDelivery(db, async (url, subscription, messageId, body) => {
        const value = JSON.parse(body);
        if (value.type === "verification") return { status: 200, body: JSON.stringify({ challenge: value.challenge }) };
        arrivals.push({ id: subscription.id, value });
        return { status: 204, body: "" };
    });
    const server = createServer(
        createConnector(db, origin, randomBytes(32).toString("base64url"), delivery, owner, undefined, async input => {
            if (input.action === "native_review_bind") {
                bindings.push(input);
                return { bound: input.registration.active };
            }
            if (input.action === "resolve_chat") return { subscription: { id: input.chatId, isSelf: false } };
            return input.action === "refresh_delivery"
                ? { refreshed: true }
                : { event: { name: eventName, arguments: { topic } } };
        })
    );
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const token = randomBytes(32).toString("base64url"),
        clientId = "shared-client";
    db.prepare("INSERT INTO demo_oauth_tokens VALUES(?,?,?,?,?)").run(
        new URL("/mcp", origin).href,
        createHash("sha256").update(token).digest(),
        "access",
        clientId,
        Math.floor(Date.now() / 1000) + 120
    );
    let next = 0;
    const secret = "whsec_" + randomBytes(32).toString("base64");
    async function rpc(method, arguments_, callback = "host-a.invalid") {
        const response = await fetch("http://127.0.0.1:" + server.address().port + "/mcp", {
            method: "POST",
            headers: {
                Authorization: "Bearer " + token,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: ++next,
                method,
                params: {
                    name: eventName,
                    arguments: arguments_,
                    delivery: { mode: "webhook", url: "https://" + callback + "/events", secret },
                },
            }),
        });
        return response.json();
    }
    try {
        const chat1 = { topic, containerId: "qa", chatId: "chat_" + "1".repeat(36) };
        const chat2 = { topic, containerId: "qa", chatId: "chat_" + "2".repeat(36) };
        // Existing unrelated subscriptions are not replaced by the operation.
        // Scope validation resolves chats using the injected directory contract.
        // General profile registration alone remains usable for discovery.
        await rpc("events/subscribe", chat1);
        await rpc("events/subscribe", chat2);
        const broad = await rpc("events/subscribe", { topic, containerId: "qa" });
        assert.ok(broad.result?.id);
        const scope1 = { topic, containerId: "qa", operationId: op };
        const scope2 = { topic, containerId: "qa", operationId: "p".repeat(43) };
        const first = await rpc("events/subscribe", scope1);
        const second = await rpc("events/subscribe", scope2, "host-b.invalid");
        assert.ok(first.result?.id);
        assert.ok(second.result?.id);
        assert.equal(bindings.length, 2);
        assert.equal(bindings[0].registration.id, first.result.id);
        assert.equal(bindings[0].registration.containerId, "qa");
        assert.equal(bindings[0].registration.topic, topic);
        assert.equal(bindings[0].registration.clientKey, authenticatedReviewClient(owner, { clientId, token }));
        assert.notEqual(bindings[0].registration.id, bindings[1].registration.id);
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 5);
        const target = bindings[0].registration;
        const event = {
            eventId: "native-fixture-1",
            name: eventName,
            timestamp: new Date().toISOString(),
            cursor: null,
            data: {
                topic,
                text: JSON.stringify({
                    ...envelope,
                    recipient_subscription_id: target.id,
                    recipient_generation: target.generation,
                }),
            },
        };
        const connection = delivery.connection(owner, topic);
        await delivery.deliver({
            owner,
            subscriptionId: connection.id,
            generation: connection.generation,
            event,
            queuedAt: Date.now(),
        });
        assert.deepEqual(
            arrivals.map(row => row.id),
            [target.id]
        );
        await rpc("events/unsubscribe", scope1);
        assert.equal(bindings.at(-1).registration.active, false);
        assert.equal(bindings.at(-1).registration.containerId, "qa");
        assert.equal(bindings.at(-1).registration.topic, topic);
        assert.equal(bindings.at(-1).registration.id, target.id);
        assert.equal(db.prepare("SELECT count(*) AS n FROM demo_subscriptions").get().n, 4);
    } finally {
        await new Promise(resolve => server.close(resolve));
        db.close();
    }
});

test("post-commit native notify failure cannot roll back policy or ask OTP again", async () => {
    let saves = 0,
        verifies = 0,
        notifies = 0;
    const row = { container_id: "qa", origin: "https://site.invalid", path: "/", mode: "read_only" };
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(
        browserPermissionsRouter(
            "https://connector.invalid",
            {
                lookup: () => row,
                current: () => row,
                request: () => row,
                save: () => {
                    saves++;
                    return { ...row, mode: "full" };
                },
            },
            () => {
                verifies++;
                return "accepted";
            },
            async () => {
                notifies++;
                throw Error("transport fixture down");
            }
        )
    );
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        const response = await fetch(
            "http://127.0.0.1:" + server.address().port + "/ladybird/permissions/" + "s".repeat(43),
            {
                method: "POST",
                headers: {
                    Origin: "https://connector.invalid",
                    "X-Forwarded-Proto": "https",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({ mode: "full", otp: "synthetic" }),
            }
        );
        assert.equal(response.status, 200);
        assert.match(await response.text(), /no repitas el código/);
        assert.equal(saves, 1);
        assert.equal(verifies, 1);
        assert.equal(notifies, 1);
        const requests = [];
        assert.deepEqual(
            await notifyNativePolicyCommitted(async input => {
                requests.push(input);
                return { invalidated: true };
            }, "owner"),
            { invalidated: true }
        );
        assert.deepEqual(requests, [{ owner: "owner", action: "native_permissions_changed" }]);
        assert.deepEqual(
            await notifyNativePolicyCommitted(async () => {
                throw Error("down");
            }, "owner"),
            { invalidated: false, pending: true }
        );
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test("explicit native continuations recheck current page denial without granting events or documents", () => {
    const directory = mkdtempSync(join(tmpdir(), "native-review-policy-"));
    const path = join(directory, "permissions.json"),
        previous = process.env.LADYBIRD_PERMISSIONS_FILE;
    const rule = {
        container_id: "qa",
        origin: "https://any-web.invalid",
        path: "/fixture",
        mode: "read_only",
        documents: false,
        events: false,
    };
    const event = {
        timestamp: new Date().toISOString(),
        data: { text: JSON.stringify({ ...envelope, page_url: "https://any-web.invalid/fixture" }) },
    };
    process.env.LADYBIRD_PERMISSIONS_FILE = path;
    try {
        writePermissions(path, { version: 1, revision: 1, administration: false, rules: [rule] });
        assert.equal(authorizeEventDelivery(event), true);
        writePermissions(path, {
            version: 1,
            revision: 2,
            administration: false,
            rules: [{ ...rule, mode: "blocked" }],
        });
        assert.equal(authorizeEventDelivery(event), false);
        assert.equal(
            authorizeEventDelivery({
                ...event,
                data: { text: JSON.stringify({ ...envelope, page_url: "not a web url" }) },
            }),
            false
        );
    } finally {
        if (previous === undefined) delete process.env.LADYBIRD_PERMISSIONS_FILE;
        else process.env.LADYBIRD_PERMISSIONS_FILE = previous;
        rmSync(directory, { recursive: true });
    }
});
