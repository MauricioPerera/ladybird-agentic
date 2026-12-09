// Explicitly launched by the isolated native-browser smoke, never by production.
// All identity, TOTP, OAuth and browser credentials belong to disposable fixtures.
import assert from "node:assert/strict";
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
    undefined,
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
// The parent consumes this private pipe. It never writes these synthetic
// credentials into the smoke receipt, console output, source or browser logs.
process.stdout.write(
    JSON.stringify({ port: server.address().port, accessToken: tokens.access_token, humanCookie }) + "\n"
);
process.once("SIGTERM", async () => {
    await directory.close();
    server.closeAllConnections();
    server.close();
    db.close();
});
