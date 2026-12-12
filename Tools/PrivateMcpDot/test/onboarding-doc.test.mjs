import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test(
    "documented operator approval unlocks real first enrollment with the deployed identity database",
    { timeout: 15000 },
    async () => {
        const dir = mkdtempSync(join(tmpdir(), "ladybird-onboarding-doc-"));
        const varlib = join(dir, "var", "lib");
        mkdirSync(join(varlib, "codex-webhook"), { recursive: true });
        mkdirSync(join(varlib, "ladybird-auth"), { recursive: true });
        const unit = readFileSync(new URL("../systemd/codex-webhook.service", import.meta.url), "utf8");
        const identityPath = unit.match(/^Environment=LADYBIRD_IDENTITY_DB=(.+)$/m)?.[1].trim();
        assert.ok(identityPath?.startsWith("/var/lib/"));
        const identityFile = join(varlib, identityPath.slice("/var/lib/".length));
        const eventsFile = join(varlib, "codex-webhook", "events.sqlite");
        const child = fork(new URL("./fixtures/onboarding-doc-server.mjs", import.meta.url), [], {
            execArgv: [],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
            env: {
                ...process.env,
                TEST_EVENTS_DB: eventsFile,
                LADYBIRD_IDENTITY_DB: identityFile,
            },
        });
        const exited = new Promise(resolveExit => child.once("exit", resolveExit));
        try {
            const [{ port }] = await Promise.race([
                once(child, "message"),
                exited.then(() => {
                    throw new Error("Onboarding fixture exited before becoming ready");
                }),
            ]);
            const request = (path, options = {}) =>
                fetch("http://127.0.0.1:" + port + path, {
                    ...options,
                    redirect: "manual",
                    signal: AbortSignal.timeout(5000),
                });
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
            const consent = await request(
                "/authorize?" +
                    new URLSearchParams({
                        client_id,
                        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
                        resource: "https://ladybird.example.test/mcp",
                        response_type: "code",
                        scope: "mcp:demo",
                        code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
                        code_challenge_method: "S256",
                    })
            );
            assert.equal(consent.status, 200);
            const html = await consent.text();
            const id = html.match(/name="id" value="([A-Za-z0-9_-]{43})"/)?.[1];
            const reference = html.match(/Referencia de alta: <strong>([a-f0-9]{16})<\/strong>/)?.[1];
            assert.ok(id && reference);
            const setupStatus = async () => {
                const response = await request("/demo/totp/setup", {
                    method: "POST",
                    body: new URLSearchParams({ id }),
                });
                const status = response.status;
                assert.equal(response.headers.get("set-cookie"), null);
                await response.body.cancel();
                return status;
            };
            assert.equal(await setupStatus(), 403);

            // Execute the actual documented Python body, mapping only its absolute
            // deployment prefix into this temporary installation. No alternate SQL.
            const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
            const example = readme.match(/sudo -u ([\w-]+) python3 - REFERENCIA <<'PY'\n([\s\S]*?)\nPY/);
            assert.ok(example);
            const script = example[2].replaceAll("/var/lib/", varlib.replaceAll("\\", "/") + "/");
            const before = Math.floor(Date.now() / 1000);
            const approval = spawnSync(
                process.env.PYTHON || (process.platform === "win32" ? "python" : "python3"),
                ["-", reference],
                { input: script, encoding: "utf8" }
            );
            assert.equal(approval.status, 0, approval.stderr);
            assert.equal(example[1], unit.match(/^User=(.+)$/m)?.[1].trim());
            assert.equal(await setupStatus(), 200);
            const db = new DatabaseSync(identityFile);
            try {
                const row = db.prepare("SELECT reference,expires_at FROM demo_totp_pairing WHERE slot=1").get();
                assert.equal(row.reference, reference);
                assert.ok(row.expires_at >= before + 300 && row.expires_at <= Math.floor(Date.now() / 1000) + 300);
                assert.equal(db.prepare("SELECT count(*) AS n FROM demo_totp_authenticator").get().n, 0);
            } finally {
                db.close();
            }
            const events = new DatabaseSync(eventsFile);
            try {
                assert.equal(events.prepare("SELECT count(*) AS n FROM demo_oauth_tokens").get().n, 0);
            } finally {
                events.close();
            }
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
            await exited;
            clearTimeout(timeout);
            assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
            assert.ok(basename(dir).startsWith("ladybird-onboarding-doc-"));
            rmSync(dir, { recursive: true, force: true });
        }
    }
);
