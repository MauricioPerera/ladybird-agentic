// Explicitly launched by the isolated native-browser smoke, never by production.
// All identity, TOTP, OAuth and browser credentials belong to disposable fixtures.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Webhook } from "standardwebhooks";
import { createEventDelivery } from "../../event-delivery.ts";
import { resourceEventName, resourceEventTopic } from "../../resource-event-contract.mjs";
// Control diagnostics must not enter the private account pipe.
console.info = (...args) => console.error(...args);

import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createConnector } from "../../server.ts";
import { createTotpGate, totp } from "../../dot-totp-auth.mjs";
import { createChatDirectoryServer } from "../../dot-whatsapp-directory.mjs";
import { requestDirectory } from "../../dot-whatsapp-tools.ts";
import { createNativeResourceRelay } from "../../native-resource-relay.mjs";

const input = JSON.parse(readFileSync(0, "utf8"));
assert.ok(Number.isInteger(input.nativePort) && input.nativePort > 0);
const origin = new URL("https://native-fixture.example.test"),
    owner = "fixture-operator";
const native = `http://127.0.0.1:${input.nativePort}/mcp`;
delete process.env.LADYBIRD_IDENTITY_DB;
process.env.LADYBIRD_PERMISSIONS_FILE = input.policy;
process.env.CREDENTIALS_DIRECTORY = input.credentials;
const relay = createNativeResourceRelay({ origin: native, credential: () => input.nativeToken });
const directory = createChatDirectoryServer(
    new Map(),
    owner,
    async () => ({}),
    async (method, params) => {
        const response = await fetch(native, {
            method: "POST",
            headers: { Authorization: "Bearer " + input.nativeToken, "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(10_000),
        });
        return response.json();
    },
    undefined,
    undefined,
    undefined,
    undefined,
    relay
);
await directory.start({ path: input.socket });
const db = new DatabaseSync(":memory:"),
    password = randomBytes(32).toString("base64url"),
    seed = randomBytes(20);
const callbackKey = "whsec_" + randomBytes(32).toString("base64");
const actualArrival = Promise.withResolvers();
const callbackReceiver = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const value = new Webhook(callbackKey).verify(body, req.headers);
    if (value.type === "verification") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ challenge: value.challenge }));
    } else {
        assert.equal(value.name, resourceEventName);
        const metadata = JSON.parse(value.data.text);
        assert.equal(metadata.containerId, "agent");
        assert.equal(metadata.resourceUri, "ladybird://tabs");
        assert.equal(Object.keys(metadata).length, 6);
        res.writeHead(204).end();
        actualArrival.resolve(value.eventId);
    }
});
await new Promise(resolve => callbackReceiver.listen(0, "127.0.0.1", resolve));
const deliveries = new Map();
const smokeDelivery = createEventDelivery(db, async (url, subscription, id, body, signal) => {
    const state = subscription.signingState ? await subscription.signingState() : subscription;
    assert.ok(state);
    const at = new Date();
    const response = await fetch("http://127.0.0.1:" + callbackReceiver.address().port + url.pathname, {
        method: "POST",
        body,
        signal,
        headers: {
            "Content-Type": "application/json",
            "webhook-id": id,
            "webhook-timestamp": String(Math.floor(+at / 1000)),
            "webhook-signature": new Webhook(state.secret).sign(id, at, body),
        },
    });
    return { status: response.status, body: await response.text() };
});

// Preserve the original broker and observe its completion, rather than treating
// callback arrival/2xx alone as a durable receipt.
const deliver = smokeDelivery.deliver.bind(smokeDelivery);
smokeDelivery.deliver = input => {
    const job = deliver(input);
    deliveries.set(input.event.eventId, job);
    return job;
};
const before = Math.floor(Date.now() / 1000) - 60;
const gate = createTotpGate(db, password, origin.origin, () => before);
db.prepare("INSERT INTO demo_totp_pairing VALUES(1,?,?)").run("synthetic-enrollment", before + 600);
assert.equal(
    gate.verify(totp(seed, Math.floor(before / 30)), { secret: seed, reference: "synthetic-enrollment" }),
    "accepted"
);
const app = createConnector(
    db,
    origin,
    password,
    smokeDelivery,
    owner,
    undefined,
    request => requestDirectory(request, input.socket),
    input.socket
);
const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
const fetchLocal = (path, init = {}) =>
    fetch(base + path, { ...init, redirect: "manual", signal: AbortSignal.timeout(5000) });
const post = (path, body) => fetchLocal(path, { method: "POST", body: new URLSearchParams(body) });
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const registration = await fetchLocal("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
    }),
});
assert.equal(registration.status, 201);
const { client_id } = await registration.json();
const verifier = randomBytes(32).toString("base64url");
const params = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    resource: new URL("/mcp", origin).href,
    response_type: "code",
    scope: "mcp:demo",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
});
const consent = await fetchLocal("/authorize?" + params);
const id = (await consent.text()).match(/name="id" value="([A-Za-z0-9_-]{43})"/)?.[1];
assert.ok(id);
const callback = await post("/demo/consent", { id, otp: totp(seed, Math.floor(Date.now() / 30000)) });
assert.equal(callback.status, 303);
const humanCookie = callback.headers.get("set-cookie").split(";", 1)[0];
const code = new URL(callback.headers.get("location")).searchParams.get("code");
const exchange = await post("/token", {
    grant_type: "authorization_code",
    client_id,
    resource: new URL("/mcp", origin).href,
    code,
    redirect_uri: redirect,
    code_verifier: verifier,
});
assert.equal(exchange.status, 200);
const tokens = await exchange.json();
assert.equal((await fetchLocal("/internal/ladybird-human-session", { headers: { Cookie: humanCookie } })).status, 204);
async function publicRpc(method, params) {
    const response = await fetchLocal("/mcp", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: "Bearer " + tokens.access_token,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return response.json();
}
const listed = (await publicRpc("tools/call", { name: "list_tabs", arguments: {} })).result;
const blank = await publicRpc("tools/call", {
    name: "open_tab",
    arguments: { container_id: "agent", url: "about:blank", activate: false, wait_for_load: false },
});
assert.ok(blank.result && !blank.result.isError, JSON.stringify(blank));
const fixtureTab = (blank.result.structuredContent ?? JSON.parse(blank.result.content[0].text)).tab_id;
const denied = await publicRpc("tools/call", {
    name: "capture_network_response",
    arguments: { tab_id: fixtureTab, request_id: 1 },
});
assert.equal(denied.error.data.reason, "documents_permission_required");
const missing = await publicRpc("tools/call", { name: "get_page_snapshot", arguments: { tab_id: 2147483647 } });
assert.equal(missing.error.data.reason, "target_unavailable");
const eventIdentity = {
    name: resourceEventName,
    arguments: { topic: resourceEventTopic, containerId: "agent", resourceUri: "ladybird://tabs" },
    delivery: { mode: "webhook", url: "https://callback.fixture.example/native-resource" },
};
const registered = await publicRpc("events/subscribe", {
    ...eventIdentity,
    delivery: { ...eventIdentity.delivery, secret: callbackKey },
});
assert.ok(registered.result?.id, JSON.stringify(registered));
const opened = await publicRpc("tools/call", {
    name: "open_tab",
    arguments: { container_id: "agent", url: "about:blank", activate: false, wait_for_load: false },
});
assert.ok(opened.result && !opened.result.isError, JSON.stringify(opened));
const observedEventId = await Promise.race([
    actualArrival.promise.then(async id => {
        assert.ok(deliveries.has(id));
        await deliveries.get(id);
        return id;
    }),
    new Promise((_, reject) => {
        const deadline = setTimeout(
            () => reject(new Error("No real renderer resource event arrived at the verified callback")),
            10000
        );
        deadline.unref();
    }),
]);
assert.equal(
    db.prepare("SELECT count(*) AS n FROM mcp_event_delivery_receipts WHERE event_id=?").get(observedEventId).n,
    1
);
const stopped = await publicRpc("events/unsubscribe", eventIdentity);
assert.ok(stopped.result, JSON.stringify(stopped));
callbackReceiver.closeAllConnections();
await new Promise(resolve => callbackReceiver.close(resolve));
const nativeResourceWebhook = true;
const distinctNativeErrorCauses = true;

// The parent consumes this private pipe. It never writes these synthetic
// credentials into the smoke receipt, console output, source or browser logs.
process.stdout.write(
    JSON.stringify({
        port: server.address().port,
        accessToken: tokens.access_token,
        humanCookie,
        nativeResourceWebhook,
        distinctNativeErrorCauses,
    }) + "\n"
);
process.once("SIGTERM", async () => {
    await directory.close();
    server.closeAllConnections();
    server.close();
    db.close();
});
