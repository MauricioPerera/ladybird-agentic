import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import test from "node:test";
import { createHumanSessions, humanSessionCookie } from "../human-session-auth.mjs";
import { createTotpGate, totp } from "../dot-totp-auth.mjs";

test("a review ticket or OAuth bearer cannot replace a real Authenticator human browser session", async () => {
    const db = new DatabaseSync(":memory:");
    const origin = "https://browser.customer.example",
        owner = "fixture-owner";
    let epoch = Math.floor(Date.now() / 1000);
    const gate = createTotpGate(db, randomBytes(32).toString("base64url"), origin, () => epoch);
    const seed = randomBytes(20);
    db.prepare("INSERT INTO demo_totp_pairing VALUES(1,?,?)").run("synthetic-enrollment", epoch + 600);
    assert.equal(
        gate.verify(totp(seed, Math.floor(epoch / 30)), { secret: seed, reference: "synthetic-enrollment" }),
        "accepted"
    );
    epoch += 60;
    let verifies = 0;
    const verify = code => {
        verifies++;
        return gate.verify(code);
    };
    const session = createHumanSessions(db, origin, owner, verify, () => epoch * 1000);
    const app = express();
    app.use(session.router);
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const request = (path = "/ladybird/human-session", options = {}) =>
        fetch(base + path, { ...options, redirect: "manual" });
    const post = (code, extra = {}) =>
        request(undefined, {
            method: "POST",
            headers: { Origin: origin, "Content-Type": "application/json", ...extra },
            body: JSON.stringify({ otp: code }),
        });
    try {
        for (const headers of [
            {},
            { Authorization: "Bearer " + randomBytes(32).toString("base64url") },
            { Cookie: "ticket=" + randomBytes(32).toString("base64url") },
            { Cookie: humanSessionCookie + "=" + randomBytes(32).toString("base64url") },
        ]) {
            assert.equal((await request(undefined, { headers })).status, 401);
            assert.equal((await request("/internal/ladybird-human-session", { headers })).status, 401);
        }
        const code = totp(seed, Math.floor(epoch / 30));
        assert.equal((await post(code, { Origin: "https://foreign.example" })).status, 403);
        assert.equal(verifies, 0, "A cross-origin form must not consume a valid OTP");
        assert.equal((await post("not-a-code")).status, 403);
        const response = await post(code);
        assert.equal(response.status, 204);
        assert.equal(await response.text(), "");
        const setCookie = response.headers.get("set-cookie");
        assert.match(setCookie, /^__Host-ladybird-human=[A-Za-z0-9_-]{43};/);
        for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"]) assert.ok(setCookie.includes(flag));
        assert.ok(!setCookie.includes("Domain="));
        const cookie = setCookie.split(";", 1)[0];
        assert.equal(
            (
                await request("/internal/ladybird-human-session/events", {
                    headers: { Cookie: cookie, "Last-Event-ID": "old-stream" },
                })
            ).status,
            409
        );
        const notices = await request("/internal/ladybird-human-session/events", { headers: { Cookie: cookie } });
        assert.equal(notices.status, 200);
        const stream = notices.body.getReader();
        assert.match(new TextDecoder().decode((await stream.read()).value), /"state":"authenticated"/);
        assert.equal((await post(code)).status, 403, "The original Authenticator anti-replay remains enforced");
        const before = verifies;
        for (let i = 0; i < 3; i++) {
            assert.deepEqual(await (await request(undefined, { headers: { Cookie: cookie } })).json(), {
                authenticated: true,
            });
            assert.equal(
                (await request("/internal/ladybird-human-session", { method: "HEAD", headers: { Cookie: cookie } }))
                    .status,
                204
            );
        }
        assert.equal(verifies, before, "Already authenticated actions do not request another code");
        const proof = await request("/internal/ladybird-human-session", { headers: { Cookie: cookie } });
        assert.match(proof.headers.get("x-ladybird-human-actor"), /^human_[A-Za-z0-9_-]{32}$/);
        assert.equal(Number(proof.headers.get("x-ladybird-human-expires")), (epoch + 12 * 3600) * 1000);
        assert.equal(
            (await request("/internal/ladybird-human-session", { headers: { Cookie: cookie + "; " + cookie } })).status,
            401
        );
        assert.equal(
            (
                await request(undefined, {
                    method: "DELETE",
                    headers: { Origin: "https://foreign.example", Cookie: cookie },
                })
            ).status,
            403
        );
        assert.equal((await request(undefined, { headers: { Cookie: cookie } })).status, 200);
        assert.equal(
            (await request(undefined, { method: "DELETE", headers: { Origin: origin, Cookie: cookie } })).status,
            204
        );
        assert.match(new TextDecoder().decode((await stream.read()).value), /"state":"revoked"/);
        assert.equal((await stream.read()).done, true);
        assert.equal((await request(undefined, { headers: { Cookie: cookie } })).status, 401);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        db.close();
    }
});

test("human sessions survive rebuilding the router, remain account/origin scoped, expire and never persist cleartext cookies", () => {
    const db = new DatabaseSync(":memory:");
    let epoch = 1000;
    const create = (origin = "https://browser.customer.example", owner = "fixture-owner") =>
        createHumanSessions(
            db,
            origin,
            owner,
            () => "accepted",
            () => epoch
        );
    let captured;
    create().issue({
        cookie(name, value, options) {
            captured = { name, value, options };
        },
    });
    const request = { headers: { cookie: captured.name + "=" + captured.value } };
    assert.ok(create().current(request));
    assert.equal(create(undefined, "foreign-owner").current(request), undefined);
    assert.equal(create("https://foreign.example").current(request), undefined);
    const saved = db.prepare("SELECT * FROM ladybird_human_sessions").get();
    assert.notEqual(Buffer.from(saved.token_hash).toString("utf8"), captured.value);
    assert.equal(JSON.stringify(saved).includes(captured.value), false);
    epoch += 12 * 60 * 60 * 1000;
    assert.equal(create().current(request), undefined);
    db.close();
});
