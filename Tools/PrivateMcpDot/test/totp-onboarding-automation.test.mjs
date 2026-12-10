import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// Independent authenticator oracle; never imports the verifier's totp().
function authenticator(secret, seconds, digits = 6) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
    const mac = createHmac("sha1", secret).update(counter).digest();
    const offset = mac.at(-1) & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}

function setupKey(html) {
    const encoded = html.match(/spellcheck="false" value="([A-Z2-7]{32})"/)?.[1];
    assert.ok(encoded, "The original setup form must supply the disposable account's manual key");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let value = 0;
    let bits = 0;
    const bytes = [];
    for (const letter of encoded) {
        value = (value << 5) | alphabet.indexOf(letter);
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((value >>> bits) & 255);
        }
    }
    return Buffer.from(bytes);
}

test("test authenticator matches all published RFC 6238 SHA1 vectors", () => {
    const secret = Buffer.from("12345678901234567890");
    for (const [seconds, expected] of [
        [59, "94287082"],
        [1111111109, "07081804"],
        [1111111111, "14050471"],
        [1234567890, "89005924"],
        [2000000000, "69279037"],
        [20000000000, "65353130"],
    ])
        assert.equal(authenticator(secret, seconds, 8), expected);
});

test(
    "first enrollment, real OTP rejection/replay and OAuth work without a phone or an authentication bypass",
    { timeout: 20000 },
    async () => {
        const dir = mkdtempSync(join(tmpdir(), "ladybird-synthetic-a2f-"));
        const identityFile = join(dir, "identity.sqlite");
        const eventsFile = join(dir, "events.sqlite");
        let clock = 1800000000;
        const child = fork(new URL("./fixtures/onboarding-doc-server.mjs", import.meta.url), [], {
            execArgv: [],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
            env: {
                ...process.env,
                TEST_EVENTS_DB: eventsFile,
                LADYBIRD_IDENTITY_DB: identityFile,
                TEST_CLOCK_MS: String(clock * 1000),
            },
        });
        const exited = new Promise(resolve => child.once("exit", resolve));
        let seed;
        try {
            const [{ port, now }] = await Promise.race([
                once(child, "message"),
                exited.then(() => {
                    throw new Error("Disposable auth server exited before readiness");
                }),
            ]);
            assert.equal(now, clock * 1000, "Only the disposable fixture must use the controlled clock");
            const request = (path, options = {}) =>
                fetch("http://127.0.0.1:" + port + path, {
                    ...options,
                    redirect: "manual",
                    signal: AbortSignal.timeout(5000),
                });
            const post = (path, fields) => request(path, { method: "POST", body: new URLSearchParams(fields) });
            const withIdentity = fn => {
                const db = new DatabaseSync(identityFile);
                try {
                    return fn(db);
                } finally {
                    db.close();
                }
            };
            const approve = (reference, expires) =>
                withIdentity(db =>
                    db.prepare("INSERT OR REPLACE INTO demo_totp_pairing VALUES (1,?,?)").run(reference, expires)
                );
            const registration = await request("/register", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
                    token_endpoint_auth_method: "none",
                }),
            });
            assert.equal(registration.status, 201);
            const { client_id } = await registration.json();
            const verifier = "synthetic-pkce-verifier-with-at-least-43-characters";
            const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
            const resource = "https://ladybird.example.test/mcp";
            const authorization = async () => {
                const response = await request(
                    "/authorize?" +
                        new URLSearchParams({
                            client_id,
                            redirect_uri: redirect,
                            resource,
                            response_type: "code",
                            scope: "mcp:demo",
                            state: "synthetic-state",
                            code_challenge: createHash("sha256").update(verifier).digest("base64url"),
                            code_challenge_method: "S256",
                        })
                );
                assert.equal(response.status, 200);
                const html = await response.text();
                const id = html.match(/name="id" value="([A-Za-z0-9_-]{43})"/)?.[1];
                assert.ok(id, "The original authorization form must provide the pending request");
                return { id, html };
            };
            const { id, html } = await authorization();
            const reference = html.match(/Referencia de alta: <strong>([a-f0-9]{16})<\/strong>/)?.[1];
            assert.ok(reference);
            const expectSetupRejection = async () => {
                const response = await post("/demo/totp/setup", { id });
                assert.equal(response.status, 403);
                assert.equal(response.headers.get("set-cookie"), null);
                assert.equal((await response.text()).includes("<svg"), false);
            };
            await expectSetupRejection();
            approve(reference === "0000000000000000" ? "1111111111111111" : "0000000000000000", clock + 300);
            await expectSetupRejection();
            approve(reference, clock - 1);
            await expectSetupRejection();
            approve(reference, clock + 300);
            const setup = await post("/demo/totp/setup", { id });
            assert.equal(setup.status, 200);
            assert.equal(setup.headers.get("set-cookie"), null);
            const setupHtml = await setup.text();
            assert.ok(setupHtml.includes("<svg"), "The real QR form must be available after exact approval");
            seed = setupKey(setupHtml);
            assert.equal(
                withIdentity(db => db.prepare("SELECT count(*) AS n FROM demo_totp_authenticator").get().n),
                0
            );
            const validWindow = new Set([-30, 0, 30].map(delta => authenticator(seed, clock + delta)));
            let wrong = 0;
            while (validWindow.has(String(wrong).padStart(6, "0"))) wrong++;
            const rejectOtp = async (pendingId, otp) => {
                const response = await post("/demo/consent", { id: pendingId, otp });
                assert.equal(response.status, 403);
                assert.equal(response.headers.get("set-cookie"), null);
                await response.body.cancel();
            };
            await rejectOtp(id, String(wrong).padStart(6, "0"));
            let oldTime = clock - 150;
            while (validWindow.has(authenticator(seed, oldTime))) oldTime -= 30;
            await rejectOtp(id, authenticator(seed, oldTime));
            const otp = authenticator(seed, clock);
            const callback = await post("/demo/consent", { id, otp });
            assert.equal(callback.status, 303, "Enrollment must pass through the original OTP validator");
            const callbackUrl = new URL(callback.headers.get("location"));
            assert.equal(callbackUrl.searchParams.get("state"), "synthetic-state");
            assert.equal(
                withIdentity(db => db.prepare("SELECT count(*) AS n FROM demo_totp_authenticator").get().n),
                1
            );
            assert.equal(
                withIdentity(db => db.prepare("SELECT count(*) AS n FROM demo_totp_pairing").get().n),
                0
            );
            const humanCookie = callback.headers.get("set-cookie").split(";", 1)[0];
            assert.equal(
                (await request("/internal/ladybird-human-session", { headers: { Cookie: humanCookie } })).status,
                204
            );
            const exchange = await post("/token", {
                grant_type: "authorization_code",
                client_id,
                resource,
                code: callbackUrl.searchParams.get("code"),
                redirect_uri: redirect,
                code_verifier: verifier,
            });
            assert.equal(exchange.status, 200);
            const tokens = await exchange.json();
            const init = await request("/mcp", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Authorization: "Bearer " + tokens.access_token,
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: "2025-03-26",
                        capabilities: {},
                        clientInfo: { name: "synthetic-a2f", version: "1" },
                    },
                }),
            });
            assert.equal(init.status, 200);
            await init.body.cancel();
            const reconnect = await authorization();
            assert.equal(reconnect.html.includes("<svg"), false, "A linked identity must not be enrolled again");
            await rejectOtp(reconnect.id, otp);
            clock += 30;
            const ticked = once(child, "message");
            child.send({ type: "set-test-clock", now: clock * 1000 });
            const [ack] = await ticked;
            assert.equal(ack.now, clock * 1000);
            const connected = await post("/demo/consent", { id: reconnect.id, otp: authenticator(seed, clock) });
            assert.equal(connected.status, 303, "The next timestep must reconnect without replacing the authenticator");
        } finally {
            seed?.fill(0);
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
            await exited;
            clearTimeout(timeout);
            rmSync(dir, { recursive: true, force: true });
        }
    }
);
