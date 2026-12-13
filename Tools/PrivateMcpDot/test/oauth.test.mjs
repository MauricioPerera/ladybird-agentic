import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createTotpGate, totp } from "../dot-totp-auth.mjs";
import { createConnector } from "../server.ts";

const origin = new URL("https://ladybird.example.test");
const resource = new URL("/mcp", origin).href;
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const hash = value => createHash("sha256").update(value).digest();
const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

async function launch(file, password) {
    const db = new DatabaseSync(file);
    const app = createConnector(db, origin, password);
    const server = await new Promise(resolve => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const base = "http://127.0.0.1:" + server.address().port;
    return {
        db,
        request: (path, options = {}) =>
            fetch(base + path, {
                ...options,
                redirect: "manual",
                signal: AbortSignal.timeout(5000),
            }),
        async stop() {
            await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
            db.close();
        },
    };
}

const post = (app, path, fields) => app.request(path, { method: "POST", body: new URLSearchParams(fields) });
const initialize = (app, token) =>
    app.request("/mcp", {
        method: "POST",
        headers: { ...jsonHeaders, Authorization: "Bearer " + token },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "private-mcp-test", version: "1" },
            },
        }),
    });

test("OAuth tokens survive reopening SQLite and refresh is single-use", async () => {
    const dir = mkdtempSync(join(tmpdir(), "private-mcp-test-"));
    const file = join(dir, "oauth.sqlite");
    const password = randomBytes(32).toString("base64url");
    const seed = randomBytes(20);
    let app;
    try {
        app = await launch(file, password);
        const now = Math.floor(Date.now() / 1000);
        const gate = createTotpGate(app.db, password, origin.origin, () => now - 60);
        app.db.prepare("INSERT INTO demo_totp_pairing VALUES (1,?,?)").run("fixture", now + 600);
        assert.equal(
            gate.verify(totp(seed, Math.floor((now - 60) / 30)), { secret: seed, reference: "fixture" }),
            "accepted"
        );

        const registration = await app.request("/register", {
            method: "POST",
            headers: jsonHeaders,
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
            resource,
            response_type: "code",
            scope: "mcp:demo",
            code_challenge: hash(verifier).toString("base64url"),
            code_challenge_method: "S256",
        });
        const consent = await app.request("/authorize?" + params);
        assert.equal(consent.status, 200);
        const id = (await consent.text()).match(/name="id" value="([A-Za-z0-9_-]{43})"/)?.[1];
        assert.ok(id);
        const callback = await post(app, "/demo/consent", { id, otp: totp(seed, Math.floor(Date.now() / 30000)) });
        assert.equal(callback.status, 303);
        const humanCookie = callback.headers.get("set-cookie").split(";", 1)[0];
        assert.match(humanCookie, /^__Host-ladybird-human=[A-Za-z0-9_-]{43}$/);
        assert.equal(
            (await app.request("/internal/ladybird-human-session", { headers: { Cookie: humanCookie } })).status,
            204
        );
        assert.equal(
            (
                await app.request("/mcp", {
                    method: "POST",
                    headers: { ...jsonHeaders, Cookie: humanCookie },
                    body: "{}",
                })
            ).status,
            401
        );
        const code = new URL(callback.headers.get("location")).searchParams.get("code");
        const exchange = await post(app, "/token", {
            grant_type: "authorization_code",
            client_id,
            resource,
            code,
            redirect_uri: redirect,
            code_verifier: verifier,
        });
        assert.equal(exchange.status, 200);
        const tokens = await exchange.json();
        const stored = app.db.prepare("SELECT token_hash FROM demo_oauth_tokens WHERE kind='access'").get();
        assert.deepEqual(Buffer.from(stored.token_hash), hash(tokens.access_token));
        assert.equal((await initialize(app, tokens.access_token)).status, 200);

        await app.stop();
        app = undefined;
        app = await launch(file, password);
        assert.equal(
            (await app.request("/internal/ladybird-human-session", { headers: { Cookie: humanCookie } })).status,
            204
        );
        assert.equal((await initialize(app, tokens.access_token)).status, 200);
        const renewal = { grant_type: "refresh_token", client_id, resource, refresh_token: tokens.refresh_token };
        const results = await Promise.all([post(app, "/token", renewal), post(app, "/token", renewal)]);
        assert.deepEqual(results.map(response => response.status).sort(), [200, 400]);
        const rotated = await results.find(response => response.ok).json();
        assert.equal((await initialize(app, rotated.access_token)).status, 200);
    } finally {
        if (app) await app.stop();
        for (const suffix of ["", "-shm", "-wal"]) rmSync(file + suffix, { force: true });
        rmdirSync(dir);
    }
});
