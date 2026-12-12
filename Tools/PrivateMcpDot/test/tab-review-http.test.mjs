import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import { registerTabReview } from "../dot-tab-review.ts";

// The real HTTP client and tool handler; only the private gateway is a fixture.
async function fixture(handler, run) {
    const directory = mkdtempSync(join(tmpdir(), "review-http-"));
    writeFileSync(join(directory, "ladybird-document-approval"), "synthetic-test-token");
    const previous = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = directory;
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const realFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = (url, options) => {
        requests.push({ url: String(url), options });
        return realFetch(new URL(new URL(url).pathname, `http://127.0.0.1:${server.address().port}`), options);
    };
    let call;
    registerTabReview(
        {
            registerTool(_name, _schema, implementation) {
                call = implementation;
            },
        },
        auth => auth.extra?.accountId
    );
    try {
        await run(
            args =>
                call(args, { authInfo: { token: "synthetic", clientId: "fixture", extra: { accountId: "own-user" } } }),
            requests
        );
    } finally {
        globalThis.fetch = realFetch;
        if (previous === undefined) delete process.env.CREDENTIALS_DIRECTORY;
        else process.env.CREDENTIALS_DIRECTORY = previous;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        rmSync(directory, { recursive: true });
    }
}

test("normal and native review use the same authenticated gateway route, preserving exact scope", async () => {
    const bodies = [];
    await fixture(
        async (req, res) => {
            if (req.url !== "/internal/tab-review") {
                res.writeHead(404).end();
                return;
            }
            let body = "";
            for await (const chunk of req) body += chunk;
            bodies.push(JSON.parse(body));
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ review_state: "ready" }));
        },
        async (call, requests) => {
            const normal = { container_id: "fixture", tab_id: 17 };
            assert.equal((await call(normal)).isError, undefined);
            const native = {
                ...normal,
                approvalFor: {
                    name: "call_page_tool",
                    arguments: { tab_id: 17, tool_name: "qa_echo", arguments: { value: "synthetic" } },
                },
                intent: "isolated",
            };
            assert.equal((await call(native)).isError, undefined);
            assert.equal(requests.length, 2);
            assert.ok(requests.every(r => r.url === "http://127.0.0.1:7331/internal/tab-review"));
            assert.deepEqual(bodies[0], { action: "open_tab_review", ...normal });
            assert.deepEqual(bodies[1].approvalFor, native.approvalFor);
            assert.match(bodies[1].client_key, /^[a-f0-9]{64}$/);
        }
    );
});

test("current native surfaces share the same authenticated route and cannot mix with a next tool", async () => {
    const bodies = [];
    await fixture(
        async (request, response) => {
            let body = "";
            for await (const chunk of request) body += chunk;
            bodies.push(JSON.parse(body));
            response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ operationId: "synthetic", event: { name: "synthetic" } }));
        },
        async (call, requests) => {
            for (const nativeSurface of ["vault", "notifications"]) {
                const args = { container_id: "fixture", tab_id: 17, nativeSurface, intent: "fictitious" };
                assert.equal((await call(args)).isError, undefined);
                assert.equal(bodies.at(-1).nativeSurface, nativeSurface);
                assert.match(bodies.at(-1).client_key, /^[a-f0-9]{64}$/);
                assert.equal(bodies.at(-1).approvalFor, undefined);
            }
            assert.equal(
                (
                    await call({
                        container_id: "fixture",
                        tab_id: 17,
                        nativeSurface: "vault",
                        approvalFor: { name: "upload_file", arguments: {} },
                    })
                ).isError,
                true
            );
            assert.equal(requests.length, 2); // Invalid mixed mode never reaches the gateway.
        }
    );
});

test("non-JSON and typed gateway errors are safe, stable and never retried", async () => {
    for (const [status, body, expected] of [
        [404, "<html>SECRET-UPSTREAM</html>", "REVIEW_ROUTE_UNAVAILABLE"],
        [503, "", "REVIEW_UPSTREAM_UNAVAILABLE"],
        [200, "not-json SECRET-UPSTREAM", "REVIEW_INVALID_RESPONSE"],
        [200, "{}", "REVIEW_INVALID_RESPONSE"],
        [409, JSON.stringify({ error: { code: "REVIEW_EXPIRED", message: "SECRET-UPSTREAM" } }), "REVIEW_EXPIRED"],
        [
            409,
            JSON.stringify({ error: { code: "arbitrary-secret-code", message: "SECRET-UPSTREAM" } }),
            "REVIEW_STATE_CHANGED",
        ],
    ]) {
        await fixture(
            (_req, res) => res.writeHead(status, { "content-type": "text/plain" }).end(body),
            async (call, requests) => {
                const result = await call({ container_id: "fixture", tab_id: 17 });
                assert.equal(result.isError, true);
                const value = JSON.parse(result.content[0].text);
                assert.equal(value.error.code, expected);
                assert.equal(value.error.retryable, false);
                assert.equal(requests.length, 1);
                assert.ok(!JSON.stringify(result).includes("SECRET-UPSTREAM"));
            }
        );
    }
});
